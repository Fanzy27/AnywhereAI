import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildEqualExecutorGroups,
  pickDefaultExecutorSelection,
  resolveCustomBotCreateStrategy,
  resolveExecutorSelection,
  shouldShowChiefNonServerAdvisory,
} from '../src/features/bots/botExecutorPickerModel.ts'
import type { Agent } from '../src/data/types.ts'
import type { HubDevice } from '../src/lib/api/mappers.ts'

const here = dirname(fileURLToPath(import.meta.url))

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

test('Equal-footed executor model treats server, local, SSH, and 0-agent devices as peers and disables create on empty devices', () => {
  const devices: HubDevice[] = [
    makeDevice({
      id: 'dev_srv',
      name: '云端服务器',
      platform: 'linux',
      meta: { capabilities: ['server-bot-host'] },
      agents: [{ id: 'chief' }],
    }),
    makeDevice({
      id: 'dev_mac',
      name: 'MacBook Pro',
      platform: 'macos',
      agents: [{ id: 'claude' }, { id: 'antigravity' }],
    }),
    makeDevice({
      id: 'dev_win_empty',
      name: '办公室 Windows',
      platform: 'windows',
      agents: [], // paired device with zero agents!
    }),
    makeDevice({
      id: 'dev_phone_client',
      name: 'iPhone',
      platform: 'ios',
      role: 'client',
      agents: [], // pure client token must be excluded
    }),
  ]

  const agents: Agent[] = [
    makeAgent({ id: 'dev_srv:chief', deviceId: 'dev_srv', kind: 'super', name: 'Anywhere' }),
    makeAgent({ id: 'dev_srv:bot_custom1', deviceId: 'dev_srv', kind: 'server-bot', name: '周报助手' }),
    makeAgent({ id: 'dev_mac:claude', deviceId: 'dev_mac', kind: 'cli', name: 'Claude Code', model: 'claude-sonnet-4-6' }),
    makeAgent({ id: 'dev_mac:antigravity', deviceId: 'dev_mac', kind: 'cli', executorKind: 'acp', executorEngine: 'antigravity', name: 'Antigravity', model: 'gemini-3.1-pro' }),
  ]

  const model = buildEqualExecutorGroups({ devices, agents, projectDeviceId: 'dev_mac' })

  // Pure mobile client excluded; 0-agent paired Windows device IS included!
  assert.deepEqual(model.devices.map((d) => d.deviceId), ['dev_srv', 'dev_mac', 'dev_win_empty'])
  assert.equal(model.devices[0]?.isServer, true)
  assert.equal(model.devices[1]?.isProjectDevice, true)
  assert.equal(model.devices[2]?.agents.length, 0)
  assert.equal(model.devices[2]?.selectableCount, 0)

  // Custom server-bots are NOT offered as execution engines
  assert.equal(model.devices[0]?.agents.some((a) => a.agentId === 'bot_custom1'), false)
  // Server DSH + Mac Claude + Mac Antigravity are all selectable peers
  assert.equal(model.devices[0]?.agents[0]?.executorKind, 'dsh-builtin')
  assert.equal(model.devices[1]?.agents.map((a) => a.executorEngine).join(','), 'claude,antigravity')

  // Default prefers online server DSH
  const def = pickDefaultExecutorSelection(model)
  assert.equal(def.deviceId, 'dev_srv')
  const defRes = resolveExecutorSelection(model, def)
  assert.equal(defRes.isValidForCreate, true)
  assert.equal(resolveCustomBotCreateStrategy(defRes.agent, model.defaultDshDeviceId), 'legacy_dsh')

  // Selecting MacBook Claude uses registry create API directly
  const macClaude = model.devices[1]!.agents[0]!
  assert.equal(resolveCustomBotCreateStrategy(macClaude, model.defaultDshDeviceId), 'registry')

  // Selecting the 0-agent Windows device marks create invalid (disables submit)
  const emptyRes = resolveExecutorSelection(model, { deviceId: 'dev_win_empty', agentKey: null })
  assert.equal(emptyRes.device?.deviceId, 'dev_win_empty')
  assert.equal(emptyRes.agent, undefined)
  assert.equal(emptyRes.isValidForCreate, false)
})

