import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceManager, hubNamespaceKey } from '../src/manager.ts'
import { VaultReplica, type VaultReplicaStateSummary } from '../src/vault-replica.ts'

test('hubNamespaceKey collapses loopback ports to "local" and separates distinct remote hubs deterministically', () => {
  assert.equal(hubNamespaceKey('ws://127.0.0.1:47921/api/v1/link'), 'local')
  assert.equal(hubNamespaceKey('http://localhost:8787'), 'local')
  assert.equal(hubNamespaceKey('ws://[::1]:55555/api/v1/link'), 'local')

  const a1 = hubNamespaceKey('wss://srv-a.example.com/api/v1/link')
  const a2 = hubNamespaceKey('https://SRV-A.example.com:443/')
  const b1 = hubNamespaceKey('wss://srv-b.example.com/api/v1/link')
  assert.match(a1, /^remote-[0-9a-f]{16}$/)
  assert.equal(a1, a2, 'same remote origin with ws/https and default port must share namespace')
  assert.notEqual(a1, b1, 'different remote servers must have distinct namespaces')
})

test('createDeviceManager isolates per-hub state dirs and migrates legacy flat files only to the owning hub', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-hub-isolation-'))
  try {
    const userDataDir = join(dir, 'userData')
    const homeDir = join(dir, 'home')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const mgr = createDeviceManager({
      userDataDir,
      homeDir,
      appVersion: '0.1.0',
      platform: process.platform,
      agents: [],
    })
    const baseNodeDir = join(mgr.storage.resolve().home.path, 'node')
    mkdirSync(baseNodeDir, { recursive: true })

    // Simulate legacy flat state owned by Local Mode (`ws://127.0.0.1:47921/api/v1/link`)
    writeFileSync(join(baseNodeDir, 'hub.json'), JSON.stringify({ hubUrl: 'ws://127.0.0.1:47921/api/v1/link' }))
    writeFileSync(join(baseNodeDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{ id: 'ses_local_1' }] }))
    writeFileSync(join(baseNodeDir, 'outbox.jsonl'), '{"local":true}\n')

    const localDir = mgr.hubStateDir('ws://127.0.0.1:51234/api/v1/link')
    const remoteDir = mgr.hubStateDir('wss://prod.example.com/api/v1/link')

    assert.notEqual(localDir, remoteDir)
    assert.ok(existsSync(join(localDir, 'sessions.json')), 'local hub should inherit matching legacy sessions.json')
    assert.ok(existsSync(join(localDir, 'outbox.jsonl')), 'local hub should inherit matching legacy outbox.jsonl')
    assert.equal(existsSync(join(remoteDir, 'sessions.json')), false, 'remote hub must NEVER inherit local sessions.json')
    assert.equal(existsSync(join(remoteDir, 'outbox.jsonl')), false, 'remote hub must NEVER inherit local outbox.jsonl')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('VaultReplica resets stale baseline when hubUrl changes (preventing cross-hub deletions) and reports conflictPaths via onState', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-vault-hub-reset-'))
  const vaultRoot = join(dir, 'vault')
  const stateDir = join(dir, 'state')
  mkdirSync(vaultRoot, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  // Pre-seed a local doc that existed on Server A, AND a conflicting doc on Server B.
  writeFileSync(join(vaultRoot, 'from-server-a.md'), '# Only on A\n')
  writeFileSync(join(vaultRoot, 'shared.md'), '# Local version\n')

  // Write a stale vault-replica.json belonging to Server A where `from-server-a` was in baseline.
  // Without hubUrl mismatch protection, bootstrapping against Server B (which lacks `from-server-a`)
  // would delete `from-server-a.md` from disk!
  writeFileSync(
    join(stateDir, 'vault-replica.json'),
    JSON.stringify({
      hubUrl: 'https://server-a.example.com',
      cursor: 10,
      files: {
        'from-server-a': { revision: 1, body: '# Only on A\n', lang: 'zh' },
      },
      issues: {},
      agentBodies: {},
    }),
  )

  const server = createServer((req, res) => {
    if (req.url === '/api/v1/docs/sync') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        asOfSeq: 5,
        docs: [
          { path: 'shared', revision: 2, body: '# Remote B version\n', lang: 'zh', updatedAt: Date.now() },
        ],
        folders: [],
      }))
      return
    }
    if (req.url === '/api/v1/docs/sync-ticket') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ticket: 'tkt_test_12345678' }))
      return
    }
    if (req.url?.startsWith('/api/v1/docs/stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: subscribed\ndata: {"latestSeq":5}\n\n')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, revisions: [] }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const serverBUrl = `http://127.0.0.1:${port}`

  const states: VaultReplicaStateSummary[] = []
  const replica = new VaultReplica({
    root: vaultRoot,
    stateDir,
    hubUrl: serverBUrl,
    token: () => 'dev_tok_12345678',
    canUpload: () => false, // isolate bootstrap behavior from scan uploads
    onState: (s) => states.push(s),
  })

  try {
    await replica.start()
    // 1. File from Server A MUST NOT be deleted when switching to Server B!
    assert.equal(existsSync(join(vaultRoot, 'from-server-a.md')), true, 'cross-hub baseline must reset instead of deleting files')
    // 2. Conflicting file `shared.md` stays untouched on disk and is reported cleanly in stateSummary + onState!
    assert.equal(readFileSync(join(vaultRoot, 'shared.md'), 'utf8'), '# Local version\n')
    const sum = replica.stateSummary()
    assert.equal(sum.conflicts, 1)
    assert.deepEqual(sum.conflictPaths, ['shared'])
    assert.ok(states.some((s) => s.conflicts === 1 && s.conflictPaths?.includes('shared')))
  } finally {
    await replica.stop()
    await new Promise<void>((r) => server.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})
