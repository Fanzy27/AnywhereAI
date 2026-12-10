/**
 * Regression tests for default workspace auto-creation, self-healing, structured E_VALIDATION details,
 * directory browser home fallback, and SSH remote-fs non-POSIX shell & transport error classification.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, OpenOptions, RemoteExecResult } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { createDeviceManager } from '../src/manager.ts'
import { createRemoteFsBridge } from '../src/remote/ssh-remote-fs.ts'
import type { SshTransport } from '../src/remote/ssh-transport.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

function makeDummyAdapter(opens: OpenOptions[]): AgentAdapter {
  return {
    kind: 'test',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
    }),
    dispose: async () => {},
    async open(o) {
      opens.push(o)
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId,
        engineRef: () => o.engineRef ?? 'native-1',
        whenEngineRef: async () => o.engineRef ?? 'native-1',
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => {},
        cancel: async () => {},
        answer: async () => false,
        close: async () => {},
      }
    },
  }
}

test('DeviceNode auto-creates missing default workspace on boot and self-heals if deleted while running', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-ws-selfheal-')))
  const homeDir = join(root, 'home')
  const wsDir = join(homeDir, 'AnywhereAI Workspace')
  mkdirSync(homeDir, { recursive: true })
  // Deliberately do NOT pre-create `wsDir` (mirrors Desktop Remote mode / Local standby mode).
  assert.equal(existsSync(wsDir), false)

  const hub = await FakeHub.start()
  const opens: OpenOptions[] = []
  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault') },
  })
  assert.equal(locations.workspace.path, wsDir)

  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'remote-desktop', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.2' } },
    agents: [{ id: 'claude', adapter: makeDummyAdapter(opens) }],
  })

  try {
    assert.equal(existsSync(wsDir), true, 'constructor must create missing default workspace')
    hub.pairCodes.add('ws-boot-code')
    await node.link.pair('ws-boot-code')
    await node.start()
    await waitFor(() => hub.hellos.length > 0)

    // 1. Lease + session open succeed out of the box with default workspace.
    const lease1 = await hub.call('node.lease.acquire', { cwd: wsDir, sessionId: 'ses_default_1' })
    assert.equal(lease1.lease.cwd, wsDir)
    const opened1 = await hub.call('node.session.open', {
      sessionId: 'ses_default_1',
      agentId: 'claude',
      mode: 'new',
      writes: true,
      permissionMode: 'full',
      cwd: wsDir,
    })
    assert.equal(opened1.session.cwd, wsDir)

    // 2. Delete default workspace mid-run: lease acquire, session open, and browse must all self-heal.
    rmSync(wsDir, { recursive: true, force: true })
    assert.equal(existsSync(wsDir), false)

    const lease2 = await hub.call('node.lease.acquire', { cwd: wsDir, sessionId: 'ses_default_2' })
    assert.equal(lease2.lease.cwd, wsDir)
    assert.equal(existsSync(wsDir), true, 'node.lease.acquire must self-heal deleted default workspace')

    rmSync(wsDir, { recursive: true, force: true })
    const opened2 = await hub.call('node.session.open', {
      sessionId: 'ses_default_2',
      agentId: 'claude',
      mode: 'new',
      writes: true,
      permissionMode: 'full',
      cwd: wsDir,
    })
    assert.equal(opened2.session.cwd, wsDir)
    assert.equal(existsSync(wsDir), true, 'node.session.open must self-heal deleted default workspace')

    rmSync(wsDir, { recursive: true, force: true })
    const listed = await hub.call('node.workspace.browse', {})
    assert.equal(listed.path, wsDir)
    assert.equal(existsSync(wsDir), true, 'node.workspace.browse without path must self-heal default workspace')

    // 3. Explicit nonexistent non-default directory MUST still fail with structured details (path + reason).
    const goneDir = join(root, 'deleted-project')
    await assert.rejects(
      hub.call('node.lease.acquire', { cwd: goneDir, sessionId: 'ses_missing_dir' }),
      (e: { code?: string; details?: { reason?: string; path?: string } }) =>
        e.code === 'E_VALIDATION'
        && e.details?.reason === 'working_dir_not_found'
        && e.details?.path === goneDir,
      'missing non-default cwd must return structured working_dir_not_found + path',
    )

    // 4. If a regular file occupies the default workspace path, open fails with working_dir_not_directory
    //    while default browse gracefully falls back to deviceHome instead of deadlocking the picker.
    rmSync(wsDir, { recursive: true, force: true })
    writeFileSync(wsDir, 'blocking-file')
    await assert.rejects(
      hub.call('node.session.open', {
        sessionId: 'ses_blocked_ws',
        agentId: 'claude',
        mode: 'new',
        writes: true,
        permissionMode: 'full',
        cwd: wsDir,
      }),
      (e: { code?: string; details?: { reason?: string; path?: string } }) =>
        e.code === 'E_VALIDATION'
        && e.details?.reason === 'working_dir_not_directory'
        && e.details?.path === wsDir,
      'regular file at cwd must return structured working_dir_not_directory + path',
    )
    const fallbackBrowse = await hub.call('node.workspace.browse', {})
    assert.equal(fallbackBrowse.path, homeDir, 'default browse falls back to homeDir if default workspace is blocked')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('createDeviceManager creates default workspace directory on adopt/start for remote-server desktop users', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mgr-ws-')))
  const homeDir = join(root, 'home')
  const userDataDir = join(root, 'userData')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
  const expectedWs = join(homeDir, 'AnywhereAI Workspace')
  assert.equal(existsSync(expectedWs), false)

  const hub = await FakeHub.start()
  const mgr = createDeviceManager({
    userDataDir,
    homeDir,
    appVersion: '0.1.2',
    platform: process.platform,
    agents: [{ id: 'claude', adapter: makeDummyAdapter([]) }],
  })
  try {
    await mgr.adoptDevice({ hubUrl: hub.url, deviceId: 'dev_remote_1', deviceToken: 'tok_dummy_12345678' })
    assert.equal(existsSync(expectedWs), true, 'createDeviceManager build must ensure default workspace exists')
  } finally {
    await mgr.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('SSH RemoteFsBridge wraps validateCwd & browse in /bin/sh -c and separates missing dir vs timeout vs SSH disconnect', async () => {
  const seenScripts: string[] = []
  let nextResult: RemoteExecResult = { code: 0, stdout: 'REAL\t/home/alice/proj\n', stderr: '' }
  const fakeTransport = {
    async execShell(script: string): Promise<RemoteExecResult> {
      seenScripts.push(script)
      return nextResult
    },
  } as unknown as SshTransport

  const fsBridge = createRemoteFsBridge(fakeTransport, '/home/alice')

  // 1. Happy path uses `/bin/sh -c` so remote fish/csh login shells never choke on POSIX syntax.
  const okPath = await fsBridge.validateCwd('/home/alice/proj')
  assert.equal(okPath, '/home/alice/proj')
  assert.ok(seenScripts[0]?.startsWith('/bin/sh -c '), `validateCwd must wrap script in /bin/sh -c, got: ${seenScripts[0]}`)

  // 2. Missing directory sentinel (exit 2) -> E_VALIDATION + working_dir_not_found + path
  nextResult = { code: 2, stdout: '__AA_NODIR__\n', stderr: '' }
  await assert.rejects(
    fsBridge.validateCwd('/home/alice/missing'),
    (e: { code?: string; details?: { reason?: string; path?: string } }) =>
      e.code === 'E_VALIDATION'
      && e.details?.reason === 'working_dir_not_found'
      && e.details?.path === '/home/alice/missing',
  )

  // 3. Process timeout (code: null) -> E_TIMEOUT (NOT E_VALIDATION!)
  nextResult = { code: null, stdout: '', stderr: '' }
  await assert.rejects(
    fsBridge.validateCwd('/home/alice/slow'),
    (e: { code?: string }) => e.code === 'E_TIMEOUT',
  )

  // 4. SSH transport disconnect (code: 255) -> E_DEVICE_OFFLINE (NOT E_VALIDATION!)
  nextResult = { code: 255, stdout: '', stderr: 'ssh: connect to host example.com port 22: Connection refused' }
  await assert.rejects(
    fsBridge.validateCwd('/home/alice/unreachable'),
    (e: { code?: string; message?: string }) =>
      e.code === 'E_DEVICE_OFFLINE' && (e.message ?? '').includes('Connection refused'),
  )

  // 5. browse() also wraps in `/bin/sh -c` and classifies timeout/255/missing accurately.
  nextResult = { code: 0, stdout: 'REAL\t/home/alice\nDIR\trepo\n', stderr: '' }
  const listing = await fsBridge.browse('/home/alice', false)
  assert.equal(listing.path, '/home/alice')
  assert.ok(seenScripts.at(-1)?.startsWith('/bin/sh -c '), 'browse must wrap script in /bin/sh -c')

  nextResult = { code: 255, stdout: '', stderr: 'Broken pipe' }
  await assert.rejects(
    fsBridge.browse('/home/alice/other', false),
    (e: { code?: string }) => e.code === 'E_DEVICE_OFFLINE',
  )

  nextResult = { code: null, stdout: '', stderr: '' }
  await assert.rejects(
    fsBridge.browse('/home/alice/timeout', false),
    (e: { code?: string }) => e.code === 'E_TIMEOUT',
  )
})
