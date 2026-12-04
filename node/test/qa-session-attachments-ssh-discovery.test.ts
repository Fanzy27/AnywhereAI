/**
 * Adversarial QA regression tests for:
 * - AttachmentCache relative-ref path traversal, redirect SSRF, cached-oversize enforcement, AbortSignal cleanup, stream error handling;
 * - SSH Remote FS `~/.ssh` symlink bypass (both Python and pure POSIX `/bin/sh` fallbacks), fs.write directory/cleanup safety;
 * - Remote discovery `safeRef` traversal/wildcard protection;
 * - RemoteTerminalRegistry input-ledger cap, invalid cwd guard, and clean PTY child process-group teardown;
 * - Strict manual-import-only discovery for unimported external terminal sessions + lineage preservation on import.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentCache } from '../src/attachments.ts'
import {
  SshTransport,
  buildRemoteDeviceTools,
  createRemoteAttachmentStager,
  createRemoteDiscoveryBridge,
  createRemoteFsBridge,
  RemoteTerminalRegistry,
} from '../src/remote/index.ts'
import { DeviceNode } from '../src/node.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const mkTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until(fn: () => boolean, label: string, tries = 100): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (fn()) return
    await sleep(25)
  }
  throw new Error(`timeout: ${label}`)
}

function makeFakeSsh(opts: { disablePython?: boolean } = {}) {
  const base = mkTmp('aa-qa-ssh-')
  const remoteHome = join(base, 'remote-home')
  const remoteWork = join(remoteHome, 'repo')
  const sshDir = join(remoteHome, '.ssh')
  mkdirSync(remoteWork, { recursive: true })
  mkdirSync(sshDir, { recursive: true })
  writeFileSync(join(sshDir, 'id_ed25519'), 'PRIVATE-SSH-SECRET-KEY\n', 'utf8')
  writeFileSync(join(sshDir, 'authorized_keys'), 'ssh-ed25519 ORIGINAL\n', 'utf8')
  writeFileSync(join(remoteWork, 'readme.txt'), 'safe remote file\n', 'utf8')

  // Adversarial symlinks pointing into ~/.ssh
  const keySymlink = join(remoteWork, 'leak-key.txt')
  const dirSymlink = join(remoteWork, 'leak-ssh-dir')
  symlinkSync(join(sshDir, 'id_ed25519'), keySymlink)
  symlinkSync(sshDir, dirSymlink)

  // If disablePython, build a fake bin dir that hides python3 (returns 127) while keeping standard POSIX tools
  let envPath = process.env.PATH || '/usr/bin:/bin'
  if (opts.disablePython) {
    const noPyBin = join(base, 'nopy-bin')
    mkdirSync(noPyBin, { recursive: true })
    // Provide minimal symlinks for standard POSIX binaries WITHOUT python3
    for (const bin of ['sh', 'cat', 'wc', 'tr', 'head', 'tail', 'base64', 'stat', 'mkdir', 'mv', 'rm', 'basename', 'dirname', 'pwd', 'find', 'sort', 'printf', 'env', 'chmod', 'ls', 'sleep']) {
      for (const dir of ['/bin', '/usr/bin']) {
        const src = join(dir, bin)
        if (existsSync(src) && !existsSync(join(noPyBin, bin))) {
          symlinkSync(src, join(noPyBin, bin))
        }
      }
    }
    envPath = noPyBin
  }

  const fakeSsh = join(base, 'fake-ssh.mjs')
  writeFileSync(
    fakeSsh,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
const cmd = args[args.length - 1]
const child = spawn('/bin/sh', ['-c', cmd], {
  stdio: 'inherit',
  env: { HOME: ${JSON.stringify(remoteHome)}, PATH: ${JSON.stringify(envPath)}, SHELL: '/bin/sh' }
})
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)))
`,
    'utf8',
  )
  chmodSync(fakeSsh, 0o755)

  const transport = new SshTransport({
    id: 'qa-ssh',
    displayName: 'QA Remote',
    host: 'qa-remote.example',
    sshBinary: fakeSsh,
    disableControlMaster: true,
  })
  return { base, remoteHome, remoteWork, sshDir, keySymlink, dirSymlink, transport }
}

test('AttachmentCache: blocks relative-ref path traversal, rejects HTTP redirects, enforces cached maxBytes, and cleans up on AbortSignal', async () => {
  const root = mkTmp('aa-qa-att-')
  const seenRequests: string[] = []
  let slowRes: import('node:http').ServerResponse | undefined

  const srv = createServer((req: IncomingMessage, res) => {
    seenRequests.push(`${req.url ?? ''} auth=${String(req.headers.authorization ?? '')}`)
    if (req.url === '/api/v1/attachments/redirect-me') {
      res.statusCode = 302
      res.setHeader('location', '/api/v1/server/secret')
      res.end()
      return
    }
    if (req.url === '/api/v1/attachments/slow-blob') {
      res.statusCode = 200
      res.setHeader('content-type', 'application/octet-stream')
      res.write(Buffer.alloc(256, 0x41))
      slowRes = res
      return
    }
    if (req.url === '/api/v1/attachments/good') {
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain')
      res.end('ok-data')
      return
    }
    res.statusCode = 200
    res.end('SENSITIVE-ENDPOINT-DATA')
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port

  try {
    const cacheDir = join(root, 'cache')
    const cache = new AttachmentCache({
      rootDir: cacheDir,
      hubUrl: `ws://127.0.0.1:${String(port)}/api/v1/link`,
      getToken: () => 'dev-secret-tok',
      maxBytes: 1024,
    })

    // 1. Relative path traversal MUST be rejected BEFORE any network call (zero bearer token sent!)
    for (const badRef of [
      '/api/v1/attachments/../../server/chief-model',
      '/api/v1/attachments/foo/../../sessions',
      '/api/v1/attachments/%2e%2e/%2e%2e/server/chief-model',
      '/api/v1/attachments/..%2f..%2fsessions',
      `http://127.0.0.1:${String(port)}/api/v1/attachments/../../server/chief-model`,
    ]) {
      await assert.rejects(
        cache.prepare('ses_trav', [{ id: 't1', name: 'a.txt', kind: 'file', ref: badRef }]),
        (e: { code?: string }) => e.code === 'E_VALIDATION',
        `expected E_VALIDATION for ref=${badRef}`,
      )
    }
    assert.equal(seenRequests.length, 0, `no HTTP request should be sent for traversal refs; saw: ${seenRequests.join(', ')}`)

    // 2. HTTP 302 redirect MUST be rejected (no redirect-following to other endpoints)
    await assert.rejects(
      cache.prepare('ses_redir', [{ id: 'r1', name: 'r.txt', kind: 'file', ref: '/api/v1/attachments/redirect-me' }]),
    )
    assert.ok(!seenRequests.some((r) => r.includes('/api/v1/server/secret')), 'must never follow redirect to non-attachment endpoint')

    // 3. Pre-existing oversized cached file when att.size is undefined MUST NOT bypass maxBytes
    const oversizedDir = join(cacheDir, 'ses_over')
    mkdirSync(oversizedDir, { recursive: true })
    const poisonedDest = join(oversizedDir, 'att_over_big.bin')
    writeFileSync(poisonedDest, Buffer.alloc(4096, 0x58))
    // Re-fetching /api/v1/attachments/good replaces it with valid <= 1024 data (or rejects if remote is also > maxBytes)
    const refreshed = await cache.prepare('ses_over', [{ id: 'att_over', name: 'big.bin', kind: 'file', ref: '/api/v1/attachments/good' }])
    assert.equal(refreshed[0]!.size, 7)
    assert.equal(readFileSync(refreshed[0]!.localPath, 'utf8'), 'ok-data')

    // 4. AbortSignal cancels in-flight download and leaves ZERO leftover .tmp-* files
    const ac = new AbortController()
    const slowPromise = cache.prepare(
      'ses_abort',
      [{ id: 'slow1', name: 'slow.bin', kind: 'file', ref: '/api/v1/attachments/slow-blob' }],
      { signal: ac.signal },
    )
    const abortDir = join(cacheDir, 'ses_abort')
    await until(() => slowRes !== undefined && existsSync(abortDir), 'slow download wrote temp file')
    ac.abort(new Error('user_cancelled'))
    await assert.rejects(slowPromise, /user_cancelled|abort/i)
    slowRes?.destroy()
    if (existsSync(abortDir)) {
      const leftover = readdirSync(abortDir).filter((n) => n.includes('.tmp-'))
      assert.deepEqual(leftover, [], 'aborted download must clean up .tmp-* files')
    }
  } finally {
    slowRes?.destroy()
    await new Promise<void>((r) => srv.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('SSH Remote FS & tools: blocks ~/.ssh symlink escape in statFile, readFileChunk, fs.read, fs.list, and fs.write (Python AND pure POSIX sh fallback)', async () => {
  for (const disablePython of [false, true]) {
    const label = disablePython ? 'posix-sh' : 'python3'
    const env = makeFakeSsh({ disablePython })
    try {
      const bridge = createRemoteFsBridge(env.transport, env.remoteHome)
      const tools = new Map(buildRemoteDeviceTools(env.transport, env.remoteHome).map((t) => [t.decl.name, t]))

      // Sanity: reading regular file inside repo succeeds
      const okRead = await tools.get('fs.read')!.run({ path: join(env.remoteWork, 'readme.txt') }) as { text: string }
      assert.equal(okRead.text, 'safe remote file\n')

      // 1. statFile & readFileChunk MUST block symlink -> ~/.ssh/id_ed25519
      await assert.rejects(
        bridge.statFile!(env.keySymlink),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] statFile must reject symlink to ~/.ssh`,
      )
      await assert.rejects(
        bridge.readFileChunk!(env.keySymlink, 0, 1024),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] readFileChunk must reject symlink to ~/.ssh`,
      )

      // 2. fs.read MUST block symlink -> ~/.ssh/id_ed25519 (including in pure POSIX sh fallback!)
      await assert.rejects(
        tools.get('fs.read')!.run({ path: env.keySymlink }),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] fs.read must reject symlink to ~/.ssh`,
      )

      // 3. fs.list MUST block symlink -> ~/.ssh directory (including in pure POSIX sh fallback!)
      await assert.rejects(
        tools.get('fs.list')!.run({ path: env.dirSymlink }),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] fs.list must reject symlink to ~/.ssh`,
      )

      // 4. fs.write MUST block writing through symlink -> ~/.ssh/authorized_keys AND reject writing onto a directory
      await assert.rejects(
        tools.get('fs.write')!.run({ path: join(env.dirSymlink, 'authorized_keys'), content: 'ATTACKER-KEY\n' }),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] fs.write must reject symlink into ~/.ssh`,
      )
      assert.equal(readFileSync(join(env.sshDir, 'authorized_keys'), 'utf8'), 'ssh-ed25519 ORIGINAL\n')

      await assert.rejects(
        tools.get('fs.write')!.run({ path: env.remoteWork, content: 'overwrite-dir' }),
        (e: { code?: string }) => e.code === 'E_VALIDATION',
        `[${label}] fs.write must reject writing to an existing directory`,
      )
      const tmpLeaks = readdirSync(env.remoteHome).filter((n) => n.includes('.aa-tmp-'))
      assert.deepEqual(tmpLeaks, [], `[${label}] failed fs.write must not leave .aa-tmp-* behind`)
    } finally {
      rmSync(env.base, { recursive: true, force: true })
    }
  }
})

test('SSH remote discovery importHistory rejects traversal/empty safeRef and remote attachment stager cleans up cleanly', async () => {
  const env = makeFakeSsh()
  try {
    // Seed a real remote Codex rollout and a Kimi file outside sessions/<id>
    const codexDir = join(env.remoteHome, '.codex', 'sessions', '2026', '12', '01')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(
      join(codexDir, 'rollout-2026-12-01T00-00-00-real-codex-1.jsonl'),
      [
        JSON.stringify({ timestamp: '2026-12-01T00:00:00Z', type: 'session_meta', payload: { id: 'real-codex-1', cwd: env.remoteWork } }),
        JSON.stringify({ timestamp: '2026-12-01T00:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'SECRET_OTHER_CODEX_SESSION' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const kimiRoot = join(env.remoteHome, '.kimi')
    mkdirSync(join(kimiRoot, 'sessions'), { recursive: true })
    writeFileSync(
      join(kimiRoot, 'context.jsonl'),
      JSON.stringify({ role: 'user', content: 'ESCAPED_KIMI_PARENT_TRANSCRIPT' }) + '\n',
      'utf8',
    )

    const disc = createRemoteDiscoveryBridge(env.transport, env.remoteHome, ['claude', 'antigravity', 'codex', 'kimi'])
    // Traversal / empty engineRef must NEVER match unrelated sessions or escape parent dirs
    for (const [agentId, badRef] of [
      ['claude', '///'],
      ['codex', '///'],
      ['antigravity', '..'],
      ['antigravity', '.'],
      ['kimi', '..'],
    ] as const) {
      const batch = await disc.importHistory({ agentId, engineRef: badRef, sessionId: 'ses_bad', maxEvents: 50, maxBytes: 100_000 })
      assert.equal(batch.events.length, 0, `agentId=${agentId} engineRef=${badRef} must return 0 events`)
    }

    // Remote attachment stager deduplicates, sanitizes traversal session/file names, and removes dir on cleanupSession
    const stager = createRemoteAttachmentStager(env.transport, env.remoteHome)
    const stagedPath = await stager.stage({
      sessionId: '../../escape-ses',
      attachmentId: '../att1',
      fileName: '../../evil.bin',
      data: Buffer.from('remote-bytes'),
    })
    assert.ok(stagedPath.startsWith(join(env.remoteHome, '.anywhereai', 'attachments') + '/'))
    assert.equal(readFileSync(stagedPath, 'utf8'), 'remote-bytes')
    await stager.cleanupSession!('../../escape-ses')
    assert.equal(existsSync(stagedPath), false)
  } finally {
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('RemoteTerminalRegistry: enforces input ledger cap, rejects bad cwd, and kills child process group on close', async () => {
  const env = makeFakeSsh()
  const reg = new RemoteTerminalRegistry(env.transport)
  const target = { terminalId: 'rterm_1', sessionId: 'ses_r1', ownerId: 'owner_1' }
  try {
    assert.throws(
      () => reg.open({ ...target, cwd: 'relative/path', cols: 80, rows: 24 }),
      (e: { code?: string }) => e.code === 'E_VALIDATION',
    )
    assert.throws(
      () => reg.open({ ...target, cwd: '/tmp/../etc', cols: 80, rows: 24 }),
      (e: { code?: string }) => e.code === 'E_VALIDATION',
    )
    const opened = reg.open({ ...target, cwd: env.remoteWork, cols: 80, rows: 24 })
    assert.ok(alive(opened.pid))

    // Spawn a background child process inside the remote PTY and verify close() cleans BOTH PTY and child
    const pidFile = join(env.remoteWork, 'remote-child.pid')
    reg.input({ ...target, inputId: 'in_1', data: `sleep 120 & echo $! > ${pidFile}\r` })
    // Idempotent retry with same inputId succeeds; different bytes fails with E_CONFLICT
    assert.deepEqual(reg.input({ ...target, inputId: 'in_1', data: `sleep 120 & echo $! > ${pidFile}\r` }), { accepted: true })
    assert.throws(
      () => reg.input({ ...target, inputId: 'in_1', data: 'different-bytes\r' }),
      (e: { code?: string }) => e.code === 'E_CONFLICT',
    )
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0, 'remote child pid written')
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    assert.ok(Number.isInteger(childPid) && childPid > 0 && alive(childPid))

    // Ledger cap: fill inputs ledger to 20,000 -> next distinct inputId MUST throw E_CONFLICT
    const rec = (reg as unknown as { records: Map<string, { inputs: Map<string, string> }> }).records.get(target.terminalId)!
    for (let i = rec.inputs.size; i < 20_000; i++) rec.inputs.set(`synthetic_${String(i)}`, 'h')
    assert.throws(
      () => reg.input({ ...target, inputId: 'in_overflow', data: '\r' }),
      (e: { code?: string }) => e.code === 'E_CONFLICT',
      'RemoteTerminalRegistry must cap inputs ledger at 20,000 like TerminalRegistry',
    )

    // Owner/session isolation
    assert.throws(() => reg.read({ ...target, ownerId: 'intruder', after: 0 }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')

    await reg.close(target)
    await until(() => !alive(opened.pid) && !alive(childPid), 'remote PTY and child process group terminated')
  } finally {
    await reg.closeAll()
    rmSync(env.base, { recursive: true, force: true })
  }
})

test('Strict manual import on DeviceNode: unimported external sessions NEVER auto-sync even with autoSync:true; imported ones sync incrementally and never resurrect after archive', async () => {
  const root = mkTmp('aa-qa-disc-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const claudeRoot = join(root, 'claude-root')
  const projDir = join(claudeRoot, 'projects', '-work')
  const work = join(root, 'work')
  mkdirSync(projDir, { recursive: true })
  mkdirSync(work, { recursive: true })

  // Pre-existing external terminal session
  const unimportedFile = join(projDir, 'ext-unimported-1.jsonl')
  writeFileSync(unimportedFile, [
    JSON.stringify({ type: 'user', sessionId: 'ext-unimported-1', cwd: work, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'Pre-existing terminal session' } }),
    JSON.stringify({ type: 'assistant', sessionId: 'ext-unimported-1', cwd: work, timestamp: '2026-12-01T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } }),
  ].join('\n') + '\n', 'utf8')

  const hub = await FakeHub.start()
  const adapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true }),
    open: async () => { throw new Error('should not spawn on attach') },
    dispose: async () => {},
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Disc Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude', adapter }],
    discovery: { claude: claudeRoot, autoSync: true, includePreexisting: true },
    discoveryIntervalMs: 0,
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-disc-strict-1')
  try {
    await node.link.pair('pair-disc-strict-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5000, 'hello')

    // 1. Pre-existing AND brand-new unimported sessions MUST produce 0 core.sessions.sync calls
    const brandNewFile = join(projDir, 'ext-brand-new-2.jsonl')
    writeFileSync(brandNewFile, [
      JSON.stringify({ type: 'user', sessionId: 'ext-brand-new-2', cwd: work, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Brand new terminal session' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'ext-brand-new-2', cwd: work, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Reply.' }], stop_reason: 'end_turn' } }),
    ].join('\n') + '\n', 'utf8')
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0, 'unimported sessions must NEVER auto-sync')

    // 2. Discover lists BOTH sessions for manual UI import
    const disc = await hub.call('node.session.discover', { agentId: 'claude', limit: 20 })
    assert.equal(disc.sessions.length, 2)

    // 3. Explicitly import ext-brand-new-2 via attach + import_history
    await hub.call('node.session.open', {
      agentId: 'claude', mode: 'attach', engineRef: 'ext-brand-new-2', sessionId: 'ses_manual_1',
      cwd: work, startedBy: 'device', writes: true, permissionMode: 'full',
    })
    const batch = await hub.call('node.session.import_history', {
      agentId: 'claude', engineRef: 'ext-brand-new-2', sessionId: 'ses_manual_1', maxEvents: 100, maxBytes: 200_000,
    })
    assert.ok(batch.events.some((e: { kind: string }) => e.kind === 'user_message'))

    // 4. Append a newer turn to BOTH files -> ONLY the manually imported one syncs!
    const futureTs = new Date(Date.now() + 5_000).toISOString()
    writeFileSync(unimportedFile, readFileSync(unimportedFile, 'utf8') + JSON.stringify({ type: 'user', sessionId: 'ext-unimported-1', cwd: work, timestamp: futureTs, message: { role: 'user', content: 'Updated unimported' } }) + '\n', 'utf8')
    writeFileSync(brandNewFile, readFileSync(brandNewFile, 'utf8') + JSON.stringify({ type: 'user', sessionId: 'ext-brand-new-2', cwd: work, timestamp: futureTs, message: { role: 'user', content: 'Turn 2 imported' } }) + '\n', 'utf8')
    const syncedCount = await node.syncDiscovered()
    assert.equal(syncedCount, 1)
    const pushedSessions = (hub.synced[0] as { sessions: Array<{ id: string; engineRef?: string }> }).sessions
    assert.deepEqual(pushedSessions.map((s) => s.id), ['ses_manual_1'])

    // 5. Archive ses_manual_1 -> further external updates NEVER sync or resurrect it
    hub.synced.length = 0
    await hub.call('node.session.archive', { sessionId: 'ses_manual_1' })
    const laterTs = new Date(Date.now() + 15_000).toISOString()
    writeFileSync(brandNewFile, readFileSync(brandNewFile, 'utf8') + JSON.stringify({ type: 'user', sessionId: 'ext-brand-new-2', cwd: work, timestamp: laterTs, message: { role: 'user', content: 'Turn 3 after archive' } }) + '\n', 'utf8')
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
