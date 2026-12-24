import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceManager } from '../src/manager.ts'
import { DeviceNode } from '../src/node.ts'
import { buildDeviceTools } from '../src/tools.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { SshRelayManager } from '../src/remote/ssh-relay-manager.ts'
import type { ResolvedLocations } from '../src/locations/resolve.ts'

function makeLocations(root: string): ResolvedLocations {
  const home = join(root, 'aa-home')
  const vault = join(root, 'vault')
  const workspace = join(root, 'workspace')
  const shellData = join(root, 'shell-data')
  mkdirSync(home, { recursive: true })
  mkdirSync(vault, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(shellData, { recursive: true })
  return {
    home: { path: home, source: 'default' },
    vault: { path: vault, source: 'default' },
    workspace: { path: workspace, source: 'default' },
    shellData: { path: shellData, source: 'default' },
  }
}

test('DeviceNode direct workspace & file methods mirror RPC behavior and enforce path-guard security', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-direct-')))
  const homeDir = join(tmp, 'user-home')
  const sshDir = join(homeDir, '.ssh')
  const stateDir = join(tmp, 'state')
  mkdirSync(sshDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const secretKey = join(sshDir, 'id_rsa')
  writeFileSync(secretKey, 'TOP-SECRET-KEY')

  const locations = makeLocations(tmp)
  const projDir = join(locations.workspace.path, 'demo')
  mkdirSync(projDir, { recursive: true })
  const readmePath = join(projDir, 'README.md')
  writeFileSync(readmePath, 'hello direct world\n', 'utf8')
  const escapeLink = join(projDir, 'escape-key')
  symlinkSync(secretKey, escapeLink)

  try {
    const node = new DeviceNode({
      hubUrl: 'ws://127.0.0.1:1/api/v1/link',
      stateDir,
      locations,
      homeDir,
      store: fileTokenStore(join(stateDir, 'token.json')),
      device: { name: 'test-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.2.0' } },
      agents: [],
      tools: buildDeviceTools({ locations, homeDir }),
    })

    const wsList = node.listWorkspaces()
    assert.equal(wsList.defaultCwd, locations.workspace.path)
    assert.equal(wsList.home, homeDir)

    const browsed = await node.browseWorkspace({ path: locations.workspace.path, showHidden: true })
    assert.equal(browsed.path, locations.workspace.path)
    assert.ok(browsed.entries.some((e) => e.name === 'demo' && e.path === projDir))

    const created = await node.createWorkspace({ name: 'sub-dir', parent: projDir })
    assert.equal(created.cwd, join(projDir, 'sub-dir'))

    const listed = await node.listFiles({ path: projDir })
    assert.ok(listed.entries.some((e) => e.name === 'README.md' && e.kind === 'file'))

    const st = await node.statFile({ path: readmePath })
    assert.equal(st.kind, 'file')
    assert.equal(st.size, Buffer.byteLength('hello direct world\n'))

    const read = await node.readFile({ path: readmePath })
    assert.equal(read.text, 'hello direct world\n')
    assert.equal(read.truncated, false)

    const chunk = await node.readFileChunk({ path: readmePath, offset: 6, length: 6 })
    assert.equal(Buffer.from(chunk.contentBase64, 'base64').toString('utf8'), 'direct')

    // Sensitive paths & symlink escapes MUST remain blocked identically to WS RPC
    await assert.rejects(() => node.statFile({ path: secretKey }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')
    await assert.rejects(() => node.readFile({ path: escapeLink }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')
    await assert.rejects(() => node.readFileChunk({ path: escapeLink, offset: 0, length: 16 }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')
    await assert.rejects(() => node.listFiles({ path: sshDir }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')
    await assert.rejects(() => node.readFile({ path: `${projDir}/../secret` }), (e: { code?: string }) => e.code === 'E_VALIDATION')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceManager.getDirectNode fails closed when stopped, mismatched deviceId, or mismatched Hub namespace', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mgr-direct-')))
  const userDataDir = join(tmp, 'userData')
  const homeDir = join(tmp, 'home')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })

  let savedCreds: { deviceId: string; deviceToken: string; hubUrl: string } | undefined
  const env: Record<string, string> = {
    AA_HOME: join(tmp, 'aa-home'),
    AA_VAULT: join(tmp, 'vault'),
    AA_WORKSPACE: join(tmp, 'ws'),
    AA_SHELL_DATA: join(tmp, 'shell'),
    AA_HUB_URL: 'wss://hub-a.example.com/api/v1/link',
  }

  const mgr = createDeviceManager({
    userDataDir,
    homeDir,
    appVersion: '0.2.0',
    platform: process.platform,
    env,
    agents: [],
    credentialStore: {
      load: () => savedCreds,
      save: (c) => { savedCreds = c },
      clear: () => { savedCreds = undefined },
    },
  })

  try {
    // Before start: must be undefined
    assert.equal(mgr.getDirectNode('dev_local_1'), undefined)

    await mgr.adoptDevice({
      hubUrl: 'wss://hub-a.example.com/api/v1/link',
      deviceId: 'dev_local_1',
      deviceToken: 'tok_dev_1',
    })
    // Adopted but not started yet: link state is 'stopped' -> fail closed
    assert.equal(mgr.getDirectNode('dev_local_1'), undefined)

    // Start node (WS will stay in connecting/backoff against unreachable host, but local node is active)
    await mgr.start()
    const direct = mgr.getDirectNode('dev_local_1')
    assert.ok(direct, 'active local node should be directly accessible for matching deviceId')
    assert.equal(mgr.getDirectNode('dev_other_pc'), undefined, 'different deviceId must never resolve')

    // Switching active Hub URL without re-adopting must fail closed
    env.AA_HUB_URL = 'wss://hub-b.example.com/api/v1/link'
    assert.equal(mgr.getDirectNode('dev_local_1'), undefined, 'cross-hub namespace mismatch must fail closed')
    env.AA_HUB_URL = 'wss://hub-a.example.com/api/v1/link'
    assert.ok(mgr.getDirectNode('dev_local_1'))

    // Stopping manager must fail closed immediately
    await mgr.stop()
    assert.equal(mgr.getDirectNode('dev_local_1'), undefined)
  } finally {
    await mgr.stop().catch(() => undefined)
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('SshRelayManager.getDirectNode and resolveTerminalTarget enforce active state and current Hub URL scoping', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aa-relay-direct-')))
  let currentHubUrl = 'wss://hub-a.example.com/api/v1/link'
  const tokenMap = new Map<string, { deviceId: string; deviceToken: string; hubUrl: string }>()

  const mgr = new SshRelayManager({
    stateDir: tmp,
    appVersion: '0.2.0',
    getHubUrl: () => currentHubUrl,
    getLocalDeviceId: () => 'dev_local_mac',
    requestPairingCode: async () => 'code-unused',
    createTokenStore: (relayId) => ({
      load: () => tokenMap.get(relayId),
      save: (c) => { tokenMap.set(relayId, c) },
      clear: () => { tokenMap.delete(relayId) },
    }),
  })

  try {
    const added = mgr.add({
      displayName: 'GPU Box',
      host: 'gpu.internal',
      user: 'alice',
      autoConnect: false,
      lastProbe: { at: Date.now(), platform: 'linux', home: '/home/alice', agents: [] },
    })
    tokenMap.set(added.id, {
      deviceId: 'dev_ssh_gpu',
      deviceToken: 'tok_ssh_1',
      hubUrl: 'wss://hub-a.example.com/api/v1/link',
    })

    // Inactive relay: getDirectNode must return undefined (fail closed to Hub -> E_DEVICE_OFFLINE)
    assert.equal(mgr.getDirectNode('dev_ssh_gpu'), undefined)

    // Inactive relay with autoConnect=false MUST fail closed for resolveTerminalTarget too (never bypass Hub/disabled state)
    assert.equal(mgr.resolveTerminalTarget('dev_ssh_gpu', '~/work'), undefined)

    // Auto-connect enabled relay WITHOUT stored credentials MUST still fail closed
    const autoNoCreds = mgr.add({
      displayName: 'CPU Box',
      host: 'cpu.internal',
      user: 'alice',
      autoConnect: true,
      lastProbe: { at: Date.now(), platform: 'linux', home: '/home/alice', agents: [] },
    })
    assert.equal(mgr.resolveTerminalTarget('dev_ssh_cpu', '~/work'), undefined)

    // Auto-connect enabled relay WITH matching credentials and matching current Hub URL resolves direct ssh -tt target
    tokenMap.set(autoNoCreds.id, {
      deviceId: 'dev_ssh_cpu',
      deviceToken: 'tok_ssh_2',
      hubUrl: 'wss://hub-a.example.com/api/v1/link',
    })
    const termSameHub = mgr.resolveTerminalTarget('dev_ssh_cpu', '~/work')
    assert.ok(termSameHub)
    assert.equal(termSameHub.host, 'cpu.internal')
    assert.equal(termSameHub.cwd, '/home/alice/work')

    // Switching to another Hub must prevent stale relay from matching terminal target
    currentHubUrl = 'wss://hub-b.example.com/api/v1/link'
    assert.equal(mgr.resolveTerminalTarget('dev_ssh_cpu', '~/work'), undefined)

    // Manual disconnect on same Hub must also stop resolveTerminalTarget from resolving an offline relay
    currentHubUrl = 'wss://hub-a.example.com/api/v1/link'
    await mgr.disconnect(autoNoCreds.id)
    assert.equal(mgr.resolveTerminalTarget('dev_ssh_cpu', '~/work'), undefined)
  } finally {
    await mgr.stopAll().catch(() => undefined)
    rmSync(tmp, { recursive: true, force: true })
  }
})
