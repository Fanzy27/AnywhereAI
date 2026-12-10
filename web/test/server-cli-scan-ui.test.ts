import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'server-cli-scan-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-css-and-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
          b.onResolve({ filter: /\.svg(\?raw)?$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg></svg>"', loader: 'js' }))
          b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}')
            return { contents: src, loader: 'tsx' }
          })
        },
      }],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('deviceSupportsCliScan detects cli-agent-host capability cleanly', async () => {
  const { deviceSupportsCliScan } = await loadTs<{
    deviceSupportsCliScan: (d: unknown) => boolean
  }>('../src/lib/api/deviceAgents.ts')
  assert.equal(deviceSupportsCliScan({ meta: { capabilities: ['chief', 'server-bot-host', 'cli-agent-host'] } }), true)
  assert.equal(deviceSupportsCliScan({ meta: { capabilities: ['chief', 'server-bot-host'] } }), false)
  assert.equal(deviceSupportsCliScan({ meta: {} }), false)
  assert.equal(deviceSupportsCliScan(undefined), false)
})

test('buildDeviceWorkAgentGroups flags server devices with supportsCliScan & isServerHost', async () => {
  const { buildDeviceWorkAgentGroups } = await loadTs<{
    buildDeviceWorkAgentGroups: (opts: unknown) => { computers: Array<Record<string, any>> }
  }>('../src/features/devices/DevicesAgentsModal.tsx')

  const res = buildDeviceWorkAgentGroups({
    devices: [
      { id: 'dev_srv', name: 'AnywhereAI Super Agent', platform: 'linux', state: 'online', tools: [], agents: [] },
      { id: 'dev_mac', name: 'My Mac', platform: 'macos', state: 'online', tools: [], agents: [] },
    ],
    agents: [
      { id: 'dev_srv:chief', deviceId: 'dev_srv', name: 'Anywhere', kind: 'super', state: 'idle' },
      { id: 'dev_srv:antigravity', deviceId: 'dev_srv', name: 'Antigravity', kind: 'cli', state: 'idle' },
    ],
    rawDevices: [
      {
        id: 'dev_srv',
        name: 'AnywhereAI Super Agent',
        platform: 'linux',
        createdAt: 1,
        revoked: false,
        online: true,
        role: 'device',
        agents: [],
        meta: { capabilities: ['chief', 'dsh-host', 'server-bot-host', 'cli-agent-host'] },
      },
      {
        id: 'dev_mac',
        name: 'My Mac',
        platform: 'macos',
        createdAt: 2,
        revoked: false,
        online: true,
        role: 'device',
        agents: [],
        meta: { capabilities: ['terminal'] },
      },
    ],
    localDeviceId: 'dev_mac',
  })

  const srvGroup = res.computers.find((g) => g.device.id === 'dev_srv')
  assert.ok(srvGroup)
  assert.equal(srvGroup.isLocal, false)
  assert.equal(srvGroup.isServerHost, true)
  assert.equal(srvGroup.supportsCliScan, true)
  assert.equal(srvGroup.agents.length, 1)
  assert.equal(srvGroup.agents[0]?.name, 'Antigravity')

  const macGroup = res.computers.find((g) => g.device.id === 'dev_mac')
  assert.ok(macGroup)
  assert.equal(macGroup.isLocal, true)
  assert.equal(macGroup.supportsCliScan, false)
})

test('classifyAgentManageRow enables disconnect on server cli-agent-host CLI agents while protecting super and built-in bots', async () => {
  const { classifyAgentManageRow } = await loadTs<{
    classifyAgentManageRow: (a: unknown, ctx: unknown) => Record<string, any>
  }>('../src/pages/settings/Agents.tsx')

  const srvCli = classifyAgentManageRow(
    { id: 'dev_srv:antigravity', kind: 'cli', name: 'Antigravity', deviceId: 'dev_srv', deviceName: 'AnywhereAI Super Agent' },
    { localDeviceId: 'dev_mac', rawDeviceMeta: { capabilities: ['chief', 'server-bot-host', 'cli-agent-host'] } },
  )
  assert.equal(srvCli.action, 'disconnect')
  assert.equal(srvCli.scope, 'device')
  assert.equal(srvCli.deviceId, 'dev_srv')
  assert.equal(srvCli.engine, 'antigravity')

  // Super Agent on the same server MUST NEVER get disconnect/delete action
  const srvSuper = classifyAgentManageRow(
    { id: 'dev_srv:chief', kind: 'super', name: 'Anywhere', deviceId: 'dev_srv' },
    { localDeviceId: 'dev_mac', rawDeviceMeta: { capabilities: ['chief', 'server-bot-host', 'cli-agent-host'] } },
  )
  assert.equal(srvSuper.action, undefined)
})

test('UI wiring checks: DevicesAgentsModal, BotCreate, and Settings > Agents wire remote device scan & enable', () => {
  const damSrc = readFileSync(resolve(here, '..', 'src/features/devices/DevicesAgentsModal.tsx'), 'utf8')
  const botCreateSrc = readFileSync(resolve(here, '..', 'src/features/chat/BotCreate.tsx'), 'utf8')
  const agentsSrc = readFileSync(resolve(here, '..', 'src/pages/settings/Agents.tsx'), 'utf8')

  assert.ok(damSrc.includes('scanRemoteDeviceAgents'))
  assert.ok(damSrc.includes('setRemoteDeviceEnabledAgents'))
  assert.ok(damSrc.includes('scan-device-agents-'))
  assert.ok(damSrc.includes('enable-remote-agent-'))

  assert.ok(botCreateSrc.includes('scanRemoteDeviceAgents'))
  assert.ok(botCreateSrc.includes('setRemoteDeviceEnabledAgents'))
  assert.ok(botCreateSrc.includes('chat-bot-scan-target'))

  assert.ok(agentsSrc.includes('scanRemoteDeviceAgents'))
  assert.ok(agentsSrc.includes('setRemoteDeviceEnabledAgents'))
  assert.ok(agentsSrc.includes('settings-agent-scan-target'))
})
