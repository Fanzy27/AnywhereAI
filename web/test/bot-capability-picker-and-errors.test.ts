import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import {
  buildEqualExecutorGroups,
  inferEngineForUiAgent,
  pickDefaultExecutorSelection,
  resolveExecutorSelection,
} from '../src/features/bots/botExecutorPickerModel.ts'
import type { HubAgent, HubDevice } from '../src/lib/api/mappers.ts'
import { errText } from '../src/features/live/errors.ts'
import zhLive from '../src/i18n/zh/live.ts'
import enLive from '../src/i18n/en/live.ts'
import type { Agent } from '../src/data/types.ts'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, any>>(rel: string): Promise<T> => {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

function makeT(dict: Record<string, string>) {
  return (key: string, vars?: Record<string, string | number>): string => {
    let text = dict[key] ?? key
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

function makeDevice(overrides: Partial<HubDevice> & { id: string; name: string }): HubDevice {
  return {
    platform: 'macos',
    createdAt: 1_700_000_000_000,
    revoked: false,
    online: true,
    role: 'device',
    agents: [],
    ...overrides,
  }
}

function makeAgent(overrides: Partial<Agent> & { id: string; deviceId: string; kind: Agent['kind']; name: string }): Agent {
  return {
    role: '',
    state: 'idle',
    model: 'default',
    tokensToday: 0,
    docScope: { read: '*', write: '' },
    ...overrides,
  }
}

test('inferEngineForUiAgent never misclassifies codex-acp/claude-acp as local-cli and recognizes custom profiles via runtime/dialect', () => {
  assert.deepEqual(
    inferEngineForUiAgent(makeAgent({ id: 'dev_mac:codex-acp', deviceId: 'dev_mac', kind: 'cli', name: 'Codex (ACP)' })),
    { executorKind: 'acp', executorEngine: 'other' },
  )
  assert.deepEqual(
    inferEngineForUiAgent(makeAgent({ id: 'dev_mac:claude-acp', deviceId: 'dev_mac', kind: 'cli', name: 'Claude (ACP)', transport: 'acp', dialect: 'claude-acp' })),
    { executorKind: 'acp', executorEngine: 'other' },
  )
  assert.deepEqual(
    inferEngineForUiAgent(makeAgent({ id: 'dev_mac:cursor', deviceId: 'dev_mac', kind: 'cli', name: 'Cursor Agent', transport: 'acp', dialect: 'cursor' })),
    { executorKind: 'acp', executorEngine: 'other' },
  )
  assert.deepEqual(
    inferEngineForUiAgent(makeAgent({ id: 'dev_mac:work-cc', deviceId: 'dev_mac', kind: 'cli', name: 'Work Claude', runtime: 'claude' })),
    { executorKind: 'local-cli', executorEngine: 'claude' },
  )
  assert.deepEqual(
    inferEngineForUiAgent(makeAgent({ id: 'dev_mac:work-cx', deviceId: 'dev_mac', kind: 'cli', name: 'Work Codex', runtime: 'codex' })),
    { executorKind: 'local-cli', executorEngine: 'codex' },
  )
  assert.deepEqual(
    inferEngineForUiAgent(makeAgent({ id: 'dev_mac:agy-pro', deviceId: 'dev_mac', kind: 'cli', name: 'Antigravity Pro', transport: 'acp', dialect: 'antigravity' })),
    { executorKind: 'acp', executorEngine: 'antigravity' },
  )
})

test('mapAgent propagates mcpServers, transport, and dialect capabilities from HubAgent', async () => {
  const { mapAgent } = await loadTs<{ mapAgent: (a: HubAgent) => Agent }>('../src/lib/api/mappers.ts')
  const hubAgent: HubAgent = {
    id: 'agy-pro',
    deviceId: 'dev_mac',
    deviceName: 'MacBook',
    deviceOnline: true,
    kind: 'cli',
    name: 'Antigravity Pro',
    state: 'ready',
    engine: { runtime: 'acp:agy-pro', model: 'gemini-3.1-pro' },
    capabilities: { mcpServers: true, transport: 'acp', dialect: 'antigravity' },
  }
  const mapped = mapAgent(hubAgent)
  assert.equal(mapped.mcpServers, true)
  assert.equal(mapped.transport, 'acp')
  assert.equal(mapped.dialect, 'antigravity')
  assert.deepEqual(inferEngineForUiAgent(mapped), { executorKind: 'acp', executorEngine: 'antigravity' })

  const bareCli = mapAgent({
    ...hubAgent,
    id: 'bare-cli',
    name: 'Bare CLI',
    engine: { runtime: 'claude' },
    capabilities: { mcpServers: false, transport: 'cli' },
  })
  assert.equal(bareCli.mcpServers, false)
})

test('Creation-mode executor picker blocks ssh-relay, rebound-Chief fake DSH, standby DSH, codex-acp, and no-MCP agents', () => {
  const devices: HubDevice[] = [
    makeDevice({
      id: 'dev_local_standby',
      name: 'Local Standby Mac',
      platform: 'macos',
      meta: { capabilities: ['local-bot-host'] },
      agents: [{ id: 'dsh' }, { id: 'claude' }, { id: 'codex-acp' }, { id: 'bare-claude' }],
    }),
    makeDevice({
      id: 'dev_mac_rebound',
      name: 'Work Mac (Chief rebound here)',
      platform: 'macos',
      agents: [{ id: 'antigravity' }],
    }),
    makeDevice({
      id: 'dev_ssh_gpu',
      name: 'GPU Box (SSH)',
      platform: 'linux',
      meta: { transport: 'ssh-relay', sshHost: 'gpu.internal' },
      agents: [{ id: 'claude' }],
    }),
  ]

  const agents: Agent[] = [
    makeAgent({ id: 'dev_local_standby:dsh', deviceId: 'dev_local_standby', kind: 'super', name: 'Anywhere', awaitingModel: true }),
    makeAgent({ id: 'dev_local_standby:claude', deviceId: 'dev_local_standby', kind: 'cli', name: 'Claude Code', runtime: 'claude', mcpServers: true }),
    makeAgent({ id: 'dev_local_standby:codex-acp', deviceId: 'dev_local_standby', kind: 'cli', name: 'Codex (ACP)', transport: 'acp', dialect: 'codex-acp' }),
    makeAgent({ id: 'dev_local_standby:bare-claude', deviceId: 'dev_local_standby', kind: 'cli', name: 'Bare Claude', runtime: 'claude', mcpServers: false }),
    // Rebound Chief lives on Work Mac with executorKind: 'acp' — MUST NOT synthesize a fake DSH option on Work Mac!
    makeAgent({ id: 'dev_mac_rebound:chief', deviceId: 'dev_mac_rebound', kind: 'super', name: 'Anywhere', executorKind: 'acp', executorEngine: 'antigravity' }),
    makeAgent({ id: 'dev_mac_rebound:antigravity', deviceId: 'dev_mac_rebound', kind: 'cli', name: 'Antigravity', transport: 'acp', dialect: 'antigravity', mcpServers: true }),
    makeAgent({ id: 'dev_ssh_gpu:claude', deviceId: 'dev_ssh_gpu', kind: 'cli', name: 'Claude Code', runtime: 'claude', mcpServers: true }),
  ]

  const model = buildEqualExecutorGroups({ devices, agents })

  // Standby DSH is NOT treated as defaultDshDeviceId, and rebound Chief is NOT treated as DSH
  assert.equal(model.defaultDshDeviceId, null)

  const standbyDev = model.devices.find((d) => d.deviceId === 'dev_local_standby')!
  const standbyDsh = standbyDev.agents.find((a) => a.executorKind === 'dsh-builtin')!
  assert.equal(standbyDsh.selectable, false)
  assert.equal(standbyDsh.unavailableReason, 'awaiting_model')

  const standbyClaude = standbyDev.agents.find((a) => a.agentId === 'claude')!
  assert.equal(standbyClaude.selectable, true)

  const codexAcp = standbyDev.agents.find((a) => a.agentId === 'codex-acp')!
  assert.equal(codexAcp.executorKind, 'acp')
  assert.equal(codexAcp.selectable, false)
  assert.equal(codexAcp.unavailableReason, 'unverified')

  const bareClaude = standbyDev.agents.find((a) => a.agentId === 'bare-claude')!
  assert.equal(bareClaude.selectable, false)
  assert.equal(bareClaude.unavailableReason, 'no_mcp')

  // Work Mac MUST NOT have a fabricated DSH option; Antigravity IS selectable
  const reboundDev = model.devices.find((d) => d.deviceId === 'dev_mac_rebound')!
  assert.equal(reboundDev.agents.some((a) => a.executorKind === 'dsh-builtin'), false)
  assert.equal(reboundDev.agents.find((a) => a.agentId === 'antigravity')?.selectable, true)

  // SSH-relay GPU box marks its CLI agent as ssh_relay (non-selectable)
  const sshDev = model.devices.find((d) => d.deviceId === 'dev_ssh_gpu')!
  const sshClaude = sshDev.agents.find((a) => a.agentId === 'claude')!
  assert.equal(sshClaude.selectable, false)
  assert.equal(sshClaude.unavailableReason, 'ssh_relay')

  // Default selection skips standby DSH and picks a genuinely ready executor
  const def = pickDefaultExecutorSelection(model)
  const defRes = resolveExecutorSelection(model, def)
  assert.equal(defRes.isValidForCreate, true)
  assert.notEqual(defRes.agent?.executorKind, 'dsh-builtin')
})

test('errText surfaces exact actionable zh/en guidance for E_CAPABILITY_UNSUPPORTED rejectedReasons', () => {
  const tZh = makeT(zhLive)
  const tEn = makeT(enLive)

  const cases: Array<{ reason: string; zhMatch: RegExp; enMatch: RegExp }> = [
    { reason: 'ssh_relay_unsupported: SSH 中继不支持', zhMatch: /SSH 中继/, enMatch: /SSH-relayed/ },
    { reason: 'dsh_awaiting_model: 未配置模型', zhMatch: /模型 API/, enMatch: /Model API/ },
    { reason: 'executor_not_authenticated: needs_login', zhMatch: /登录鉴权/, enMatch: /not signed in/ },
    { reason: 'executor_not_enabled: Cursor Agent (ACP) 暂不解锁', zhMatch: /Cursor Agent/, enMatch: /Cursor Agent/ },
    { reason: 'executor_not_enabled: ACP 方言「codex-acp」尚未通过核验', zhMatch: /codex-acp/, enMatch: /codex-acp/ },
    { reason: 'isolation_required: missing sandbox', zhMatch: /独立隔离/, enMatch: /isolated sandbox/ },
    { reason: 'session_inspect: executor lacks Hub MCP client access', zhMatch: /MCP/, enMatch: /Hub MCP/ },
  ]

  for (const c of cases) {
    const zh = errText(tZh, 'E_CAPABILITY_UNSUPPORTED', { capabilityParity: { rejectedReasons: [c.reason] } })
    const en = errText(tEn, 'E_CAPABILITY_UNSUPPORTED', { capabilityParity: { rejectedReasons: [c.reason] } })
    assert.match(zh, c.zhMatch, `zh mismatch for ${c.reason}: ${zh}`)
    assert.match(en, c.enMatch, `en mismatch for ${c.reason}: ${en}`)
    assert.doesNotMatch(zh, /拒绝切换/, `generic switch-only wording must not appear for ${c.reason}`)
  }

  // Fallback without structured details also avoids misleading switch-only wording
  const fallbackZh = errText(tZh, 'E_CAPABILITY_UNSUPPORTED')
  assert.doesNotMatch(fallbackZh, /拒绝切换/)
  assert.match(fallbackZh, /登录状态|MCP/)
})