test('Chief non-server advisory triggers only for Chief on non-server devices (never blocks)', () => {
  const devices: HubDevice[] = [
    makeDevice({ id: 'dev_srv', name: 'Server', platform: 'linux', meta: { capabilities: ['server-bot-host'] } }),
    makeDevice({ id: 'dev_mac', name: 'Mac', platform: 'macos', agents: [{ id: 'claude' }] }),
  ]
  const agents: Agent[] = [
    makeAgent({ id: 'dev_srv:chief', deviceId: 'dev_srv', kind: 'super', name: 'Anywhere' }),
    makeAgent({ id: 'dev_mac:claude', deviceId: 'dev_mac', kind: 'cli', name: 'Claude Code' }),
  ]
  const model = buildEqualExecutorGroups({ devices, agents })
  const srv = model.devices.find((d) => d.deviceId === 'dev_srv')
  const mac = model.devices.find((d) => d.deviceId === 'dev_mac')

  assert.equal(shouldShowChiefNonServerAdvisory(true, srv), false)
  assert.equal(shouldShowChiefNonServerAdvisory(true, mac), true)
  assert.equal(shouldShowChiefNonServerAdvisory(false, mac), false)
})

test('Context menu consolidation & creation modals wiring checks', () => {
  const chatSrc = readFileSync(resolve(here, '..', 'src/pages/chat/index.tsx'), 'utf8')
  const phoneKeepersSrc = readFileSync(resolve(here, '..', 'src/pages/chat/PhoneKeepers.tsx'), 'utf8')
  const botCreateSrc = readFileSync(resolve(here, '..', 'src/features/chat/BotCreate.tsx'), 'utf8')
  const projectModalSrc = readFileSync(resolve(here, '..', 'src/features/chat/ProjectModal.tsx'), 'utf8')
  const botSettingsSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotSettingsModal.tsx'), 'utf8')

  // Right-click & mobile long-press menus collapse the 4 config options into a single `bot-config` entry
  assert.equal((chatSrc.match(/id:\s*'bot-config'/g) ?? []).length >= 3, true)
  assert.equal(chatSrc.includes("id: 'executor-config'"), false)
  assert.equal(chatSrc.includes("id: 'model-config'"), false)
  assert.equal(chatSrc.includes("id: 'manage-mcp'"), false)

  // Phone profile sheet also collapses Bot settings rows into one unified entry
  assert.equal(phoneKeepersSrc.includes('phone-profile-edit-bot'), true)
  assert.equal(phoneKeepersSrc.includes('phone-profile-edit-executor'), false)
  assert.equal(phoneKeepersSrc.includes('phone-profile-edit-mcp'), false)

  // Both creation flows wire BotExecutorLinePicker and disable submit when device has no usable Agent
  assert.equal(botCreateSrc.includes('BotExecutorLinePicker'), true)
  assert.equal(botCreateSrc.includes('CompactBotAvatarField'), true)
  assert.equal(botCreateSrc.includes('executorMissing'), true)
  assert.equal(projectModalSrc.includes('BotExecutorLinePicker'), true)
  assert.equal(projectModalSrc.includes('keeperExecMissing'), true)

  // Simplified 3-tab BotSettingsModal (general + unified runtime & model + mcp) & quiet advanced folds
  const botExecModalSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotExecutorModal.tsx'), 'utf8')
  const linePickerSrc = readFileSync(resolve(here, '..', 'src/features/bots/BotExecutorLinePicker.tsx'), 'utf8')
  const botInfoSrc = readFileSync(resolve(here, '..', 'src/features/inspector/BotInfoTab.tsx'), 'utf8')
  const sourcesSrc = readFileSync(resolve(here, '..', 'src/pages/sources/index.tsx'), 'utf8')

  assert.equal(botSettingsSrc.includes("tab === 'general'"), true)
  assert.equal(botSettingsSrc.includes("tab === 'runtime'"), true)
  assert.equal(botSettingsSrc.includes("tab === 'mcp'"), true)
  assert.equal(botSettingsSrc.includes('bot-settings-head'), false, 'BotSettingsModal removes redundant top gray identity card')
  assert.equal(botExecModalSrc.includes('bot-exec-advanced-toggle'), true, 'Developer folds tucked under single quiet Advanced toggle')
  assert.equal(linePickerSrc.includes(' · '), false, 'BotExecutorLinePicker uses separated tags instead of middle-dot concatenation')
  assert.equal(botInfoSrc.includes('cleanMemoryMarkdown'), true, 'BotInfoTab strips boilerplate memory template headings & placeholders')
  assert.equal(sourcesSrc.includes("sources.tab.monitorAndProcess"), true, 'Sources detail consolidates 5 tabs into 3 clean tabs')
})
