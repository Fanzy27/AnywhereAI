import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SshTransport,
  SshRelayManager,
  buildSshBaseArgs,
  validateSshTarget,
  createRemoteFsBridge,
  buildRemoteDeviceTools,
  createRemoteDiscoveryBridge,
  createRemoteAttachmentStager,
} from '../src/remote/index.ts'
import { DeviceNode } from '../src/node.ts'
import { DiscoveryBaselineStore } from '../src/discovery/baseline.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { createRegisteredAdapter } from '../src/adapters/registry.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

function createFakeSshEnv() {
  const base = mkdtempSync(join(tmpdir(), 'aa-ssh-relay-'))
  const remoteHome = join(base, 'remote-home')
  const remoteBin = join(remoteHome, '.local', 'bin')
  const remoteWork = join(remoteHome, 'repo')
  const argLog = join(base, 'ssh-args.jsonl')
  mkdirSync(remoteBin, { recursive: true })
  mkdirSync(remoteWork, { recursive: true })
  mkdirSync(join(remoteHome, '.ssh'), { recursive: true })
  writeFileSync(join(remoteHome, '.ssh', 'id_ed25519'), 'SECRET-KEY-DO-NOT-READ', 'utf8')
  writeFileSync(join(remoteWork, 'hello.txt'), 'hello from my-server\n', 'utf8')

  // Fake remote Claude CLI (`stream-json`)
  const fakeClaude = join(remoteBin, 'claude')
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('claude 2.1.99-remote'); process.exit(0) }
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'remote-claude-1', model: 'claude-sonnet-4' })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.type === 'user') {
    send({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-1', input: { command: 'ls' } } })
  } else if (msg.type === 'control_response') {
    const allowed = msg.response?.response?.behavior === 'allow'
    send({ type: 'assistant', message: { content: [{ type: 'text', text: allowed ? 'remote-claude-approved' : 'remote-claude-denied' }] } })
    send({ type: 'result', subtype: 'success', is_error: false })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeClaude, 0o755)

  // Fake remote Codex CLI (`app-server --listen stdio://`)
  const fakeCodex = join(remoteBin, 'codex')
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0-remote'); process.exit(0) }
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'codex-remote' } } })
  else if (m.method === 'model/list') send({ jsonrpc: '2.0', id: m.id, result: { data: [{ id: 'gpt-5.2', displayName: 'GPT-5.2', isDefault: true }] } })
  else if (m.method === 'thread/start') send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'remote-codex-thr-1' }, model: 'gpt-5.2' } })
  else if (m.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'turn-1' } } })
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: m.params.threadId, turn: { id: 'turn-1' } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: m.params.threadId, itemId: 'im-1', delta: 'hello from remote codex' } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: 'turn-1', status: 'completed' } } })
  } else send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(fakeCodex, 0o755)

  // Fake remote OpenCode ACP CLI (`opencode acp`)
  const fakeOpenCode = join(remoteBin, 'opencode')
  writeFileSync(
    fakeOpenCode,
    `#!/usr/bin/env node
import readline from 'node:readline'
if (process.argv.includes('--version')) { console.log('opencode 1.4.0-remote'); process.exit(0) }
if (process.argv.includes('models')) { process.stdout.write('anthropic/claude-sonnet-4\\nopenai/gpt-5.2\\n'); process.exit(0) }
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'remote-oc-1' } })
  else if (m.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from remote opencode' } } } })
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  } else send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
    'utf8',
  )
  chmodSync(fakeOpenCode, 0o755)

  // Seed remote Claude transcript for remote discovery/import test
  const remoteClaudeProj = join(remoteHome, '.claude', 'projects', '-remote-repo')
  mkdirSync(remoteClaudeProj, { recursive: true })
  writeFileSync(
    join(remoteClaudeProj, 'remote-ses-42.jsonl'),
    [
      JSON.stringify({ type: 'user', sessionId: 'remote-ses-42', cwd: remoteWork, timestamp: '2026-11-28T09:00:00Z', message: { role: 'user', content: 'Deploy service on staging' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'remote-ses-42', cwd: remoteWork, timestamp: '2026-11-28T09:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Deployed cleanly.' }] } }),
    ].join('\n') + '\n',
    'utf8',
  )

  // Fake SSH shim: asserts zero port forwarding flags, logs args, executes the final remote command with HOME=remoteHome
  const fakeSsh = join(base, 'fake-ssh.mjs')
  writeFileSync(
    fakeSsh,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argLog)}, JSON.stringify(args) + '\\n')
for (const a of args) {
  if (/^-[LRDW]/.test(a) || /LocalForward|RemoteForward|DynamicForward/i.test(a)) {
    process.stderr.write('FORBIDDEN PORT FORWARDING FLAG: ' + a + '\\n')
    process.exit(99)
  }
}
const cmd = args[args.length - 1]
const child = spawn('/bin/sh', ['-c', cmd], {
  stdio: 'inherit',
  env: { ...process.env, HOME: ${JSON.stringify(remoteHome)}, PATH: ${JSON.stringify(remoteBin)} + ':' + (process.env.PATH || '') }
})
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)))
`,
    'utf8',
  )
  chmodSync(fakeSsh, 0o755)

  return { base, remoteHome, remoteWork, fakeSsh, argLog }
}

test('validateSshTarget and buildSshBaseArgs enforce strict non-forwarding compliance', () => {
  const args = buildSshBaseArgs({ id: 'r1', displayName: 'MyServer', host: 'my-server', user: 'alice', port: 2222 })
  assert.ok(args.includes('-T'))
  assert.ok(args.includes('BatchMode=yes'))
  assert.ok(args.includes('ClearAllForwardings=yes'))
  assert.ok(!args.some((a) => /^-[LRDW]/.test(a)))

  assert.throws(() => validateSshTarget({ id: 'bad1', displayName: 'x', host: '-oProxyCommand=evil' }))
  assert.throws(() => validateSshTarget({ id: 'bad2', displayName: 'x', host: 'my-server', user: '-root' }))
  assert.throws(() => validateSshTarget({ id: 'bad3', displayName: 'x', host: 'my-server', port: 99999 }))
})

test('buildSshBaseArgs produces whitespace-free, sun_path-safe ControlPath even when stateDir contains spaces (macOS Application Support)', () => {
  const spacedDir = '/Users/example/Library/Application Support/AnywhereAI/ssh-relays/ssh-ctl'
  const args = buildSshBaseArgs({
    id: 'r-mac',
    displayName: 'MyServer',
    host: 'my-server',
    user: 'root',
    port: 36000,
    identityFile: '~/.ssh/id_ed25519',
    controlDir: spacedDir,
  })
  const cpArg = args.find((a) => a.startsWith('ControlPath='))
  assert.ok(cpArg, 'expected ControlPath option on POSIX')
  const cpVal = cpArg!.slice('ControlPath='.length)
  assert.ok(!/\s/.test(cpVal), `ControlPath must not contain whitespace: ${cpVal}`)
  assert.ok(Buffer.byteLength(cpVal, 'utf8') <= 80, `ControlPath must stay <= 80 bytes for macOS sun_path: ${cpVal}`)
})

