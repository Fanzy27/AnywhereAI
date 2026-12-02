import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeViteShimPlugin = (): Plugin => ({
  name: 'vite-shim',
  setup(b) {
    b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-svg',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-svg' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(webRoot, 'node_modules/zod') },
    banner: { js: cjsBanner },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    plugins: [makeViteShimPlugin()],
  })
  const code = out.outputFiles[0]!.text
  if (!('self' in globalThis)) {
    Object.defineProperty(globalThis, 'self', { value: globalThis, configurable: true, writable: true })
  }
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`) as Promise<T>
}

test('classifyAgentManageRow enables disconnect for remote SSH relay agents and distinguishes local vs remote CLI kinds', async () => {
  const mod = await loadTs<typeof import('../src/pages/settings/Agents.tsx')>('../src/pages/settings/Agents.tsx')
  const relays = [
    { id: 'ssh_dev1', deviceId: 'dev_remote_1', displayName: 'dev-box-alice' },
  ]

  // 1. Remote SSH relay agent hosted by this desktop -> disconnectable with scope='remote'
  const remoteRow = mod.classifyAgentManageRow(
    { id: 'dev_remote_1:antigravity', kind: 'cli', name: 'Antigravity', deviceId: 'dev_remote_1' },
    { localDeviceId: 'dev_local_mac', relays, rawDeviceMeta: { transport: 'ssh-relay' } },
  )
  assert.deepEqual(remoteRow, {
    kindKey: 'settings.agents.kind.remoteCli',
    action: 'disconnect',
    scope: 'remote',
    engine: 'antigravity',
    relayId: 'ssh_dev1',
    relayName: 'dev-box-alice',
  })

  // 2. Remote SSH relay agent hosted by ANOTHER desktop (not in local relays) -> labeled remoteCli, no local disconnect button
  const otherDesktopRelay = mod.classifyAgentManageRow(
    { id: 'dev_remote_other:claude', kind: 'cli', name: 'Claude Code', deviceId: 'dev_remote_other' },
    { localDeviceId: 'dev_local_mac', relays, rawDeviceMeta: { transport: 'ssh-relay' } },
  )
  assert.deepEqual(otherDesktopRelay, {
    kindKey: 'settings.agents.kind.remoteCli',
  })

  // 3. Local CLI agent -> disconnectable with scope='local'
  const localRow = mod.classifyAgentManageRow(
    { id: 'dev_local_mac:codex', kind: 'cli', name: 'Codex', deviceId: 'dev_local_mac' },
    { localDeviceId: 'dev_local_mac', relays },
  )
  assert.deepEqual(localRow, {
    kindKey: 'settings.agents.kind.cli',
    action: 'disconnect',
    scope: 'local',
    engine: 'codex',
  })

  // 4. Local DSH cannot be disconnected
  const dshRow = mod.classifyAgentManageRow(
    { id: 'dev_local_mac:dsh', kind: 'cli', name: 'DSH', deviceId: 'dev_local_mac' },
    { localDeviceId: 'dev_local_mac', relays },
  )
  assert.deepEqual(dshRow, { kindKey: 'settings.agents.kind.cli' })

  // 5. Server bot is deletable, built-in monitor bot is protected
  const userBot = mod.classifyAgentManageRow(
    { id: 'dev_hub:bot_writer', kind: 'server-bot', name: 'Writer', deviceId: 'dev_hub' },
    { localDeviceId: 'dev_local_mac', monitorAgentId: 'bot_monitor', relays },
  )
  assert.deepEqual(userBot, { kindKey: 'settings.agents.kind.serverBot', action: 'delete' })

  const monitorBot = mod.classifyAgentManageRow(
    { id: 'dev_hub:bot_monitor', kind: 'server-bot', name: 'Monitor', deviceId: 'dev_hub' },
    { localDeviceId: 'dev_local_mac', monitorAgentId: 'bot_monitor', relays },
  )
  assert.deepEqual(monitorBot, { kindKey: 'settings.agents.kind.serverBot' })
})

test('SshRelayForm helpers preserve existing agent selection on probe and keep distinct SSH users separate', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/SshRelayForm.tsx')>('../src/features/chat/SshRelayForm.tsx')

  // Distinct SSH users on same hostname must NOT collide
  const rootRelay = {
    host: 'remote-box',
    user: 'root',
    port: 36000,
    lastProbe: { at: 1, hostname: 'shared-vm', platform: 'linux' as const, home: '/root', agents: [] },
  }
  assert.equal(
    mod.sameRelayHost(rootRelay, { host: 'dev-box-alice', user: 'alice', port: 36000, hostname: 'shared-vm' }),
    false,
  )
  assert.equal(
    mod.sameRelayHost(rootRelay, { host: 'remote-box', user: 'root', port: 36000, hostname: 'shared-vm', home: '/root' }),
    true,
  )

  // Existing host probe preserves ONLY currently enabled agents (does not auto-check extra installed CLIs)
  assert.deepEqual(
    mod.resolveProbedAgentSelection(['claude', 'codex', 'antigravity', 'cursor', 'codebuddy'], { agents: ['claude', 'codex'] }),
    ['claude', 'codex'],
  )

  // Brand-new host probe pre-selects all installed agents
  assert.deepEqual(
    mod.resolveProbedAgentSelection(['claude', 'codex', 'cursor'], null),
    ['claude', 'codex', 'cursor'],
  )

  // Reconstruct cached probe from relay for immediate edit toggling
  const cached = mod.probeResultFromRelay({
    id: 'ssh_1',
    displayName: 'dev-box-alice',
    host: 'dev-box-alice',
    user: 'alice',
    port: 36000,
    agents: ['claude', 'codex'],
    autoConnect: true,
    state: 'online',
    lastProbe: {
      at: 12345,
      hostname: 'shared-vm',
      platform: 'linux',
      home: '/home/alice',
      agents: [
        { id: 'claude', name: 'Claude Code', command: 'claude', transport: 'cli', installed: true },
        { id: 'cursor', name: 'Cursor Agent', command: 'cursor-agent', transport: 'acp', installed: true },
      ],
    },
  })
  assert.ok(cached)
  assert.equal(cached!.ok, true)
  assert.equal(cached!.home, '/home/alice')
  assert.equal(cached!.agents.length, 2)
})
