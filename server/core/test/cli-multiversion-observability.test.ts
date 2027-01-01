/**
 * Cross-stack Server Core observability, recheck, cache invalidation, Bot parity & circuit-breaker tests
 * for CLI Multi-Version Adaptation.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { ProtocolError, type AgentDecl } from '@anywhereai/protocol'
import { makeEnv, stopShared, TestDevice, nodeHello, ev, type Env } from './helpers.ts'
import { evaluateCapabilityParity, resolveExecutorCapabilities } from '../src/bots/capabilities.ts'
import { isAutoRecoverableCircuitBreaker } from '../src/hub/hub.ts'

let env: Env
let dev: TestDevice
let deviceId: string
let deviceToken: string

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('cli-multiversion-host')
  deviceId = p.deviceId
  deviceToken = p.token
  dev = new TestDevice(env, p.token, 'cli-multiversion-host')
  dev.meta = { capabilities: ['local-bot-host', 'cli-agent-host'] }
})

after(async () => {
  dev.close()
  await env.close()
  await stopShared()
})

const TOO_OLD_DIAGNOSTICS = [
  {
    code: 'E_CLAUDE_SDK_FALLBACK',
    level: 'warn' as const,
    message: 'Claude SDK incompatible with 1.0.9; fell back to CLI streaming',
    at: 1_735_600_000_000,
    detail: { installedVersion: '1.0.9' },
  },
]

function makeClaudeDecl(over: Partial<AgentDecl['engine']> = {}, extra: Partial<AgentDecl> = {}): AgentDecl {
  return {
    id: 'claude',
    kind: 'cli',
    name: 'Claude Code',
    state: 'ready',
    engine: {
      runtime: 'claude',
      version: '1.0.9',
      model: 'claude-sonnet-4-5',
      compatStatus: 'too_old',
      minimumVersion: '2.0.0',
      compatWarning: 'Claude Code 1.0.9 is below minimum supported version 2.0.0',
      upgradeHint: 'npm install -g @anthropic-ai/claude-code',
      probeStatus: 'ok',
      diagnostics: TOO_OLD_DIAGNOSTICS,
      ...over,
    },
    capabilities: {
      fork: 'native',
      ask: ['fork', 'digest'],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: false,
      mcpServers: true,
      transport: 'cli',
      commands: true,
      ...(extra.capabilities ?? {}),
    },
    ...extra,
  }
}

test('GET /api/v1/agents exposes CLI compat fields for plain agents AND rebound Bots; Chief agent_list & device_list include them', async () => {
  const claudeDecl = makeClaudeDecl()
  const chiefDshDecl: AgentDecl = {
    id: 'chief',
    kind: 'super',
    name: 'Anywhere',
    state: 'ready',
    engine: { runtime: 'dsh', version: '0.2.0', model: 'deepseek-chat' },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: true },
      withdraw: false,
      discover: false,
      mcpServers: true,
    },
  }

  dev.agents = [chiefDshDecl, claudeDecl]
  await dev.connect({ revision: 1 })

  // 1. Rebind Chief (present in node_hello) to the local `claude` CLI executor directly in BotRegistry
  //    AND register a registry-only Bot (not in node_hello) bound to `claude` on the same device.
  const registry = env.hub.botRegistry!
  await registry.ensureChiefRow()
  const now = Date.now()
  await env.db.query(
    `UPDATE bots
        SET execution_mode = 'local',
            executor_kind = 'local-cli',
            executor_engine = 'claude',
            host_device_id = $1,
            host_agent_id = 'claude',
            model = 'claude-opus-4-6',
            updated_at = $2
      WHERE id = 'chief'`,
    [deviceId, now],
  )

  await env.store.upsertSession(deviceId, {
    id: 'ses_bot_cli_inherited',
    agentId: 'claude',
    title: 'CLI Inherited Bot Session',
    state: 'idle',
    startedBy: 'you',
    writes: false,
  })
  const regOnlyBot = await registry.upsertBot({
    id: 'bot_cli_inherited',
    kind: 'custom',
    name: 'CLI Inherited Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
    model: 'claude-sonnet-4-6',
    primarySessionId: 'ses_bot_cli_inherited',
  })
  assert.equal(regOnlyBot.id, 'bot_cli_inherited')

  // 2. Verify GET /api/v1/agents returns full compat metadata for plain CLI agent AND both rebound Bots
  const listRes = await env.http('GET', '/api/v1/agents')
  assert.equal(listRes.status, 200)
  const agents = listRes.body.agents as Array<Record<string, any>>

  const plainClaude = agents.find((a) => a.id === 'claude' && a.deviceId === deviceId)
  assert.ok(plainClaude, 'plain claude agent must be listed')
  assert.equal(plainClaude.engine.version, '1.0.9')
  assert.equal(plainClaude.engine.compatStatus, 'too_old')
  assert.equal(plainClaude.engine.minimumVersion, '2.0.0')
  assert.equal(plainClaude.engine.compatWarning, 'Claude Code 1.0.9 is below minimum supported version 2.0.0')
  assert.equal(plainClaude.engine.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.equal(plainClaude.engine.probeStatus, 'ok')
  assert.deepEqual(plainClaude.engine.diagnostics, TOO_OLD_DIAGNOSTICS)

  const reboundChief = agents.find((a) => a.id === 'chief' || a.botId === 'chief')
  assert.ok(reboundChief, 'rebound Chief must be listed')
  assert.equal(reboundChief.engine.runtime, 'claude')
  assert.equal(reboundChief.engine.model, 'claude-opus-4-6')
  assert.equal(reboundChief.engine.version, '1.0.9')
  assert.equal(reboundChief.engine.compatStatus, 'too_old')
  assert.equal(reboundChief.engine.minimumVersion, '2.0.0')
  assert.equal(reboundChief.engine.compatWarning, 'Claude Code 1.0.9 is below minimum supported version 2.0.0')
  assert.equal(reboundChief.engine.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.equal(reboundChief.engine.probeStatus, 'ok')
  assert.deepEqual(reboundChief.engine.diagnostics, TOO_OLD_DIAGNOSTICS)

  const registryBot = agents.find((a) => a.id === 'bot_cli_inherited')
  assert.ok(registryBot, 'registry-only Bot must be listed')
  assert.equal(registryBot.engine.runtime, 'claude')
  assert.equal(registryBot.engine.model, 'claude-sonnet-4-6')
  assert.equal(registryBot.engine.version, '1.0.9')
  assert.equal(registryBot.engine.compatStatus, 'too_old')
  assert.equal(registryBot.engine.minimumVersion, '2.0.0')
  assert.equal(registryBot.engine.compatWarning, 'Claude Code 1.0.9 is below minimum supported version 2.0.0')
  assert.equal(registryBot.engine.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.equal(registryBot.engine.probeStatus, 'ok')
  assert.deepEqual(registryBot.engine.diagnostics, TOO_OLD_DIAGNOSTICS)

  // 3. Chief `agent_list` and `device_list` expose all CLI compat fields
  const chiefAgentsRes: any = await env.core.chief.router.call('agent_list', { include_models: false }, { kind: 'admin' })
  const chiefClaude = (chiefAgentsRes.agents as Array<Record<string, any>>).find((a) => a.id === 'claude')
  assert.ok(chiefClaude, 'claude must appear in Chief agent_list')
  assert.equal(chiefClaude.version, '1.0.9')
  assert.equal(chiefClaude.compatStatus, 'too_old')
  assert.equal(chiefClaude.minimumVersion, '2.0.0')
  assert.equal(chiefClaude.compatWarning, 'Claude Code 1.0.9 is below minimum supported version 2.0.0')
  assert.equal(chiefClaude.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.equal(chiefClaude.probeStatus, 'ok')
  assert.deepEqual(chiefClaude.diagnostics, TOO_OLD_DIAGNOSTICS)

  const chiefDevicesRes: any = await env.core.chief.router.call('device_list', {}, { kind: 'admin' })
  const chiefDev = (chiefDevicesRes.devices as Array<Record<string, any>>).find((d) => d.id === deviceId)
  const devClaude = chiefDev?.agents?.find((a: any) => a.id === 'claude')
  assert.ok(devClaude, 'claude must appear in Chief device_list')
  assert.equal(devClaude.version, '1.0.9')
  assert.equal(devClaude.compatStatus, 'too_old')
  assert.equal(devClaude.minimumVersion, '2.0.0')
  assert.equal(devClaude.compatWarning, 'Claude Code 1.0.9 is below minimum supported version 2.0.0')
  assert.equal(devClaude.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.equal(devClaude.probeStatus, 'ok')
})

test('POST /api/v1/agents/:id/recheck & /api/v1/devices/:id/agents/recheck forward force:true and return updated engine fields', async () => {
  const receivedRechecks: Array<Record<string, unknown>> = []
  const upgradedDecl = makeClaudeDecl(
    {
      version: '2.1.4',
      compatStatus: 'supported',
      minimumVersion: '2.0.0',
      compatWarning: undefined,
      upgradeHint: undefined,
      probeStatus: 'ok',
      diagnostics: [],
    },
    { capabilities: { fork: 'native', ask: ['fork', 'digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true, transport: 'sdk', commands: true } },
  )

  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    receivedRechecks.push({ ...params })
    return { agents: [upgradedDecl], changed: true }
  })

  // 1. Body `{ force: true }` on per-agent recheck
  const r1 = await env.http('POST', `/api/v1/agents/claude/recheck?deviceId=${encodeURIComponent(deviceId)}`, {
    body: { force: true },
  })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.deepEqual(receivedRechecks[0], { agentId: 'claude', force: true })
  assert.equal(r1.body.changed, true)
  assert.equal(r1.body.agent.engine.version, '2.1.4')
  assert.equal(r1.body.agent.engine.compatStatus, 'supported')
  assert.equal(r1.body.agent.engine.minimumVersion, '2.0.0')
  assert.equal(r1.body.agent.engine.probeStatus, 'ok')

  // 2. Query `?force=1` + body deviceId on per-agent recheck
  const r2 = await env.http('POST', `/api/v1/agents/claude/recheck?force=1`, {
    body: { deviceId },
  })
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  assert.deepEqual(receivedRechecks[1], { agentId: 'claude', force: true })

  // 3. Device-wide recheck `POST /api/v1/devices/:id/agents/recheck` with `{ force: true }` (no agentId)
  const r3 = await env.http('POST', `/api/v1/devices/${encodeURIComponent(deviceId)}/agents/recheck`, {
    body: { force: true },
  })
  assert.equal(r3.status, 200, JSON.stringify(r3.body))
  assert.deepEqual(receivedRechecks[2], { force: true })
  assert.equal(r3.body.deviceId, deviceId)
  assert.equal(r3.body.changed, true)
  assert.equal(r3.body.agents[0].engine.version, '2.1.4')
  assert.equal(r3.body.agents[0].engine.compatStatus, 'supported')
})

test('core.node.update changing engine.version / compatStatus / transport invalidates catalogs AND agentCommandsCache', async () => {
  let catalogCalls = 0
  let commandCalls = 0
  let currentModel = 'claude-old-v1'
  let currentCommand = 'legacy-cmd'

  dev.handlers.set('node.agent.catalog', () => {
    catalogCalls++
    return {
      agentId: 'claude',
      models: [{ id: currentModel, name: currentModel }],
      model: currentModel,
      canSwitch: true,
      source: 'runtime',
    }
  })
  dev.handlers.set('node.agent.commands', () => {
    commandCalls++
    return {
      commands: [{ name: currentCommand, description: 'cmd', source: 'native' }],
      modes: [],
    }
  })

  // Seed both caches
  const c1 = await env.http('GET', `/api/v1/agents/claude/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(c1.status, 200)
  assert.equal(c1.body.catalog.model, 'claude-old-v1')
  const cmd1 = await env.http('GET', `/api/v1/agents/claude/commands?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(cmd1.status, 200)
  assert.equal(cmd1.body.commands[0].name, 'legacy-cmd')
  assert.equal(catalogCalls, 1)
  assert.equal(commandCalls, 1)

  // Confirm cache hits before update
  await env.http('GET', `/api/v1/agents/claude/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  await env.http('GET', `/api/v1/agents/claude/commands?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(catalogCalls, 1, 'catalog should be served from cache before version change')
  assert.equal(commandCalls, 1, 'commands should be served from cache before version change')

  // Push incremental core.node.update (force: false) with upgraded CLI version + compatStatus + transport
  currentModel = 'claude-sonnet-4-6'
  currentCommand = 'new-v2-cmd'
  const upgradedClaude = makeClaudeDecl(
    { version: '2.1.5', compatStatus: 'supported', compatWarning: undefined, upgradeHint: undefined, diagnostics: [] },
    { capabilities: { fork: 'native', ask: ['fork', 'digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true, transport: 'sdk', commands: true } },
  )
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 2, [upgradedClaude]),
      meta: dev.meta,
    },
  })

  // Both caches MUST be invalidated immediately!
  const c2 = await env.http('GET', `/api/v1/agents/claude/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(c2.status, 200)
  assert.equal(c2.body.catalog.model, 'claude-sonnet-4-6')
  assert.equal(catalogCalls, 2, 'catalog cache must be invalidated after core.node.update CLI version/compat change')

  const cmd2 = await env.http('GET', `/api/v1/agents/claude/commands?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(cmd2.status, 200)
  assert.equal(cmd2.body.commands[0].name, 'new-v2-cmd')
  assert.equal(commandCalls, 2, 'agentCommandsCache must be invalidated after core.node.update CLI version/compat change')
})

test('evaluateCapabilityParity rejects compatStatus=too_old with cli_version_too_old and Bot creation refuses it', async () => {
  const tooOldClaude = makeClaudeDecl()
  const declared = resolveExecutorCapabilities({
    executionMode: 'local',
    executorKind: 'local-cli',
    botKind: 'custom',
    agentDecl: tooOldClaude,
    targetAgentId: 'claude',
  })

  const parity = evaluateCapabilityParity({
    botKind: 'custom',
    executionMode: 'local',
    executorKind: 'local-cli',
    declared,
    agentDecl: tooOldClaude,
  })
  assert.equal(parity.status, 'rejected')
  const reason = parity.rejectedReasons.find((r) => r.startsWith('cli_version_too_old:'))
  assert.ok(reason, `expected cli_version_too_old reason, got: ${JSON.stringify(parity.rejectedReasons)}`)
  assert.match(reason, /2\.0\.0/)
  assert.match(reason, /npm install -g @anthropic-ai\/claude-code/)

  // Supported CLI passes as full
  const supportedClaude = makeClaudeDecl({ version: '2.1.5', compatStatus: 'supported', compatWarning: undefined, upgradeHint: undefined })
  const parityOk = evaluateCapabilityParity({
    botKind: 'custom',
    executionMode: 'local',
    executorKind: 'local-cli',
    declared,
    agentDecl: supportedClaude,
  })
  assert.equal(parityOk.status, 'full')

  // HTTP POST /api/v1/bots/registry triggers force recheck when too_old and rejects if still too_old
  const botCreateRechecks: Array<Record<string, unknown>> = []
  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    botCreateRechecks.push({ ...params })
    return { agents: [tooOldClaude], changed: false }
  })
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 3, [tooOldClaude]),
      meta: dev.meta,
    },
  })
  const createRes = await env.http('POST', '/api/v1/bots/registry', {
    body: {
      name: 'Blocked Too Old Bot',
      kind: 'custom',
      executionMode: 'local',
      executorKind: 'local-cli',
      hostDeviceId: deviceId,
      hostAgentId: 'claude',
    },
  })
  assert.equal(createRes.status, 422, JSON.stringify(createRes.body))
  assert.equal(createRes.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
  assert.deepEqual(botCreateRechecks[0], { agentId: 'claude', force: true })
  const reasons: string[] = createRes.body.error.details?.capabilityParity?.rejectedReasons ?? []
  assert.ok(reasons.some((r) => r.startsWith('cli_version_too_old:')), JSON.stringify(reasons))

  // Once force recheck reports an upgraded supported CLI (even before node_hello updates), Bot creation succeeds
  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    botCreateRechecks.push({ ...params })
    return { agents: [supportedClaude], changed: true }
  })
  const createAfterUpgrade = await env.http('POST', '/api/v1/bots/registry', {
    body: {
      name: 'Upgraded CLI Bot',
      kind: 'custom',
      executionMode: 'local',
      executorKind: 'local-cli',
      hostDeviceId: deviceId,
      hostAgentId: 'claude',
    },
  })
  assert.ok(createAfterUpgrade.status === 200 || createAfterUpgrade.status === 201, JSON.stringify(createAfterUpgrade.body))
  assert.deepEqual(botCreateRechecks[1], { agentId: 'claude', force: true })
})

test('hard circuit breaker trips immediately on E_CLI_VERSION_UNSUPPORTED and is never auto-recoverable', async () => {
  // 1. Unit assertions for isAutoRecoverableCircuitBreaker
  for (const code of ['E_CLI_VERSION_UNSUPPORTED', 'E_CLI_FLAG_UNSUPPORTED', 'E_CLI_PROTOCOL_INCOMPATIBLE']) {
    assert.equal(
      isAutoRecoverableCircuitBreaker({
        open: true,
        code: 'E_BOT_CIRCUIT_OPEN',
        causeCode: code,
        reason: `${code}: upgrade required`,
        triggeredAt: Date.now(),
        fallbackAvailable: true,
      }),
      false,
      `${code} must be a hard non-auto-recoverable breaker cause`,
    )
  }

  // 2. End-to-end Bot delivery failing with E_CLI_VERSION_UNSUPPORTED immediately trips the Bot circuit breaker
  const supportedClaude = makeClaudeDecl({ version: '2.1.5', compatStatus: 'supported', compatWarning: undefined, upgradeHint: undefined })
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 4, [supportedClaude]),
      meta: dev.meta,
    },
  })

  const registry = env.hub.botRegistry!
  const bot = await registry.upsertBot({
    id: 'bot_cli_breaker',
    kind: 'custom',
    name: 'CLI Breaker Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
  })

  const sid = 'ses_bot_cli_breaker'
  await env.store.upsertSession(deviceId, {
    id: sid,
    agentId: 'claude',
    title: 'CLI Breaker Session',
    state: 'idle',
    startedBy: 'you',
    writes: false,
  })
  await env.db.query(
    `UPDATE sessions SET bot_id = $2, execution_mode = 'local', executor_kind = 'local-cli' WHERE id = $1`,
    [sid, bot.id],
  )
  await env.db.query(`UPDATE bots SET primary_session_id = $2 WHERE id = $1`, [bot.id, sid])

  dev.handlers.set('node.session.open', () => ({
    session: {
      id: sid,
      agentId: 'claude',
      title: 'CLI Breaker Session',
      state: 'idle',
      startedBy: 'you',
      writes: false,
    },
    engineRef: 'eng_cli_breaker_1',
  }))
  dev.handlers.set('node.session.send', () => {
    throw new ProtocolError(
      'E_CLI_VERSION_UNSUPPORTED',
      'Installed CLI version 1.0.9 does not support required model gpt-5.4',
      { installedVersion: '1.0.9', minimumVersion: '2.0.0', upgradeHint: 'npm install -g @anthropic-ai/claude-code' },
    )
  })

  await assert.rejects(
    () => env.hub.deliver(sid, { text: 'hello', when: 'now', clientMessageId: 'cmid_cli_ver_1' }),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_CLI_VERSION_UNSUPPORTED',
  )

  const afterBot = await registry.getBot(bot.id)
  assert.ok(afterBot)
  assert.equal(afterBot.runtimeHealth, 'circuit_open')
  assert.equal(afterBot.circuitBreaker?.open, true)
  assert.equal(afterBot.circuitBreaker?.causeCode, 'E_CLI_VERSION_UNSUPPORTED')
  assert.match(afterBot.circuitBreaker?.reason ?? '', /E_CLI_VERSION_UNSUPPORTED/)
  assert.match(afterBot.circuitBreaker?.reason ?? '', /npm install -g @anthropic-ai\/claude-code/)
  assert.equal(isAutoRecoverableCircuitBreaker(afterBot.circuitBreaker), false)
})

test('GET /api/v1/agents does NOT leak DSH engine compat fields onto external-mcp or missing-effDecl Bots', async () => {
  const registry = env.hub.botRegistry!
  const dshWithCompatEngine: AgentDecl['engine'] = {
    runtime: 'dsh',
    version: '0.2.0-dsh-internal',
    model: 'deepseek-chat',
    compatStatus: 'outdated',
    minimumVersion: '0.9.0',
    compatWarning: 'DSH runtime warning should never leak',
    upgradeHint: 'upgrade-dsh-should-never-leak',
    probeStatus: 'ok',
    diagnostics: [
      { code: 'W_DSH_INTERNAL', level: 'warn', message: 'DSH internal diag should never leak', at: 1_735_600_000_000 },
    ],
  }
  const makeServerBotDecl = (id: string, name: string): AgentDecl => ({
    id,
    kind: 'server-bot',
    name,
    state: 'ready',
    engine: {
      ...dshWithCompatEngine,
      ...({ dshExtraKey: 'must-not-leak' } as Record<string, unknown>),
    },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: true },
      withdraw: false,
      discover: false,
      mcpServers: true,
    },
  })

  await registry.upsertBot({
    id: 'bot_ext_noleak',
    kind: 'custom',
    name: 'External MCP Bot',
    executionMode: 'server',
    executorKind: 'external-mcp',
    executorEngine: 'external',
    hostDeviceId: null,
    hostAgentId: null,
    model: null,
  })
  await registry.upsertBot({
    id: 'bot_missing_effdecl',
    kind: 'custom',
    name: 'Missing Host CLI Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'missing_cli_id',
    model: null,
  })
  await registry.upsertBot({
    id: 'bot_bound_null_model_inherit',
    kind: 'custom',
    name: 'Bound CLI Bot Null Model Inherit',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
    model: null,
  })
  await registry.upsertBot({
    id: 'bot_bound_null_model_absent',
    kind: 'custom',
    name: 'Bound CLI Bot Null Model Absent',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'codex',
    hostDeviceId: deviceId,
    hostAgentId: 'codex_nomodel',
    model: null,
  })

  const codexNoModelDecl: AgentDecl = {
    id: 'codex_nomodel',
    kind: 'cli',
    name: 'Codex No Model',
    state: 'ready',
    engine: {
      runtime: 'codex',
      version: '0.118.0',
      compatStatus: 'supported',
      probeStatus: 'ok',
    },
    capabilities: {
      fork: 'native',
      ask: ['fork', 'digest'],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: false,
      mcpServers: true,
    },
  }

  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 5, [
        makeClaudeDecl({ version: '2.1.5', model: 'claude-sonnet-4-5', compatStatus: 'supported', compatWarning: undefined, upgradeHint: undefined }),
        codexNoModelDecl,
        makeServerBotDecl('bot_ext_noleak', 'External MCP Bot'),
        makeServerBotDecl('bot_missing_effdecl', 'Missing Host CLI Bot'),
        makeServerBotDecl('bot_bound_null_model_inherit', 'Bound CLI Bot Null Model Inherit'),
        makeServerBotDecl('bot_bound_null_model_absent', 'Bound CLI Bot Null Model Absent'),
      ]),
      meta: dev.meta,
    },
  })

  const listRes = await env.http('GET', '/api/v1/agents')
  assert.equal(listRes.status, 200)
  const agents = listRes.body.agents as Array<Record<string, any>>
  const compatKeys = ['version', 'compatStatus', 'minimumVersion', 'compatWarning', 'upgradeHint', 'probeStatus', 'diagnostics']

  const extRow = agents.find((a) => a.id === 'bot_ext_noleak' || a.botId === 'bot_ext_noleak')
  assert.ok(extRow, 'external-mcp bot should be listed')
  for (const k of compatKeys) {
    assert.equal(extRow.engine?.[k], undefined, `external-mcp bot must not inherit DSH engine.${k}`)
  }
  assert.equal(extRow.engine?.runtime, 'external')
  assert.equal(extRow.engine?.model, undefined, 'external-mcp bot must not leak DSH deepseek-chat model')
  assert.equal(extRow.engine?.dshExtraKey, undefined, 'external-mcp bot must not leak extra DSH engine keys')

  const missingRow = agents.find((a) => a.id === 'bot_missing_effdecl' || a.botId === 'bot_missing_effdecl')
  assert.ok(missingRow, 'missing-effDecl local-cli bot should be listed')
  for (const k of compatKeys) {
    assert.equal(missingRow.engine?.[k], undefined, `missing-effDecl bot must not inherit DSH engine.${k}`)
  }
  assert.equal(missingRow.engine?.runtime, 'claude')
  assert.equal(missingRow.engine?.model, undefined, 'missing-effDecl bot must not leak DSH deepseek-chat model')
  assert.equal(missingRow.engine?.dshExtraKey, undefined, 'missing-effDecl bot must not leak extra DSH engine keys')

  const inheritModelRow = agents.find((a) => a.id === 'bot_bound_null_model_inherit' || a.botId === 'bot_bound_null_model_inherit')
  assert.ok(inheritModelRow, 'bound CLI bot with null reg.model should be listed')
  assert.equal(inheritModelRow.engine?.runtime, 'claude')
  assert.equal(inheritModelRow.engine?.model, 'claude-sonnet-4-5', 'bound CLI bot with null reg.model must inherit effDecl.engine.model instead of DSH deepseek-chat')
  assert.equal(inheritModelRow.engine?.version, '2.1.5')
  assert.equal(inheritModelRow.engine?.compatStatus, 'supported')
  assert.equal(inheritModelRow.engine?.dshExtraKey, undefined)

  const absentModelRow = agents.find((a) => a.id === 'bot_bound_null_model_absent' || a.botId === 'bot_bound_null_model_absent')
  assert.ok(absentModelRow, 'bound CLI bot with null reg.model and no effDecl model should be listed')
  assert.equal(absentModelRow.engine?.runtime, 'codex')
  assert.equal(absentModelRow.engine?.model, undefined, 'bound CLI bot with null reg.model and absent effDecl.engine.model must omit model rather than leaking DSH deepseek-chat')
  assert.equal(absentModelRow.engine?.version, '0.118.0')
  assert.equal(absentModelRow.engine?.compatStatus, 'supported')
  assert.equal(absentModelRow.engine?.dshExtraKey, undefined)
})

test('POST /api/v1/agents/:botId/recheck resolves Bot host CLI and forwards force:true', async () => {
  const received: Array<Record<string, unknown>> = []
  const freshClaude = makeClaudeDecl({
    version: '2.2.0',
    compatStatus: 'supported',
    compatWarning: undefined,
    upgradeHint: undefined,
    diagnostics: [],
  })
  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    received.push({ ...params })
    return { agents: [freshClaude], changed: true }
  })

  const res = await env.http('POST', '/api/v1/agents/bot_cli_inherited/recheck', {
    body: { force: true },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(received[0], { agentId: 'claude', force: true })
  assert.equal(res.body.deviceId, deviceId)
  assert.equal(res.body.agentId, 'claude')
  assert.equal(res.body.changed, true)
  assert.equal(res.body.agent.engine.version, '2.2.0')
  assert.equal(res.body.agent.engine.compatStatus, 'supported')
})

test('state-only and probeStatus-only core.node.update invalidates catalogs & agentCommandsCache', async () => {
  let catalogCalls = 0
  let commandCalls = 0
  let currentModel = 'claude-state-1'
  let currentCommand = 'cmd-state-1'

  dev.handlers.set('node.agent.catalog', () => {
    catalogCalls++
    return {
      agentId: 'claude',
      models: [{ id: currentModel, name: currentModel }],
      model: currentModel,
      canSwitch: true,
      source: 'runtime',
    }
  })
  dev.handlers.set('node.agent.commands', () => {
    commandCalls++
    return {
      commands: [{ name: currentCommand, description: 'cmd', source: 'native' }],
      modes: [],
    }
  })

  const baseClaude = makeClaudeDecl(
    { version: '2.2.0', compatStatus: 'supported', probeStatus: 'ok', compatWarning: undefined, upgradeHint: undefined },
    { state: 'ready' },
  )
  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 6, [baseClaude]), meta: dev.meta },
  })

  // Seed both caches
  const c1 = await env.http('GET', `/api/v1/agents/claude/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(c1.status, 200)
  assert.equal(c1.body.catalog.model, 'claude-state-1')
  const cmd1 = await env.http('GET', `/api/v1/agents/claude/commands?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(cmd1.status, 200)
  assert.equal(cmd1.body.commands[0].name, 'cmd-state-1')
  assert.equal(catalogCalls, 1)
  assert.equal(commandCalls, 1)

  // 1. Change ONLY `state` (ready -> needs_login), keeping version/compatStatus/probeStatus/transport unchanged
  currentModel = 'claude-state-2'
  currentCommand = 'cmd-state-2'
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 7, [
        makeClaudeDecl(
          { version: '2.2.0', compatStatus: 'supported', probeStatus: 'ok', compatWarning: undefined, upgradeHint: undefined },
          { state: 'needs_login' },
        ),
      ]),
      meta: dev.meta,
    },
  })

  const c2 = await env.http('GET', `/api/v1/agents/claude/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(c2.status, 200)
  assert.equal(c2.body.catalog.model, 'claude-state-2')
  assert.equal(catalogCalls, 2, 'state-only update must invalidate catalog cache')
  const cmd2 = await env.http('GET', `/api/v1/agents/claude/commands?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(cmd2.status, 200)
  assert.equal(cmd2.body.commands[0].name, 'cmd-state-2')
  assert.equal(commandCalls, 2, 'state-only update must invalidate agentCommandsCache')

  // 2. Change ONLY `engine.probeStatus` (ok -> failed), keeping state/version/compatStatus/transport unchanged
  currentModel = 'claude-probe-3'
  currentCommand = 'cmd-probe-3'
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 8, [
        makeClaudeDecl(
          { version: '2.2.0', compatStatus: 'supported', probeStatus: 'timeout', compatWarning: undefined, upgradeHint: undefined },
          { state: 'needs_login' },
        ),
      ]),
      meta: dev.meta,
    },
  })

  const c3 = await env.http('GET', `/api/v1/agents/claude/catalog?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(c3.status, 200)
  assert.equal(c3.body.catalog.model, 'claude-probe-3')
  assert.equal(catalogCalls, 3, 'probeStatus-only update must invalidate catalog cache')
  const cmd3 = await env.http('GET', `/api/v1/agents/claude/commands?deviceId=${encodeURIComponent(deviceId)}`)
  assert.equal(cmd3.status, 200)
  assert.equal(cmd3.body.commands[0].name, 'cmd-probe-3')
  assert.equal(commandCalls, 3, 'probeStatus-only update must invalidate agentCommandsCache')
})

test('turn_ended { failure: cli_version } trips Bot circuit breaker, and upgrade recovery + reset gate work end-to-end', async () => {
  const waitUntil = async (fn: () => Promise<boolean>, timeoutMs = 1_500): Promise<boolean> => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return true
      await new Promise((r) => setTimeout(r, 15))
    }
    return fn()
  }

  const tooOldDecl = makeClaudeDecl({
    version: '1.0.9',
    compatStatus: 'too_old',
    minimumVersion: '2.0.0',
    compatWarning: 'Claude Code 1.0.9 is below minimum supported version 2.0.0',
    upgradeHint: 'npm install -g @anthropic-ai/claude-code',
  })
  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 9, [tooOldDecl]), meta: dev.meta },
  })

  const registry = env.hub.botRegistry!
  const botId = 'bot_cli_turn_ended'
  const sid = 'ses_bot_cli_turn_ended'
  await registry.upsertBot({
    id: botId,
    kind: 'custom',
    name: 'CLI Turn Ended Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
  })
  await env.store.upsertSession(deviceId, {
    id: sid,
    agentId: 'claude',
    title: 'CLI Turn Ended Session',
    state: 'running',
    startedBy: 'you',
    writes: false,
  })
  await env.db.query(
    `UPDATE sessions SET bot_id = $2, execution_mode = 'local', executor_kind = 'local-cli' WHERE id = $1`,
    [sid, botId],
  )
  await env.db.query(`UPDATE bots SET primary_session_id = $2 WHERE id = $1`, [botId, sid])

  // 1. `turn_ended { failure: 'cli_version' }` immediately trips the Bot circuit breaker
  await dev.append(sid, [
    ev(sid, 'turn_ended', 1, {
      outcome: { kind: 'failed', failure: 'cli_version', reason: 'Claude Code 1.0.9 unsupported' },
    }),
  ])

  const tripped = await waitUntil(async () => {
    const b = await registry.getBot(botId)
    return b?.runtimeHealth === 'circuit_open' && b.circuitBreaker?.causeCode === 'E_CLI_VERSION_UNSUPPORTED'
  })
  assert.equal(tripped, true, 'turn_ended { failure: cli_version } must trip Bot circuit breaker immediately')

  // 2. Manual circuit-breaker/reset force-rechecks and REJECTS while CLI is still too_old
  const resetRechecks: Array<Record<string, unknown>> = []
  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    resetRechecks.push({ ...params })
    return { agents: [tooOldDecl], changed: false }
  })
  const resetTooOldRes = await env.http('POST', `/api/v1/bots/${botId}/circuit-breaker/reset`, { body: {} })
  assert.equal(resetTooOldRes.status, 422, JSON.stringify(resetTooOldRes.body))
  assert.equal(resetTooOldRes.body.error.code, 'E_CLI_VERSION_UNSUPPORTED')
  assert.equal(resetTooOldRes.body.error.details.minimumVersion, '2.0.0')
  assert.equal(resetTooOldRes.body.error.details.compatWarning, 'Claude Code 1.0.9 is below minimum supported version 2.0.0')
  assert.equal(resetTooOldRes.body.error.details.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.deepEqual(resetRechecks[0], { agentId: 'claude', force: true })

  // 3. core.node.update WITHOUT a CLI version change MUST NOT auto-clear the E_CLI_* circuit breaker
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 10, [
        makeClaudeDecl({ version: '1.0.9', compatStatus: 'supported', compatWarning: undefined, upgradeHint: undefined }),
      ]),
      meta: dev.meta,
    },
  })
  await new Promise((r) => setTimeout(r, 80))
  const afterSameVersion = await registry.getBot(botId)
  assert.equal(afterSameVersion?.runtimeHealth, 'circuit_open', 'unchanged CLI version must NEVER auto-clear E_CLI_* circuit breaker')

  // 4. core.node.update with a newer version that is STILL too_old MUST NOT auto-clear
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 11, [
        makeClaudeDecl({ version: '1.5.0', compatStatus: 'too_old' }),
      ]),
      meta: dev.meta,
    },
  })
  await new Promise((r) => setTimeout(r, 80))
  const afterStillTooOld = await registry.getBot(botId)
  assert.equal(afterStillTooOld?.runtimeHealth, 'circuit_open', 'newer but still too_old CLI must NOT auto-clear breaker')

  // 5. core.node.update reporting an upgraded supported ready version AUTO-RECOVERS the breaker
  const upgradedDecl = makeClaudeDecl({
    version: '2.2.0',
    compatStatus: 'supported',
    compatWarning: undefined,
    upgradeHint: undefined,
    diagnostics: [],
  })
  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 12, [upgradedDecl]), meta: dev.meta },
  })
  const autoRecovered = await waitUntil(async () => {
    const b = await registry.getBot(botId)
    return b?.runtimeHealth === 'healthy' && b.circuitBreaker?.open !== true
  })
  assert.equal(autoRecovered, true, 'upgraded supported ready CLI via core.node.update must auto-recover E_CLI_* breaker')

  // 6. Re-trip with E_CLI_FLAG_UNSUPPORTED and verify manual circuit-breaker/reset succeeds once recheck confirms supported
  await registry.tripCircuitBreaker(botId, {
    code: 'E_BOT_CIRCUIT_OPEN',
    causeCode: 'E_CLI_FLAG_UNSUPPORTED',
    reason: 'E_CLI_FLAG_UNSUPPORTED: --include-partial-messages unsupported',
  })
  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    resetRechecks.push({ ...params })
    return { agents: [upgradedDecl], changed: false }
  })
  const resetOkRes = await env.http('POST', `/api/v1/bots/${botId}/circuit-breaker/reset`, { body: {} })
  assert.equal(resetOkRes.status, 200, JSON.stringify(resetOkRes.body))
  assert.equal(resetOkRes.body.ok, true)
  assert.equal(resetOkRes.body.bot.runtimeHealth, 'healthy')
  assert.deepEqual(resetRechecks[1], { agentId: 'claude', force: true })
})

test('POST /api/v1/agents/dsh/recheck resolves Chief bound CLI executor (same-device & cross-device) and ag_monitor alias', async () => {
  const registry = env.hub.botRegistry!
  await registry.ensureChiefRow()

  const dshSuperDecl: AgentDecl = {
    id: 'dsh',
    kind: 'super',
    name: 'Anywhere',
    state: 'ready',
    engine: { runtime: 'dsh', version: '0.2.0', model: 'deepseek-chat' },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: true },
      withdraw: false,
      discover: false,
      mcpServers: true,
    },
  }
  const makeCodexDecl = (version: string): AgentDecl => ({
    id: 'codex',
    kind: 'cli',
    name: 'Codex',
    state: 'ready',
    engine: {
      runtime: 'codex',
      version,
      model: 'gpt-5',
      compatStatus: 'supported',
      probeStatus: 'ok',
    },
    capabilities: {
      fork: 'native',
      ask: ['fork', 'digest'],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: false,
      mcpServers: true,
    },
  })

  // 1. Same-device Chief binding: `dev` declares both `{ id: 'dsh', kind: 'super' }` and `codex`,
  //    while BotRegistry `chief` is bound to `(deviceId, 'codex')`.
  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 13, [dshSuperDecl, makeCodexDecl('0.118.0')]), meta: dev.meta },
  })
  await env.db.query(
    `UPDATE bots
        SET execution_mode = 'local',
            executor_kind = 'local-cli',
            executor_engine = 'codex',
            host_device_id = $1,
            host_agent_id = 'codex',
            model = NULL,
            updated_at = $2
      WHERE id = 'chief'`,
    [deviceId, Date.now()],
  )

  const dev1Rechecks: Array<Record<string, unknown>> = []
  dev.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
    dev1Rechecks.push({ ...params })
    return { agents: [makeCodexDecl('0.119.0')], changed: true }
  })

  const sameDevRes = await env.http('POST', '/api/v1/agents/dsh/recheck', { body: { force: true } })
  assert.equal(sameDevRes.status, 200, JSON.stringify(sameDevRes.body))
  assert.deepEqual(dev1Rechecks, [{ agentId: 'codex', force: true }])
  assert.equal(sameDevRes.body.deviceId, deviceId)
  assert.equal(sameDevRes.body.agentId, 'codex')
  assert.equal(sameDevRes.body.agent.id, 'codex')
  assert.equal(sameDevRes.body.agent.engine.version, '0.119.0')

  // 2. Cross-device Chief binding + worker bot alias `ag_monitor`:
  //    `dev` declares ONLY `{ id: 'dsh', kind: 'super' }` (no `codex`);
  //    `dev2` declares ONLY `codex` (no `dsh`).
  const p2 = await env.pairDevice('cli-codex-remote-host')
  const dev2 = new TestDevice(env, p2.token, 'cli-codex-remote-host')
  dev2.meta = { capabilities: ['local-bot-host', 'cli-agent-host'] }
  dev2.agents = [makeCodexDecl('0.118.0')]
  try {
    await dev2.connect({ revision: 1 })
    await dev.rpc('core.node.update', {
      node: { ...nodeHello('cli-multiversion-host', 14, [dshSuperDecl]), meta: dev.meta },
    })
    await env.db.query(
      `UPDATE bots
          SET execution_mode = 'local',
              executor_kind = 'local-cli',
              executor_engine = 'codex',
              host_device_id = $1,
              host_agent_id = 'codex',
              updated_at = $2
        WHERE id = 'chief'`,
      [p2.deviceId, Date.now()],
    )

    dev1Rechecks.length = 0
    const dev2Rechecks: Array<Record<string, unknown>> = []
    dev2.handlers.set('node.agent.recheck', (params: Record<string, unknown>) => {
      dev2Rechecks.push({ ...params })
      return { agents: [makeCodexDecl('0.120.0')], changed: true }
    })

    // Without deviceId hint (must resolve via isSuperAgent -> chief -> dev2/codex, NOT 404 or dev1/dsh)
    const crossNoHint = await env.http('POST', '/api/v1/agents/dsh/recheck', { body: { force: true } })
    assert.equal(crossNoHint.status, 200, JSON.stringify(crossNoHint.body))
    assert.equal(dev1Rechecks.length, 0, 'DSH host must not be rechecked when Chief is bound to remote CLI')
    assert.deepEqual(dev2Rechecks[0], { agentId: 'codex', force: true })
    assert.equal(crossNoHint.body.deviceId, p2.deviceId)
    assert.equal(crossNoHint.body.agentId, 'codex')
    assert.equal(crossNoHint.body.agent.engine.version, '0.120.0')

    // With ?deviceId=<boundCliDevice> (matches GET /api/v1/agents Chief deviceId)
    const crossWithHint = await env.http(
      'POST',
      `/api/v1/agents/dsh/recheck?deviceId=${encodeURIComponent(p2.deviceId)}`,
      { body: { force: true } },
    )
    assert.equal(crossWithHint.status, 200, JSON.stringify(crossWithHint.body))
    assert.deepEqual(dev2Rechecks[1], { agentId: 'codex', force: true })
    assert.equal(crossWithHint.body.deviceId, p2.deviceId)
    assert.equal(crossWithHint.body.agentId, 'codex')

    // Worker bot alias `ag_monitor` resolving to a monitor row stored under a distinct primary ID
    await env.db.query(`DELETE FROM bots WHERE id = 'ag_monitor'`)
    await registry.upsertBot({
      id: 'bot_monitor_alias_recheck',
      kind: 'monitor',
      name: 'Monitor Worker Alias',
      executionMode: 'local',
      executorKind: 'local-cli',
      executorEngine: 'codex',
      hostDeviceId: p2.deviceId,
      hostAgentId: 'codex',
      followChiefConfig: false,
    })

    const monitorRes = await env.http('POST', '/api/v1/agents/ag_monitor/recheck', { body: { force: true } })
    assert.equal(monitorRes.status, 200, JSON.stringify(monitorRes.body))
    assert.deepEqual(dev2Rechecks[2], { agentId: 'codex', force: true })
    assert.equal(monitorRes.body.deviceId, p2.deviceId)
    assert.equal(monitorRes.body.agentId, 'codex')
    assert.equal(monitorRes.body.agent.engine.version, '0.120.0')
  } finally {
    dev2.close()
  }
})

test('recoverOfflineCircuitBreakersForDevice recovers from undefined prevVersion -> 2.1.50 and respects isolated executorAuth on needs_login host', async () => {
  const waitUntil = async (fn: () => Promise<boolean>, timeoutMs = 1_500): Promise<boolean> => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return true
      await new Promise((r) => setTimeout(r, 15))
    }
    return fn()
  }

  const registry = env.hub.botRegistry!

  // 1. prevAgents has `version: undefined` -> upgraded `version: '2.1.50'` auto-recovers E_CLI_* breaker
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 15, [
        makeClaudeDecl({ version: undefined, compatStatus: 'too_old', probeStatus: 'timeout' }, { state: 'ready' }),
      ]),
      meta: dev.meta,
    },
  })
  const undefVerBot = await registry.upsertBot({
    id: 'bot_cli_recover_undef_ver',
    kind: 'custom',
    name: 'Undef Prev Version Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
  })
  await registry.tripCircuitBreaker(undefVerBot.id, {
    code: 'E_BOT_CIRCUIT_OPEN',
    causeCode: 'E_CLI_VERSION_UNSUPPORTED',
    reason: 'E_CLI_VERSION_UNSUPPORTED: unknown/old version',
  })

  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 16, [
        makeClaudeDecl(
          { version: '2.1.50', compatStatus: 'supported', probeStatus: 'ok', compatWarning: undefined, upgradeHint: undefined, diagnostics: [] },
          { state: 'ready' },
        ),
      ]),
      meta: dev.meta,
    },
  })
  const recoveredFromUndef = await waitUntil(async () => {
    const b = await registry.getBot(undefVerBot.id)
    return b?.runtimeHealth === 'healthy' && b.circuitBreaker?.open !== true
  })
  assert.equal(recoveredFromUndef, true, 'prevAgents version:undefined -> 2.1.50 must auto-recover E_CLI_* circuit breaker')

  // 2. Host CLI stays `needs_login` while upgrading from `too_old` (1.0.9) -> `supported` (2.1.50):
  //    - Bot WITH isolated `executorAuth.configured === true` auto-recovers
  //    - Bot WITHOUT isolated `executorAuth` stays `circuit_open`
  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 17, [
        makeClaudeDecl({ version: '1.0.9', compatStatus: 'too_old' }, { state: 'needs_login' }),
      ]),
      meta: dev.meta,
    },
  })

  const isolatedBot = await registry.upsertBot({
    id: 'bot_cli_recover_isolated_auth',
    kind: 'custom',
    name: 'Isolated Auth Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
  })
  const plainBot = await registry.upsertBot({
    id: 'bot_cli_recover_no_isolated_auth',
    kind: 'custom',
    name: 'Host Auth Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: deviceId,
    hostAgentId: 'claude',
  })
  await env.db.query(
    `UPDATE bots SET executor_auth_meta = $2::jsonb WHERE id = $1`,
    [
      isolatedBot.id,
      JSON.stringify({ configured: true, engine: 'claude', mode: 'api_key', baseUrl: null, keyHint: 'sk-***1234', updatedAt: Date.now() }),
    ],
  )
  await registry.tripCircuitBreaker(isolatedBot.id, {
    code: 'E_BOT_CIRCUIT_OPEN',
    causeCode: 'E_CLI_VERSION_UNSUPPORTED',
    reason: 'E_CLI_VERSION_UNSUPPORTED: Claude Code 1.0.9 too old',
  })
  await registry.tripCircuitBreaker(plainBot.id, {
    code: 'E_BOT_CIRCUIT_OPEN',
    causeCode: 'E_CLI_VERSION_UNSUPPORTED',
    reason: 'E_CLI_VERSION_UNSUPPORTED: Claude Code 1.0.9 too old',
  })

  await dev.rpc('core.node.update', {
    node: {
      ...nodeHello('cli-multiversion-host', 18, [
        makeClaudeDecl(
          { version: '2.1.50', compatStatus: 'supported', probeStatus: 'ok', compatWarning: undefined, upgradeHint: undefined, diagnostics: [] },
          { state: 'needs_login' },
        ),
      ]),
      meta: dev.meta,
    },
  })

  const isolatedRecovered = await waitUntil(async () => {
    const b = await registry.getBot(isolatedBot.id)
    return b?.runtimeHealth === 'healthy' && b.circuitBreaker?.open !== true
  })
  assert.equal(isolatedRecovered, true, 'Bot with isolated executorAuth.configured=true must auto-recover on needs_login host after CLI upgrade')

  const plainAfter = await registry.getBot(plainBot.id)
  assert.equal(plainAfter?.runtimeHealth, 'circuit_open', 'Bot without isolated executorAuth must stay circuit_open while host CLI is needs_login')
})

test('assertBotCurrentExecutorReadyForReset handles offline device, external-mcp, and dsh-builtin paths', async () => {
  const registry = env.hub.botRegistry!

  // 1. Offline device rejects with E_DEVICE_OFFLINE
  const offlinePair = await env.pairDevice('cli-offline-reset-host')
  const offlineBot = await registry.upsertBot({
    id: 'bot_reset_offline',
    kind: 'custom',
    name: 'Offline Reset Bot',
    executionMode: 'local',
    executorKind: 'local-cli',
    executorEngine: 'claude',
    hostDeviceId: offlinePair.deviceId,
    hostAgentId: 'claude',
  })
  await assert.rejects(
    () => env.hub.assertBotCurrentExecutorReadyForReset(offlineBot),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_DEVICE_OFFLINE',
  )

  // 2. external-mcp: missing connector -> E_AGENT_UNAVAILABLE; revoked -> E_UNAUTHENTICATED; active -> resolves
  const extBot = await registry.upsertBot({
    id: 'bot_reset_external_mcp',
    kind: 'custom',
    name: 'External Reset Bot',
    executionMode: 'server',
    executorKind: 'external-mcp',
    executorEngine: 'external',
    hostDeviceId: null,
    hostAgentId: null,
  })
  await assert.rejects(
    () => env.hub.assertBotCurrentExecutorReadyForReset(extBot),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_AGENT_UNAVAILABLE',
  )

  const now = Date.now()
  await env.db.query(
    `INSERT INTO bot_external_connectors(bot_id, trigger_url, mcp_token_revoked_at, last_wake_state, created_at, updated_at)
     VALUES ($1, 'https://example.com/wake', $2, 'revoked', $2, $2)`,
    [extBot.id, now],
  )
  await assert.rejects(
    () => env.hub.assertBotCurrentExecutorReadyForReset(extBot),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_UNAUTHENTICATED',
  )

  await env.db.query(
    `UPDATE bot_external_connectors SET mcp_token_revoked_at = NULL, last_wake_state = 'idle', updated_at = $2 WHERE bot_id = $1`,
    [extBot.id, now + 1],
  )
  await env.hub.assertBotCurrentExecutorReadyForReset(extBot)

  // 3. dsh-builtin: unavailable -> E_AGENT_UNAVAILABLE; needs_login -> E_UNAUTHENTICATED; ready -> resolves
  const dshBot = await registry.upsertBot({
    id: 'bot_reset_dsh_builtin',
    kind: 'custom',
    name: 'DSH Builtin Reset Bot',
    executionMode: 'local',
    executorKind: 'dsh-builtin',
    executorEngine: 'dsh',
    hostDeviceId: deviceId,
    hostAgentId: 'dsh',
  })
  const makeDshDecl = (state: AgentDecl['state']): AgentDecl => ({
    id: 'dsh',
    kind: 'super',
    name: 'Anywhere',
    state,
    engine: { runtime: 'dsh', version: '0.2.0', model: 'deepseek-chat' },
    capabilities: {
      fork: 'none',
      ask: ['digest'],
      steer: true,
      queue: { supported: true, durable: true },
      withdraw: false,
      discover: false,
      mcpServers: true,
    },
  })

  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 19, [makeDshDecl('unavailable')]), meta: dev.meta },
  })
  await assert.rejects(
    () => env.hub.assertBotCurrentExecutorReadyForReset(dshBot),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_AGENT_UNAVAILABLE',
  )

  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 20, [makeDshDecl('needs_login')]), meta: dev.meta },
  })
  await assert.rejects(
    () => env.hub.assertBotCurrentExecutorReadyForReset(dshBot),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_UNAUTHENTICATED',
  )

  await dev.rpc('core.node.update', {
    node: { ...nodeHello('cli-multiversion-host', 21, [makeDshDecl('ready')]), meta: dev.meta },
  })
  await env.hub.assertBotCurrentExecutorReadyForReset(dshBot)
})