test('SshTransport probes remote host and executes Claude, Codex, ACP turns + remote fs/discovery over fake SSH stdio', async () => {
  const env = createFakeSshEnv()
  try {
    const transport = new SshTransport({
      id: 'relay-1',
      displayName: 'MyServer Test',
      host: 'my-server',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })

    // 1. Probe remote host
    const probe = await transport.probeHost()
    assert.equal(probe.ok, true)
    assert.equal(probe.home, env.remoteHome)
    const installedIds = probe.agents.filter((a) => a.installed).map((a) => a.id)
    assert.ok(installedIds.includes('claude'))
    assert.ok(installedIds.includes('codex'))
    assert.ok(installedIds.includes('opencode'))

    // 2. Remote Claude turn with approval over SSH stdio
    const claude = createRegisteredAdapter('claude', { remote: transport })
    const cSes = await claude.open({ sessionId: 'ses_rc', cwd: env.remoteWork, mode: 'write' })
    const cTexts: string[] = []
    let approved = false
    const cDone = new Promise<void>((resolve) => {
      cSes.onEvent((e) => {
        if (e.kind === 'app_request' && !approved) {
          approved = true
          void cSes.answer(e.requestId, { decision: 'allow_once' })
        }
        if (e.kind === 'text_delta') cTexts.push(e.text)
        if (e.kind === 'turn_ended') resolve()
      })
    })
    await cSes.prompt('in-1', 'run ls')
    await cDone
    assert.equal(cTexts.join(''), 'remote-claude-approved')
    await claude.dispose()

    // 3. Remote Codex turn over SSH stdio
    const codex = createRegisteredAdapter('codex', { remote: transport })
    const xSes = await codex.open({ sessionId: 'ses_rx', cwd: env.remoteWork, mode: 'write' })
    const xTexts: string[] = []
    const xDone = new Promise<void>((resolve) => {
      xSes.onEvent((e) => {
        if (e.kind === 'text_delta') xTexts.push(e.text)
        if (e.kind === 'turn_ended') resolve()
      })
    })
    await xSes.prompt('in-1', 'say hi')
    await xDone
    assert.equal(xTexts.join(''), 'hello from remote codex')
    await codex.dispose()

    // 4. Remote ACP (OpenCode) turn + model catalog over SSH stdio
    const oc = createRegisteredAdapter('opencode', { remote: transport, defaultCwd: env.remoteWork })
    const cat = await oc.catalog!()
    assert.deepEqual(cat.models.map((m) => m.id), ['anthropic/claude-sonnet-4', 'openai/gpt-5.2'])
    const ocSes = await oc.open({ sessionId: 'ses_roc', cwd: env.remoteWork, mode: 'write' })
    const ocTexts: string[] = []
    const ocDone = new Promise<void>((resolve) => {
      ocSes.onEvent((e) => {
        if (e.kind === 'text_delta') ocTexts.push(e.text)
        if (e.kind === 'turn_ended') resolve()
      })
    })
    await ocSes.prompt('in-1', 'hi')
    await ocDone
    assert.equal(ocTexts.join(''), 'hello from remote opencode')
    await oc.dispose()

    // 5. Remote filesystem browse / create / tools + security checks
    const fsBridge = createRemoteFsBridge(transport, env.remoteHome)
    const browsed = await fsBridge.browse(env.remoteHome, false)
    assert.ok(browsed.entries.some((e) => e.name === 'repo'))
    assert.ok(!browsed.entries.some((e) => e.name === '.ssh'))
    const browsedAll = await fsBridge.browse(env.remoteHome, true)
    assert.ok(browsedAll.entries.some((e) => e.name === '.ssh'))
    assert.equal(browsedAll.crumbs[0]!.path, '/')
    const created = await fsBridge.create('sub-proj', env.remoteWork)
    assert.ok(created.cwd.endsWith('/sub-proj'))
    const rootBrowsed = await fsBridge.browse('/', true)
    assert.equal(rootBrowsed.path, '/')
    assert.equal(rootBrowsed.parent, undefined)
    assert.ok(rootBrowsed.entries.length > 0)
    assert.equal(await fsBridge.validateCwd('/'), '/')
    assert.equal((await fsBridge.browse('~', false)).path, browsed.path)

    const tools = new Map(buildRemoteDeviceTools(transport, env.remoteHome).map((t) => [t.decl.name, t]))
    const readRes = (await tools.get('fs.read')!.run({ path: join(env.remoteWork, 'hello.txt') })) as { text: string }
    assert.equal(readRes.text, 'hello from my-server\n')
    await tools.get('fs.write')!.run({ path: join(env.remoteWork, 'written.txt'), content: 'atomic ok' })
    assert.equal(readFileSync(join(env.remoteWork, 'written.txt'), 'utf8'), 'atomic ok')
    await assert.rejects(() => tools.get('fs.read')!.run({ path: join(env.remoteHome, '.ssh', 'id_ed25519') }))

    // 6. Remote external session discovery & full-history import (real titles, NOT UUIDs, plus CodeBuddy + Codex .zst + Antigravity)
    const cbProj = join(env.remoteHome, '.codebuddy', 'projects', '-remote-repo')
    mkdirSync(cbProj, { recursive: true })
    writeFileSync(
      join(cbProj, 'cb-remote-7.jsonl'),
      [
        JSON.stringify({ type: 'user', sessionId: 'cb-remote-7', cwd: env.remoteWork, timestamp: '2026-11-29T10:00:00Z', message: { role: 'user', content: 'Review remote CodeBuddy PR' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'cb-remote-7', cwd: env.remoteWork, timestamp: '2026-11-29T10:00:03Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Looks great!' }] } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const discovery = createRemoteDiscoveryBridge(transport, env.remoteHome, ['claude', 'codex', 'codebuddy'])
    const found = await discovery.discover({ limit: 20 })
    assert.equal(found.length, 2)
    const claudeRow = found.find((s) => s.agentId === 'claude' && s.engineRef === 'remote-ses-42')
    assert.ok(claudeRow)
    assert.equal(claudeRow!.title, 'Deploy service on staging', 'remote discovery must extract real human-readable titles, not raw UUIDs')
    const cbRow = found.find((s) => s.agentId === 'codebuddy' && s.engineRef === 'cb-remote-7')
    assert.ok(cbRow)
    assert.equal(cbRow!.title, 'Review remote CodeBuddy PR')

    const imported = await discovery.importHistory({
      agentId: 'claude',
      engineRef: 'remote-ses-42',
      sessionId: 'ses_remote_imp',
      maxEvents: 100,
      maxBytes: 500_000,
    })
    assert.ok(imported.events.some((e) => e.kind === 'user_message' && e.input === 'Deploy service on staging'))
    assert.ok(imported.events.some((e) => e.kind === 'text_delta' && e.text === 'Deployed cleanly.'))

    const importedCb = await discovery.importHistory({
      agentId: 'codebuddy',
      engineRef: 'cb-remote-7',
      sessionId: 'ses_remote_cb',
      maxEvents: 100,
      maxBytes: 500_000,
    })
    assert.ok(importedCb.events.some((e) => e.kind === 'user_message' && e.input === 'Review remote CodeBuddy PR'))
    assert.ok(importedCb.events.some((e) => e.kind === 'text_delta' && e.text === 'Looks great!'))

    // 7. Verify EVERY single ssh invocation passed ClearAllForwardings=yes and ZERO -L/-R/-D
    const logged = readFileSync(env.argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    assert.ok(logged.length >= 10)
    for (const call of logged) {
      assert.ok(call.includes('ClearAllForwardings=yes'))
      assert.ok(call.includes('BatchMode=yes'))
      assert.ok(!call.some((a) => /^-[LRDW]/.test(a)))
    }
  } finally {
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager pairs, connects, declares ssh-relay metadata on Hub, and cleanly disconnects/removes', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-SSH-1234')
  try {
    const stateDir = join(env.base, 'relay-state')
    const mgr = new SshRelayManager({
      stateDir,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => 'PAIR-SSH-1234',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })

    const added = mgr.add({ displayName: 'MyServer Container', host: 'my-server', agents: ['claude', 'opencode'], autoConnect: true })
    assert.equal(added.state, 'disconnected')

    const connected = await mgr.connect(added.id)
    assert.equal(connected.state, 'online')
    assert.ok(connected.deviceId)

    // Wait for hello to arrive at FakeHub
    const deadline = Date.now() + 5_000
    while (hub.hellos.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(hub.hellos.length >= 1)
    const hello = hub.hellos[0]!['node'] as {
      device: { name: string }
      meta?: Record<string, unknown>
      agents: Array<{ id: string }>
    }
    assert.equal(hello.device.name, 'MyServer Container')
    assert.equal(hello.meta?.['transport'], 'ssh-relay')
    assert.equal(hello.meta?.['relayedBy'], 'dev_local_mac')
    assert.equal(hello.meta?.['sshHost'], 'my-server')
    assert.ok(hello.agents.some((a) => a.id === 'claude'))
    assert.ok(hello.agents.some((a) => a.id === 'opencode'))

    await mgr.disconnect(added.id)
    assert.equal(mgr.list()[0]!.state, 'disconnected')

    const removed = await mgr.remove(added.id)
    assert.equal(removed.removed, true)
    assert.equal(mgr.list().length, 0)
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('Remote SSH attachment staging caches locally in stateDir, stages onto remoteHost, and cleans up on archive', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  const blobBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const blobSrv = createServer((req, res) => {
    if (req.url === '/api/v1/attachments/att_ssh_1') {
      res.setHeader('content-type', 'image/png')
      res.setHeader('content-length', String(blobBytes.length))
      res.end(blobBytes)
      return
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((r) => blobSrv.listen(0, '127.0.0.1', () => r()))
  const blobPort = (blobSrv.address() as { port: number }).port

  try {
    const transport = new SshTransport({
      id: 'relay-att',
      displayName: 'MyServer Att',
      host: 'my-server',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })
    const stateDir = join(env.base, 'node-state')
    mkdirSync(stateDir, { recursive: true })
    const locations = resolveLocations({
      homeDir: env.remoteHome,
      userDataDir: join(env.base, 'ud'),
      args: {
        home: env.remoteHome,
        vault: join(env.remoteHome, 'AnywhereAI'),
        workspace: env.remoteWork,
      },
    })
    const codexAdapter = createRegisteredAdapter('codex', { remote: transport })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir,
      locations,
      homeDir: env.remoteHome,
      store: fileTokenStore(join(stateDir, 'token.json')),
      device: { name: 'Remote Host', platform: 'linux', os: { name: 'Ubuntu' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
      agents: [{ id: 'codex', adapter: codexAdapter }],
      remoteFs: createRemoteFsBridge(transport, env.remoteHome),
      remoteAttachments: createRemoteAttachmentStager(transport, env.remoteHome),
      backoff: { baseMs: 20, capMs: 100 },
    })
    ;(node.attachments as unknown as { hubBaseUrl: string }).hubBaseUrl = `http://127.0.0.1:${String(blobPort)}`

    assert.equal(node.attachments.rootDir, join(stateDir, 'attachments'), 'remote AttachmentCache must store local cache under stateDir, not remoteHome')
    hub.pairCodes.add('PAIR-ATT-SSH')
    await node.link.pair('PAIR-ATT-SSH')
    await node.start()
    await waitFor(() => hub.hellos.length >= 1, 5_000, 'hello')

    await hub.call('node.session.open', { sessionId: 'SSH-ATT-1', agentId: 'codex', mode: 'new', cwd: env.remoteWork, writes: false })
    const prepared = await node.attachments.prepare('SSH-ATT-1', [
      { id: 'att_ssh_1', name: 'snap.png', kind: 'image', mediaType: 'image/png', size: blobBytes.length, ref: '/api/v1/attachments/att_ssh_1' },
    ])
    assert.equal(prepared.length, 1)
    const stagedPath = prepared[0]!.localPath
    assert.ok(stagedPath.startsWith(join(env.remoteHome, '.anywhereai', 'attachments', 'SSH-ATT-1')), `unexpected staged path: ${stagedPath}`)
    assert.equal(existsSync(stagedPath), true)
    assert.deepEqual(readFileSync(stagedPath), blobBytes)

    await hub.call('node.session.send', {
      sessionId: 'SSH-ATT-1',
      inputId: '00000000-0000-4000-8000-000000000099',
      text: 'inspect image',
      when: 'now',
      attachments: [{ id: 'att_ssh_1', name: 'snap.png', kind: 'image', mediaType: 'image/png', size: blobBytes.length, ref: '/api/v1/attachments/att_ssh_1' }],
    })
    await waitFor(() => hub.eventsOf('SSH-ATT-1').some((e) => e.draft.kind === 'turn_ended'), 5_000, 'codex remote turn ended')

    await hub.call('node.session.archive', { sessionId: 'SSH-ATT-1' })
    assert.equal(existsSync(stagedPath), false, 'archive must clean up staged remote attachments')
    await node.stop()
  } finally {
    await hub.close()
    await new Promise<void>((r) => blobSrv.close(() => r()))
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager deduplicates repeated adds of the same SSH host, merges agents on the same deviceId, consolidates pre-existing duplicates, and revokes removed/duplicate devices', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-DEDUP-1')
  hub.pairCodes.add('PAIR-DEDUP-2')
  let pairCount = 0
  const revoked: string[] = []
  try {
    const stateDir = join(env.base, 'relay-dedup-state')
    const mgr = new SshRelayManager({
      stateDir,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => {
        pairCount++
        return pairCount === 1 ? 'PAIR-DEDUP-1' : 'PAIR-DEDUP-2'
      },
      revokeDevice: async (devId) => { revoked.push(devId) },
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })

    // 1. Add remote-box with claude + codex, connect once
    const first = mgr.add({ displayName: 'remote-box', host: 'remote-box', agents: ['claude', 'codex'], autoConnect: true })
    const c1 = await mgr.connect(first.id)
    assert.equal(c1.state, 'online')
    assert.equal(pairCount, 1)
    assert.ok(c1.deviceId)

    // 2. Adding the same host again (even with user/port filled from ~/.ssh/config and only 'opencode' checked)
    //    must reuse the SAME profile id & deviceId and UNION the agents instead of creating a second device!
    const second = mgr.add({ displayName: 'remote-box', host: 'remote-box', user: 'root', port: 22, agents: ['opencode'], autoConnect: true })
    assert.equal(second.id, first.id, 'same SSH host must update existing relay profile instead of minting duplicate')
    assert.deepEqual(second.agents.sort(), ['claude', 'codex', 'opencode'])
    assert.equal(mgr.list().length, 1)

    const c2 = await mgr.connect(second.id)
    assert.equal(c2.deviceId, c1.deviceId, 'reconnecting merged relay must reuse the exact same Hub deviceId')
    assert.equal(pairCount, 1, 'must NOT pair a second device')

    // Verify latest hello carries all 3 merged agents on the same device
    const deadline = Date.now() + 5_000
    while (hub.hellos.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const latestAgents = ((hub.hellos[hub.hellos.length - 1]!['node'] as { agents: Array<{ id: string }> }).agents).map((a) => a.id)
    assert.ok(latestAgents.includes('claude'))
    assert.ok(latestAgents.includes('codex'))
    assert.ok(latestAgents.includes('opencode'))

    await mgr.stopAll()

    // 3. Simulate pre-existing duplicate profiles on disk (two `remote-box` entries from before this fix)
    writeFileSync(
      join(stateDir, 'ssh-relays.json'),
      JSON.stringify({
        version: 1,
        relays: [
          { id: first.id, displayName: 'remote-box', host: 'remote-box', agents: ['claude', 'codex'], autoConnect: true, deviceId: c1.deviceId },
          { id: 'ssh_dup999', displayName: 'remote-box', host: 'remote-box', user: 'root', agents: ['opencode'], autoConnect: true, deviceId: 'dev_dup_orphan' },
        ],
      }, null, 2),
      'utf8',
    )

    const mgr2 = new SshRelayManager({
      stateDir,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => 'PAIR-DEDUP-2',
      revokeDevice: async (devId) => { revoked.push(devId) },
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })

    await mgr2.consolidateDuplicates()
    const afterConsolidate = mgr2.list()
    assert.equal(afterConsolidate.length, 1, 'consolidateDuplicates must merge pre-existing duplicate host profiles into 1')
    assert.equal(afterConsolidate[0]!.id, first.id)
    assert.deepEqual(afterConsolidate[0]!.agents.sort(), ['claude', 'codex', 'opencode'])
    assert.deepEqual(revoked, ['dev_dup_orphan'], 'duplicate orphaned Hub deviceId must be revoked automatically')

    // 4. Removing the canonical relay also revokes its Hub deviceId cleanly
    await mgr2.remove(first.id)
    assert.equal(mgr2.list().length, 0)
    assert.deepEqual(revoked, ['dev_dup_orphan', c1.deviceId])
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('createRemoteFsBridge statFile and readFileChunk stream binary PDFs over SSH and block ~/.ssh', async () => {
  const env = createFakeSshEnv()
  try {
    const transport = new SshTransport({
      id: 'ssh-bin-test',
      displayName: 'lab-ssh',
      host: 'lab-ssh',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })
    const fsBridge = createRemoteFsBridge(transport, env.remoteHome)

    // Create a multi-chunk binary PDF on the fake remote host
    const pdfPath = join(env.remoteWork, 'main.pdf')
    const raw = Buffer.alloc(1200)
    Buffer.from('%PDF-1.7\n').copy(raw, 0)
    for (let i = 9; i < raw.length; i++) raw[i] = (i * 97 + 13) & 0xff
    writeFileSync(pdfPath, raw)

    const st = await fsBridge.statFile!('~/repo/main.pdf')
    assert.equal(st.kind, 'file')
    assert.equal(st.path, pdfPath)
    assert.equal(st.size, raw.length)
    assert.equal(st.mimeType, 'application/pdf')

    const c1 = await fsBridge.readFileChunk!(pdfPath, 0, 500)
    assert.equal(c1.bytesRead, 500)
    assert.equal(c1.eof, false)
    const c2 = await fsBridge.readFileChunk!(pdfPath, 500, 500)
    assert.equal(c2.bytesRead, 500)
    assert.equal(c2.eof, false)
    const c3 = await fsBridge.readFileChunk!(pdfPath, 1000, 500)
    assert.equal(c3.bytesRead, 200)
    assert.equal(c3.eof, true)

    const stitched = Buffer.concat([
      Buffer.from(c1.contentBase64, 'base64'),
      Buffer.from(c2.contentBase64, 'base64'),
      Buffer.from(c3.contentBase64, 'base64'),
    ])
    assert.equal(Buffer.compare(stitched, raw), 0)

    // Forbidden ~/.ssh must be rejected before running remote commands
    await assert.rejects(
      fsBridge.statFile!(join(env.remoteHome, '.ssh', 'id_ed25519')),
      (e: any) => e.code === 'E_FORBIDDEN',
    )
    await assert.rejects(
      fsBridge.readFileChunk!(join(env.remoteHome, '.ssh', 'id_ed25519'), 0, 64),
      (e: any) => e.code === 'E_FORBIDDEN',
    )
    // Missing file maps cleanly to E_NOT_FOUND
    await assert.rejects(
      fsBridge.statFile!(join(env.remoteWork, 'missing.pdf')),
      (e: any) => e.code === 'E_NOT_FOUND',
    )
  } finally {
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SSH remote fs.list / fs.read / fs.write / browse handle empty & dotfile-only dirs under zsh and tolerate shell banners', async () => {
  const env = createFakeSshEnv()
  try {
    const emptyDir = join(env.remoteHome, 'empty-proj')
    const dotOnlyDir = join(env.remoteHome, 'dot-only-proj')
    const otherDir = join(env.remoteHome, 'other-data')
    mkdirSync(emptyDir, { recursive: true })
    mkdirSync(dotOnlyDir, { recursive: true })
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(join(dotOnlyDir, '.gitignore'), 'node_modules\n', 'utf8')
    writeFileSync(join(otherDir, 'note.txt'), 'arbitrary path ok\n', 'utf8')
    symlinkSync(join(env.remoteHome, '.ssh', 'id_ed25519'), join(env.remoteWork, 'ssh-link'))

    // Fake SSH shim running remote commands through /bin/zsh (when present) and printing a noisy login banner before stdout
    const shellBin = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'
    const zshBannerSsh = join(env.base, 'fake-zsh-banner-ssh.mjs')
    writeFileSync(
      zshBannerSsh,
      `#!/usr/bin/env node
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
const cmd = args[args.length - 1]
// Simulate a remote login rc printing a banner before execShell runs the payload
process.stdout.write('Welcome to remote host!\\n')
const child = spawn(${JSON.stringify(shellBin)}, ['-c', cmd], {
  stdio: 'inherit',
  env: { ...process.env, HOME: ${JSON.stringify(env.remoteHome)} }
})
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)))
`,
      'utf8',
    )
    chmodSync(zshBannerSsh, 0o755)

    const transport = new SshTransport({
      id: 'ssh-zsh-test',
      displayName: 'zsh-remote',
      host: 'zsh-remote',
      sshBinary: zshBannerSsh,
      disableControlMaster: true,
    })
    const fsBridge = createRemoteFsBridge(transport, env.remoteHome)
    const tools = new Map(buildRemoteDeviceTools(transport, env.remoteHome).map((t) => [t.decl.name, t]))

    // 1) Empty directory must return [] instead of crashing with zsh NOMATCH
    const emptyList = (await tools.get('fs.list')!.run({ path: emptyDir })) as { entries: any[]; truncated: boolean }
    assert.deepEqual(emptyList.entries, [])
    assert.equal(emptyList.truncated, false)

    const emptyBrowse = await fsBridge.browse(emptyDir, true)
    assert.deepEqual(emptyBrowse.entries, [])

    // 2) Dotfile-only directory must return ['.gitignore'] cleanly under zsh
    const dotList = (await tools.get('fs.list')!.run({ path: dotOnlyDir })) as { entries: Array<{ name: string; kind: string }> }
    assert.equal(dotList.entries.length, 1)
    assert.equal(dotList.entries[0]!.name, '.gitignore')
    assert.equal(dotList.entries[0]!.kind, 'file')

    const dotBrowse = await fsBridge.browse(dotOnlyDir, true)
    assert.deepEqual(dotBrowse.entries, []) // browse only returns subdirectories

    // 3) fs.read & fs.write work on any absolute path despite noisy login banner
    const readOther = (await tools.get('fs.read')!.run({ path: join(otherDir, 'note.txt') })) as { text: string; bytes: number }
    assert.equal(readOther.text, 'arbitrary path ok\n')
    assert.equal(readOther.bytes, Buffer.byteLength('arbitrary path ok\n'))

    await tools.get('fs.write')!.run({ path: join(otherDir, 'written-via-zsh.txt'), content: 'written ok\n' })
    assert.equal(readFileSync(join(otherDir, 'written-via-zsh.txt'), 'utf8'), 'written ok\n')

    // 4) Symlink resolving into ~/.ssh stays forbidden
    await assert.rejects(
      () => tools.get('fs.read')!.run({ path: join(env.remoteWork, 'ssh-link') }),
      (e: any) => e.code === 'E_FORBIDDEN',
    )

    // 5) Missing directory maps cleanly to E_NOT_FOUND
    await assert.rejects(
      () => tools.get('fs.list')!.run({ path: join(env.remoteWork, 'does-not-exist') }),
      (e: any) => e.code === 'E_NOT_FOUND',
    )
  } finally {
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager resets per-agent discovery baseline when removing agents via update or replaceAgents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-ssh-baseline-reset-'))
  try {
    const mgr = new SshRelayManager({
      stateDir: dir,
      appVersion: '0.1.0',
      getHubUrl: () => undefined,
      getLocalDeviceId: () => undefined,
      requestPairingCode: async () => 'unused',
    })
    const added = mgr.add({
      displayName: 'dev-box',
      host: 'dev-box.example',
      agents: ['claude', 'codex'],
    })
    const hostDir = join(dir, 'hosts', added.id)
    mkdirSync(hostDir, { recursive: true })
    const baselineFile = join(hostDir, 'discovery-baseline.json')
    const store = new DiscoveryBaselineStore(baselineFile)
    const t0 = 1_700_000_000_000
    store.evaluate(
      [
        { agentId: 'claude', engineRef: 'c-1', createdAt: t0 - 10_000, lastAt: t0 - 5_000 },
        { agentId: 'codex', engineRef: 'x-1', createdAt: t0 - 10_000, lastAt: t0 - 5_000 },
      ],
      new Set(),
      t0,
      ['claude', 'codex'],
    )
    store.markImported('codex', 'x-1', t0 - 5_000)
    assert.equal(store.isAgentInitialized('claude'), true)
    assert.equal(store.isAgentInitialized('codex'), true)

    // Removing `codex` via update() resets ONLY `codex`'s agent watermark (preserving `claude` and synced `x-1`)
    mgr.update(added.id, { agents: ['claude'] })
    const afterUpdate = new DiscoveryBaselineStore(baselineFile)
    assert.equal(afterUpdate.isAgentInitialized('claude'), true)
    assert.equal(afterUpdate.isAgentInitialized('codex'), false)
    assert.equal(afterUpdate.syncedLastAt('codex', 'x-1'), t0 - 5_000)

    // Removing `claude` via add({ replaceAgents: true }) resets `claude` as well
    mgr.add({
      displayName: 'dev-box',
      host: 'dev-box.example',
      agents: ['codex'],
      replaceAgents: true,
    })
    const afterReplace = new DiscoveryBaselineStore(baselineFile)
    assert.equal(afterReplace.isAgentInitialized('claude'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SshRelayManager.disconnectAgent removes remote agents live without silently re-enabling unselected CLIs', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-DISC-1')
  try {
    const stateDir = join(env.base, 'relay-disc-state')
    const mgr = new SshRelayManager({
      stateDir,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => 'PAIR-DISC-1',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })

    const added = mgr.add({ displayName: 'dev-box-alice', host: 'dev-box-alice', user: 'alice', agents: ['claude', 'opencode'], autoConnect: true })
    const c1 = await mgr.connect(added.id)
    assert.equal(c1.state, 'online')
    await waitFor(() => hub.hellos.length >= 1, 5_000, 'initial hello')
    const firstNode = hub.hellos[0]!['node'] as { meta?: Record<string, unknown>; agents: Array<{ id: string }> }
    assert.equal(firstNode.meta?.['sshUser'], 'alice')
    assert.deepEqual(firstNode.agents.map((a) => a.id).sort(), ['claude', 'opencode'])

    // 1. Disconnect `opencode` while online -> reconnects on the SAME deviceId with ONLY `claude`
    const afterOne = await mgr.disconnectAgent(added.id, 'opencode')
    assert.equal(afterOne.state, 'online')
    assert.equal(afterOne.deviceId, c1.deviceId)
    assert.deepEqual(afterOne.agents, ['claude'])
    await waitFor(() => hub.hellos.length >= 2, 5_000, 'second hello after disconnectAgent')
    const secondAgents = ((hub.hellos[hub.hellos.length - 1]!['node'] as { agents: Array<{ id: string }> }).agents).map((a) => a.id)
    assert.deepEqual(secondAgents, ['claude'])

    // 2. Disconnect the LAST agent (`claude`) -> must declare 0 agents (NEVER fall back to all installed CLIs!)
    const afterLast = await mgr.disconnectAgent(added.id, 'claude')
    assert.equal(afterLast.state, 'online')
    assert.equal(afterLast.deviceId, c1.deviceId)
    assert.deepEqual(afterLast.agents, [])
    await waitFor(() => hub.hellos.length >= 3, 5_000, 'third hello with empty agents')
    const thirdAgents = ((hub.hellos[hub.hellos.length - 1]!['node'] as { agents: Array<{ id: string }> }).agents).map((a) => a.id)
    assert.deepEqual(thirdAgents, [])

    await mgr.stopAll()
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager permanently removes profile on Hub revocation (online, offline/boot, removeByDeviceId) and never resurrects on restart', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-REV-1')
  hub.pairCodes.add('PAIR-REV-2')
  hub.pairCodes.add('PAIR-REV-3')
  let pairCount = 0
  try {
    const stateDir = join(env.base, 'relay-revoke-state')
    const makeMgr = (extra: { getRevokedDeviceIds?: () => Promise<ReadonlySet<string>> } = {}) =>
      new SshRelayManager({
        stateDir,
        appVersion: '0.1.0-test',
        getHubUrl: () => hub.url,
        getLocalDeviceId: () => 'dev_local_mac',
        requestPairingCode: async () => {
          pairCount++
          return `PAIR-REV-${String(pairCount)}`
        },
        sshBinary: env.fakeSsh,
        disableControlMaster: true,
        ...extra,
      })

    // ── Case 1: Online revocation (`node.auth.revoked`) ──
    const mgr1 = makeMgr()
    const rootRelay = mgr1.add({ displayName: 'remote-box', host: 'remote-box', user: 'root', agents: ['claude'], autoConnect: true })
    const c1 = await mgr1.connect(rootRelay.id)
    assert.equal(c1.state, 'online')
    assert.equal(pairCount, 1)
    await waitFor(() => hub.hellos.length >= 1, 5_000, 'hello 1')

    // Simulate Hub revoking this device (e.g. from mobile/web or Settings > Devices)
    hub.tokens.clear()
    hub.push('node.auth.revoked', { reason: 'revoked' })
    await waitFor(() => mgr1.list().length === 0, 5_000, 'profile removed on node.auth.revoked')

    // Simulate desktop restart + connectAuto(): must NOT resurrect or re-pair!
    const mgr1Restart = makeMgr()
    assert.equal(mgr1Restart.list().length, 0)
    await mgr1Restart.connectAuto()
    assert.equal(mgr1Restart.list().length, 0)
    assert.equal(pairCount, 1, 'revoked relay must never re-pair after restart')

    // ── Case 2: Offline revocation detected on restart via `E_TOKEN_REVOKED` ──
    const mgr2 = makeMgr()
    const r2 = mgr2.add({ displayName: 'remote-box', host: 'remote-box', user: 'root', agents: ['claude'], autoConnect: true })
    const c2 = await mgr2.connect(r2.id)
    assert.equal(c2.state, 'online')
    assert.equal(pairCount, 2)
    await mgr2.stopAll()

    // Revoke token on Hub while desktop is offline
    hub.tokens.clear()

    // Desktop restarts without getRevokedDeviceIds -> core.hello gets E_TOKEN_REVOKED -> profile purged!
    const mgr2Restart = makeMgr()
    await mgr2Restart.connectAuto()
    assert.equal(mgr2Restart.list().length, 0, 'profile must be purged when core.hello returns E_TOKEN_REVOKED')
    assert.equal(pairCount, 2)

    // Second restart must also stay clean
    const mgr2SecondRestart = makeMgr()
    await mgr2SecondRestart.connectAuto()
    assert.equal(mgr2SecondRestart.list().length, 0)
    assert.equal(pairCount, 2)

    // ── Case 3: Offline revocation pre-purged via `getRevokedDeviceIds` + legacy missing-token guard ──
    const mgr3 = makeMgr()
    const r3 = mgr3.add({ displayName: 'remote-box', host: 'remote-box', user: 'root', agents: ['claude'], autoConnect: true })
    const c3 = await mgr3.connect(r3.id)
    assert.equal(c3.state, 'online')
    assert.equal(pairCount, 3)
    const dev3Id = c3.deviceId!
    await mgr3.stopAll()

    // 3a. Pre-purged by getRevokedDeviceIds (no SSH/WS traffic, no re-pair)
    const mgr3Restart = makeMgr({ getRevokedDeviceIds: async () => new Set([dev3Id]) })
    await mgr3Restart.connectAuto()
    assert.equal(mgr3Restart.list().length, 0)
    assert.equal(pairCount, 3)

    // 3b. Legacy crash/upgrade state: ssh-relays.json has deviceId set, token was already wiped -> connectAuto refuses to re-pair
    writeFileSync(
      join(stateDir, 'ssh-relays.json'),
      JSON.stringify({
        version: 1,
        relays: [
          { id: 'ssh_legacy1', displayName: 'remote-box', host: 'remote-box', user: 'root', agents: ['claude'], autoConnect: true, deviceId: 'dev_wiped_old' },
        ],
      }, null, 2),
      'utf8',
    )
    const mgrLegacy = makeMgr()
    await mgrLegacy.connectAuto()
    assert.equal(pairCount, 3, 'legacy wiped-token profile must NOT silently re-pair on connectAuto')
    assert.equal(mgrLegacy.list()[0]?.autoConnect, false)

    // ── Case 4: `removeByDeviceId` removes local profile cleanly ──
    const removedRes = await mgrLegacy.removeByDeviceId('dev_wiped_old')
    assert.equal(removedRes.removed, true)
    assert.equal(mgrLegacy.list().length, 0)
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager keeps distinct SSH users separate and coalesces concurrent connectAuto calls', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-CONC-1')
  hub.pairCodes.add('PAIR-CONC-2')
  let pairCount = 0
  try {
    const stateDir = join(env.base, 'relay-conc-state')
    const mgr = new SshRelayManager({
      stateDir,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => {
        pairCount++
        return `PAIR-CONC-${String(pairCount)}`
      },
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })

    // Same hostname without `home` yet, different explicit users -> MUST remain two separate profiles
    const rRoot = mgr.add({
      displayName: 'remote-box',
      host: 'remote-box',
      user: 'root',
      agents: ['claude'],
      autoConnect: true,
      lastProbe: { at: Date.now(), hostname: 'shared-box', platform: 'linux', agents: [] },
    })
    const rUser = mgr.add({
      displayName: 'remote-box-alice',
      host: 'remote-box-alice',
      user: 'alice',
      agents: ['claude'],
      autoConnect: true,
      lastProbe: { at: Date.now(), hostname: 'shared-box', platform: 'linux', agents: [] },
    })
    assert.notEqual(rRoot.id, rUser.id)
    assert.equal(mgr.list().length, 2)

    // Fire two concurrent connectAuto() calls (mirrors main.cjs + renderer aaSetup.status() race)
    await Promise.all([mgr.connectAuto(), mgr.connectAuto()])
    assert.equal(pairCount, 2, 'concurrent connectAuto() must coalesce and pair each profile exactly once')
    assert.equal(mgr.list().filter((r) => r.state === 'online').length, 2)

    await mgr.stopAll()
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager.resolveTerminalTarget builds direct non-forwarding ssh -tt args and remoteFs caches repeated validateCwd/statFile', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-TERM-DIRECT')
  try {
    const stateDir = join(env.base, 'relay-term-state')
    const mgr = new SshRelayManager({
      stateDir,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => 'PAIR-TERM-DIRECT',
      sshBinary: env.fakeSsh,
      disableControlMaster: false,
    })
    const added = mgr.add({
      displayName: 'gpu-box',
      host: 'gpu-box',
      user: 'alice',
      agents: ['claude'],
      autoConnect: true,
    })
    const connected = await mgr.connect(added.id)
    assert.ok(connected.deviceId)

    const target = mgr.resolveTerminalTarget(connected.deviceId!, '~/repo')
    assert.ok(target, 'resolveTerminalTarget must resolve paired relay deviceId')
    assert.equal(target!.sshBinary, env.fakeSsh)
    assert.equal(target!.host, 'gpu-box')
    assert.equal(target!.cwd, `${env.remoteHome}/repo`)
    assert.ok(target!.sshArgs.includes('-tt'))
    assert.ok(target!.sshArgs.includes('ClearAllForwardings=yes'))
    assert.ok(target!.sshArgs.includes('ControlPersist=600'))
    assert.ok(!target!.sshArgs.some((a) => /^-[LRDW]/.test(a)))
    assert.equal(mgr.resolveTerminalTarget('dev_unknown_machine'), undefined)

    // Verify validateCwd & statFile cache repeated SSH invocations
    const transport = new SshTransport({
      id: 'cache-test',
      displayName: 'cache-test',
      host: 'gpu-box',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
    })
    const fsBridge = createRemoteFsBridge(transport, env.remoteHome)
    const countLog = () => (existsSync(env.argLog) ? readFileSync(env.argLog, 'utf8').trim().split('\n').filter(Boolean).length : 0)

    const beforeCwd = countLog()
    const c1 = await fsBridge.validateCwd('~/repo')
    const afterCwd1 = countLog()
    const c2 = await fsBridge.validateCwd('~/repo')
    const afterCwd2 = countLog()
    assert.equal(c1, c2)
    assert.equal(afterCwd1, beforeCwd + 1)
    assert.equal(afterCwd2, afterCwd1, 'second validateCwd within TTL should hit cache without spawning ssh')

    const beforeStat = countLog()
    const [s1, s2] = await Promise.all([
      fsBridge.statFile!('~/repo/hello.txt'),
      fsBridge.statFile!('~/repo/hello.txt'),
    ])
    const afterStat = countLog()
    assert.equal(s1.size, s2.size)
    assert.equal(afterStat, beforeStat + 1, 'concurrent statFile calls for same path should share 1 ssh invocation')

    await mgr.stopAll()
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager.connectAuto retries transient SSH failures with backoff, respects manual disconnect/stopAll, and recovers immediately on wakeAll', async () => {
  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-RETRY-1')
  hub.pairCodes.add('PAIR-RETRY-2')
  let pairCount = 0

  // Flaky SSH wrapper controlled by a fail-count file so we can simulate transient DNS/VPN outages deterministically.
  const failBudgetFile = join(env.base, 'ssh-fail-budget.txt')
  const callCountFile = join(env.base, 'ssh-call-count.txt')
  const flakySsh = join(env.base, 'flaky-ssh.mjs')
  writeFileSync(
    flakySsh,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const budgetPath = ${JSON.stringify(failBudgetFile)}
const countPath = ${JSON.stringify(callCountFile)}
const prevCount = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8').trim() || '0') : 0
writeFileSync(countPath, String(prevCount + 1), 'utf8')
const remaining = existsSync(budgetPath) ? Number(readFileSync(budgetPath, 'utf8').trim() || '0') : 0
if (remaining > 0) {
  writeFileSync(budgetPath, String(remaining - 1), 'utf8')
  process.stderr.write('ssh: Could not resolve hostname my-server: nodename nor servname provided\\n')
  process.exit(255)
}
const child = spawn(${JSON.stringify(env.fakeSsh)}, process.argv.slice(2), { stdio: 'inherit' })
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)))
`,
    'utf8',
  )
  chmodSync(flakySsh, 0o755)
  const readCalls = () => (existsSync(callCountFile) ? Number(readFileSync(callCountFile, 'utf8').trim() || '0') : 0)

  try {
    // ── Case 1: Transient DNS failure on boot -> auto-retries with backoff and comes online ──
    writeFileSync(failBudgetFile, '2', 'utf8')
    const stateDir1 = join(env.base, 'relay-retry-1')
    const mgr1 = new SshRelayManager({
      stateDir: stateDir1,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => `PAIR-RETRY-${String(++pairCount)}`,
      sshBinary: flakySsh,
      disableControlMaster: true,
      autoConnectRetryBaseMs: 40,
      autoConnectRetryMaxMs: 120,
    })
    const r1 = mgr1.add({ displayName: 'flaky-remote-box', host: 'flaky-remote-box', user: 'alice', agents: ['claude'], autoConnect: true })
    await mgr1.connectAuto()
    // Initial attempt failed with transient DNS error -> surfaces honest error state while retry is armed
    const afterFirstFail = mgr1.list().find((x) => x.id === r1.id)!
    assert.equal(afterFirstFail.state, 'error')
    assert.match(afterFirstFail.error ?? '', /Could not resolve hostname/)

    // Should automatically retry twice more and become online without manual intervention
    await waitFor(() => mgr1.list().find((x) => x.id === r1.id)?.state === 'online', 5_000, 'auto-retry should bring relay online')
    const recovered = mgr1.list().find((x) => x.id === r1.id)!
    assert.equal(recovered.error, undefined)
    assert.equal(pairCount, 1)
    assert.ok(readCalls() >= 3, `expected >= 3 SSH attempts across retries, got ${String(readCalls())}`)

    // ── Case 2: Manual disconnect prevents connectAuto/wakeAll from resurrecting the relay ──
    await mgr1.disconnect(r1.id)
    assert.equal(mgr1.list().find((x) => x.id === r1.id)?.state, 'disconnected')
    const callsAfterManualDisconnect = readCalls()
    await mgr1.connectAuto()
    mgr1.wakeAll()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(readCalls(), callsAfterManualDisconnect, 'manually disconnected relay must stay disconnected on connectAuto/wakeAll')
    assert.equal(mgr1.list().find((x) => x.id === r1.id)?.state, 'disconnected')
    await mgr1.stopAll()

    // ── Case 3: Long backoff timer is bypassed immediately by wakeAll(), and stopAll() cancels pending retries ──
    writeFileSync(failBudgetFile, '1', 'utf8')
    const stateDir2 = join(env.base, 'relay-retry-2')
    const mgr2 = new SshRelayManager({
      stateDir: stateDir2,
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => `PAIR-RETRY-${String(++pairCount)}`,
      sshBinary: flakySsh,
      disableControlMaster: true,
      autoConnectRetryBaseMs: 60_000,
      autoConnectRetryMaxMs: 60_000,
    })
    const r2 = mgr2.add({ displayName: 'wake-remote-box', host: 'wake-remote-box', user: 'alice', agents: ['claude'], autoConnect: true })
    await mgr2.connectAuto()
    assert.equal(mgr2.list().find((x) => x.id === r2.id)?.state, 'error')

    // OS wake / network resume triggers immediate recovery instead of waiting 60s
    mgr2.wakeAll()
    await waitFor(() => mgr2.list().find((x) => x.id === r2.id)?.state === 'online', 5_000, 'wakeAll should recover failed auto-connect relay immediately')
    await mgr2.stopAll()

    // Case 4: stopAll() cancels active retry schedule cleanly
    writeFileSync(failBudgetFile, '5', 'utf8')
    const mgr3 = new SshRelayManager({
      stateDir: join(env.base, 'relay-retry-3'),
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => 'PAIR-RETRY-UNUSED',
      sshBinary: flakySsh,
      disableControlMaster: true,
      autoConnectRetryBaseMs: 30,
      autoConnectRetryMaxMs: 60,
    })
    mgr3.add({ displayName: 'stop-remote-box', host: 'stop-remote-box', user: 'alice', agents: ['claude'], autoConnect: true })
    await mgr3.connectAuto()
    await mgr3.stopAll()
    const callsAfterStop = readCalls()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(readCalls(), callsAfterStop, 'stopAll() must cancel pending auto-connect retry timers')
  } finally {
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager.connectAuto reconnects and re-pairs active relays when Hub URL switches (Local -> Remote migration)', async () => {
  const env = createFakeSshEnv()
  const hubLocal = await FakeHub.start()
  const hubRemote = await FakeHub.start()
  hubLocal.pairCodes.add('PAIR-SWITCH-1')
  hubRemote.pairCodes.add('PAIR-SWITCH-2')
  let currentHubUrl = hubLocal.url
  const pairRequests: Array<{ hubUrl: string; name: string }> = []
  let mgr: SshRelayManager | undefined
  try {
    mgr = new SshRelayManager({
      stateDir: join(env.base, 'relay-hub-switch'),
      appVersion: '0.1.0-test',
      getHubUrl: () => currentHubUrl,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async (name) => {
        pairRequests.push({ hubUrl: currentHubUrl, name })
        return `PAIR-SWITCH-${String(pairRequests.length)}`
      },
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      autoConnectRetryBaseMs: 0,
    })

    // 1. Relay starts online on Local Hub
    const relay = mgr.add({
      displayName: 'gpu-box',
      host: 'gpu-box',
      user: 'alice',
      agents: ['claude'],
      autoConnect: true,
    })
    await mgr.connectAuto()
    assert.equal(mgr.list().find((x) => x.id === relay.id)?.state, 'online')
    assert.equal(hubLocal.hellos.length, 1, 'relay should have connected to local hub first')
    assert.equal(hubRemote.hellos.length, 0)

    // 2. Hub switches to Remote Hub WITHOUT manual stopAll(): connectAuto must detect stale hubUrl,
    //    tear down the old relay link, re-pair to hubRemote, and bring it online on hubRemote.
    currentHubUrl = hubRemote.url
    await mgr.connectAuto()
    assert.equal(mgr.list().find((x) => x.id === relay.id)?.state, 'online')
    assert.equal(hubRemote.hellos.length, 1, 'relay must reconnect and send node.hello to the new remote hub')
    assert.equal(pairRequests.length, 2, 'switching hubs must request a fresh pairing code for the new hub')
    assert.equal(pairRequests[1]?.hubUrl, hubRemote.url)

    // 3. Subsequent connectAuto on the SAME remote hub must reuse the online relay without re-pairing
    await mgr.connectAuto()
    assert.equal(pairRequests.length, 2, 'connectAuto on same hub must not re-pair an already online relay')
    assert.equal(mgr.list().find((x) => x.id === relay.id)?.state, 'online')
  } finally {
    await mgr?.stopAll().catch(() => undefined)
    await hubLocal.close()
    await hubRemote.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('SshRelayManager.connect and connectAuto wake active relays in place without stopping DeviceNode, and buildSshBaseArgs uses 3-min keepalive', async () => {
  const args = buildSshBaseArgs({ id: 'ka', displayName: 'ka', host: 'example-host', disableControlMaster: true })
  assert.ok(args.includes('ServerAliveInterval=15'))
  assert.ok(args.includes('ServerAliveCountMax=12'), 'SSH transport must tolerate ~3 min transient network blips')

  const env = createFakeSshEnv()
  const hub = await FakeHub.start()
  hub.pairCodes.add('PAIR-KEEP-1')
  let mgr: SshRelayManager | undefined
  try {
    mgr = new SshRelayManager({
      stateDir: join(env.base, 'relay-keepalive'),
      appVersion: '0.1.0-test',
      getHubUrl: () => hub.url,
      getLocalDeviceId: () => 'dev_local_mac',
      requestPairingCode: async () => 'PAIR-KEEP-1',
      sshBinary: env.fakeSsh,
      disableControlMaster: true,
      autoConnectRetryBaseMs: 0,
    })

    const relay = mgr.add({
      displayName: 'keepalive-box',
      host: 'keepalive-box',
      user: 'alice',
      agents: ['claude'],
      autoConnect: true,
    })
    await mgr.connect(relay.id)
    assert.equal(mgr.list().find((x) => x.id === relay.id)?.state, 'online')

    const activeMap = (mgr as unknown as { active: Map<string, { node: { stop: () => Promise<void>; wake: () => void; link: { forceDisconnect: () => void; state: () => string } } }> }).active
    const entry = activeMap.get(relay.id)
    assert.ok(entry, 'active relay entry must exist')
    let stopCalls = 0
    let wakeCalls = 0
    const origStop = entry.node.stop.bind(entry.node)
    const origWake = entry.node.wake.bind(entry.node)
    entry.node.stop = async () => { stopCalls++; return origStop() }
    entry.node.wake = () => { wakeCalls++; return origWake() }

    // 1. Calling connect(id) while already online with identical config must wake/reuse without stopping DeviceNode.
    await mgr.connect(relay.id)
    assert.equal(stopCalls, 0, 'connect(id) on unchanged active relay must NOT stop DeviceNode or abort running sessions')
    assert.equal(wakeCalls, 1)
    assert.equal(activeMap.get(relay.id), entry, 'must preserve the exact same DeviceNode instance')

    // 2. Simulate a transient WebSocket drop (`backoff`) and trigger both connectAuto() and connect(id):
    //    both must wake the existing DeviceNode in place rather than tearing it down.
    entry.node.link.forceDisconnect()
    await waitFor(() => entry.node.link.state() === 'backoff' || entry.node.link.state() === 'connecting' || entry.node.link.state() === 'online', 2_000, 'link transitions after disconnect')
    await mgr.connectAuto()
    await mgr.connect(relay.id)
    await waitFor(() => entry.node.link.state() === 'online', 5_000, 'reused relay recovers online')
    assert.equal(stopCalls, 0, 'transient disconnect reconnect must NEVER stop active DeviceNode')
    assert.equal(activeMap.get(relay.id), entry)
    assert.ok(wakeCalls >= 2)
  } finally {
    await mgr?.stopAll().catch(() => undefined)
    await hub.close()
    rmSync(env.base, { recursive: true, force: true })
  }
})
