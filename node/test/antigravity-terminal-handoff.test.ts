/**
 * Unit and end-to-end tests for Antigravity ("Fork in agy CLI") terminal handoff:
 *  - Atomic export (`antigravity-cli-export.ts`) of `conversations/<id>.db*`, `brain/<id>`, subagent/swarm child
 *    brains, and `annotations/<id>.pbtxt` with symlink rejection and stale sidecar cleanup.
 *  - Safe source cleanup (`cleanupAntigravitySourceFork`) keeping Antigravity Desktop spotless while never touching
 *    the original parent conversation or shared child brain directories.
 *  - End-to-end ACP adapter `prepareTerminalHandoff` (live peer fork while running, idle isolated helper fork,
 *    imported `antigravity-cli` `-32002` fallback, and `-32601` `E_FORK_UNSUPPORTED` mapping).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AdapterSession, AgentAdapter } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { getAcpAgentSpec } from '../src/adapters/acp-dialects.ts'
import {
  buildAntigravityForkTerminalCommand,
  cleanupAntigravitySourceFork,
  detectAntigravityConversationStore,
  exportAntigravityConversationToCliStore,
} from '../src/adapters/antigravity-cli-export.ts'

const require = createRequire(import.meta.url)

function openSqlite(path: string): any {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => any }
  return new mod.DatabaseSync(path)
}

test('exportAntigravityConversationToCliStore copies DB+WAL+brains+annotations atomically, skips symlinks, and cleans stale sidecars', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aa-agy-export-')))
  try {
    const srcStore = join(home, '.gemini', 'antigravity')
    const dstStore = join(home, '.gemini', 'antigravity-cli')
    const convId = 'fork-1111-2222-3333'
    const subId = 'child-sub-1'
    const swarmId = 'child-swarm-2'

    mkdirSync(join(srcStore, 'conversations'), { recursive: true })
    mkdirSync(join(srcStore, 'annotations'), { recursive: true })
    mkdirSync(join(srcStore, 'brain', convId, '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(srcStore, 'brain', convId, '.system_generated', 'subagents'), { recursive: true })
    mkdirSync(join(srcStore, 'brain', convId, '.system_generated', 'swarm'), { recursive: true })
    mkdirSync(join(srcStore, 'brain', subId, '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(srcStore, 'brain', swarmId, '.system_generated', 'logs'), { recursive: true })

    writeFileSync(join(srcStore, 'conversations', `${convId}.db`), 'MAIN-DB-BYTES')
    writeFileSync(join(srcStore, 'conversations', `${convId}.db-wal`), 'WAL-BYTES')
    writeFileSync(join(srcStore, 'annotations', `${convId}.pbtxt`), 'title: "Demo"\n')
    writeFileSync(join(srcStore, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), '{"ok":1}\n')
    writeFileSync(join(srcStore, 'brain', convId, '.system_generated', 'subagents', `${subId}.json`), '{}')
    writeFileSync(join(srcStore, 'brain', convId, '.system_generated', 'swarm', 'members.json'), JSON.stringify({ members: [{ id: swarmId }] }))
    writeFileSync(join(srcStore, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl'), '{"sub":1}\n')
    writeFileSync(join(srcStore, 'brain', swarmId, '.system_generated', 'logs', 'transcript.jsonl'), '{"swarm":1}\n')

    // Symlink inside brain must be skipped during copy
    const secretFile = join(home, 'secret.txt')
    writeFileSync(secretFile, 'TOP-SECRET')
    symlinkSync(secretFile, join(srcStore, 'brain', convId, 'leak-link.txt'))

    // Pre-seed a stale -journal in destination that does not exist in source
    mkdirSync(join(dstStore, 'conversations'), { recursive: true })
    writeFileSync(join(dstStore, 'conversations', `${convId}.db-journal`), 'STALE-JOURNAL')

    const res = await exportAntigravityConversationToCliStore({
      homeDir: home,
      sourceAppDataDir: 'antigravity',
      conversationId: convId,
    })

    assert.equal(res.copied, true)
    assert.equal(res.sameStore, false)
    assert.equal(res.copiedAnnotations, true)
    assert.deepEqual(new Set(res.copiedBrainIds), new Set([convId, subId, swarmId]))

    assert.equal(readFileSync(join(dstStore, 'conversations', `${convId}.db`), 'utf8'), 'MAIN-DB-BYTES')
    assert.equal(readFileSync(join(dstStore, 'conversations', `${convId}.db-wal`), 'utf8'), 'WAL-BYTES')
    assert.equal(existsSync(join(dstStore, 'conversations', `${convId}.db-journal`)), false)
    assert.equal(readFileSync(join(dstStore, 'annotations', `${convId}.pbtxt`), 'utf8'), 'title: "Demo"\n')
    assert.equal(readFileSync(join(dstStore, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8'), '{"ok":1}\n')
    assert.equal(readFileSync(join(dstStore, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8'), '{"sub":1}\n')
    assert.equal(readFileSync(join(dstStore, 'brain', swarmId, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8'), '{"swarm":1}\n')
    assert.equal(existsSync(join(dstStore, 'brain', convId, 'leak-link.txt')), false)

    // No stray .tmp files left behind
    assert.equal(readdirSync(join(dstStore, 'conversations')).some((f) => f.includes('.tmp')), false)

    // Same-store export is a no-op check
    const same = await exportAntigravityConversationToCliStore({
      homeDir: home,
      sourceAppDataDir: 'antigravity-cli',
      conversationId: convId,
    })
    assert.equal(same.copied, false)
    assert.equal(same.sameStore, true)

    // Rejects invalid ids and symlinked destination dirs
    await assert.rejects(
      exportAntigravityConversationToCliStore({ homeDir: home, sourceAppDataDir: 'antigravity', conversationId: '../escape' }),
      /Invalid Antigravity conversation id/,
    )
    const evilTarget = join(home, 'evil-target')
    mkdirSync(evilTarget, { recursive: true })
    symlinkSync(evilTarget, join(home, '.gemini', 'symlink-store'))
    await assert.rejects(
      exportAntigravityConversationToCliStore({
        homeDir: home,
        sourceAppDataDir: 'antigravity',
        conversationId: convId,
        targetAppDataDir: 'symlink-store',
      }),
      /symlink/i,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('cleanupAntigravitySourceFork removes only temp fork in source store and never touches parent, child brains, or antigravity-cli', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aa-agy-clean-')))
  try {
    const srcStore = join(home, '.gemini', 'antigravity')
    const cliStore = join(home, '.gemini', 'antigravity-cli')
    const parentId = 'parent-conv-1'
    const forkId = 'fork-conv-2'
    const childId = 'shared-child-3'

    mkdirSync(join(srcStore, 'conversations'), { recursive: true })
    mkdirSync(join(srcStore, 'annotations'), { recursive: true })
    mkdirSync(join(srcStore, 'brain', parentId), { recursive: true })
    mkdirSync(join(srcStore, 'brain', forkId), { recursive: true })
    mkdirSync(join(srcStore, 'brain', childId), { recursive: true })
    mkdirSync(join(cliStore, 'conversations'), { recursive: true })

    writeFileSync(join(srcStore, 'conversations', `${parentId}.db`), 'PARENT')
    writeFileSync(join(srcStore, 'conversations', `${forkId}.db`), 'FORK')
    writeFileSync(join(srcStore, 'conversations', `${forkId}.db-wal`), 'FORK-WAL')
    writeFileSync(join(srcStore, 'annotations', `${forkId}.pbtxt`), 'ANNOT')
    writeFileSync(join(cliStore, 'conversations', `${forkId}.db`), 'CLI-COPY')

    const sumDb = openSqlite(join(srcStore, 'conversation_summaries.db'))
    sumDb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)`)
    sumDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?)`).run(parentId, 'Parent')
    sumDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?)`).run(forkId, 'Temp Fork')
    sumDb.close()

    // Guard: refusing when conversationId === protectedParentId
    await cleanupAntigravitySourceFork({
      homeDir: home,
      sourceAppDataDir: 'antigravity',
      conversationId: parentId,
      protectedParentId: parentId,
    })
    assert.equal(existsSync(join(srcStore, 'conversations', `${parentId}.db`)), true)

    // Guard: refusing when source === target (antigravity-cli)
    await cleanupAntigravitySourceFork({
      homeDir: home,
      sourceAppDataDir: 'antigravity-cli',
      conversationId: forkId,
      protectedParentId: parentId,
    })
    assert.equal(existsSync(join(cliStore, 'conversations', `${forkId}.db`)), true)

    // Real cleanup of temp fork in Desktop store
    await cleanupAntigravitySourceFork({
      homeDir: home,
      sourceAppDataDir: 'antigravity',
      conversationId: forkId,
      protectedParentId: parentId,
    })
    assert.equal(existsSync(join(srcStore, 'conversations', `${forkId}.db`)), false)
    assert.equal(existsSync(join(srcStore, 'conversations', `${forkId}.db-wal`)), false)
    assert.equal(existsSync(join(srcStore, 'brain', forkId)), false)
    assert.equal(existsSync(join(srcStore, 'annotations', `${forkId}.pbtxt`)), false)
    // Parent, shared child brain, and CLI export stay intact
    assert.equal(existsSync(join(srcStore, 'conversations', `${parentId}.db`)), true)
    assert.equal(existsSync(join(srcStore, 'brain', parentId)), true)
    assert.equal(existsSync(join(srcStore, 'brain', childId)), true)
    assert.equal(existsSync(join(cliStore, 'conversations', `${forkId}.db`)), true)

    const checkDb = openSqlite(join(srcStore, 'conversation_summaries.db'))
    const rows = checkDb.prepare(`SELECT conversation_id FROM conversation_summaries`).all() as Array<{ conversation_id: string }>
    checkDb.close()
    assert.deepEqual(rows.map((r) => r.conversation_id), [parentId])

    assert.equal(await detectAntigravityConversationStore(home, parentId, 'antigravity'), 'antigravity')
    assert.equal(await detectAntigravityConversationStore(home, forkId, 'antigravity'), 'antigravity-cli')
    assert.equal(
      buildAntigravityForkTerminalCommand({ forkRef: forkId, cwd: "/tmp/my's repo" }),
      `cd '/tmp/my'\\''s repo' && agy --conversation 'fork-conv-2'`,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('ACP Antigravity prepareTerminalHandoff forks live & idle sessions, exports to antigravity-cli, cleans source, and falls back on -32002', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-agy-handoff-e2e-')))
  const home = join(root, 'home')
  const workDir = join(root, 'repo')
  mkdirSync(join(home, '.gemini', 'antigravity', 'conversations'), { recursive: true })
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true })
  mkdirSync(workDir, { recursive: true })

  // Fake `agy acp` server that creates real SQLite-like files in whichever `--app-data-dir` it was spawned with.
  const fakeScript = join(root, 'fake-agy.mjs')
  writeFileSync(
    fakeScript,
    `import readline from 'node:readline'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
let appDataDir = 'antigravity-cli'
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--app-data-dir' && args[i + 1]) appDataDir = args[i + 1]
}
const store = join(process.env.HOME, '.gemini', appDataDir)
mkdirSync(join(store, 'conversations'), { recursive: true })
mkdirSync(join(store, 'brain'), { recursive: true })

let seq = 0
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const { id, method, params } = msg
  if (method === 'initialize') {
    const allowFork = process.env.FAKE_FORK_UNSUPPORTED !== '1'
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, load: {}, close: {}, delete: {}, ...(allowFork ? { fork: {} } : {}) },
        },
      },
    })
    return
  }
  if (method === 'session/new') {
    const sid = 'agy-live-' + (++seq)
    writeFileSync(join(store, 'conversations', sid + '.db'), 'LIVE-ORIG-' + sid)
    mkdirSync(join(store, 'brain', sid, '.system_generated', 'logs'), { recursive: true })
    writeFileSync(join(store, 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl'), '{"orig":1}\\n')
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } })
    return
  }
  if (method === 'session/fork') {
    if (process.env.FAKE_FORK_UNSUPPORTED === '1') {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    const srcId = params?.sessionId
    const srcDb = join(store, 'conversations', srcId + '.db')
    if (!existsSync(srcDb)) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found: ' + srcId } })
      return
    }
    const forkId = 'agy-fork-' + appDataDir + '-' + (++seq)
    writeFileSync(join(store, 'conversations', forkId + '.db'), 'FORKED-FROM-' + srcId)
    mkdirSync(join(store, 'brain', forkId, '.system_generated', 'logs'), { recursive: true })
    writeFileSync(join(store, 'brain', forkId, '.system_generated', 'logs', 'transcript.jsonl'), '{"forked":1}\\n')
    send({ jsonrpc: '2.0', id, result: { sessionId: forkId } })
    return
  }
  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'session/delete') {
    const sid = params?.sessionId
    if (sid) {
      rmSync(join(store, 'conversations', sid + '.db'), { force: true })
      rmSync(join(store, 'brain', sid), { recursive: true, force: true })
    }
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id, result: {} })
})
`,
  )

  const agySpec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    {
      command: process.execPath,
      args: [fakeScript, 'acp', '--app-data-dir', 'antigravity'],
      env: { HOME: home },
    },
    {
      dialectId: 'antigravity',
      agentSpec: {
        ...agySpec,
        command: process.execPath,
        args: () => [fakeScript, 'acp', '--app-data-dir', 'antigravity'],
      },
      dialect: agySpec.dialect,
      directSpawn: true,
      idleReclaimMs: 0,
    },
  )

  try {
    assert.equal(typeof adapter.prepareTerminalHandoff, 'function')

    // 1. Live session in `antigravity`: fork on live peer -> export to `antigravity-cli` -> source fork cleaned
    const liveSess = await adapter.open({ sessionId: 'ses_live_1', cwd: workDir, mode: 'full' })
    const liveRef = liveSess.engineRef()!
    assert.ok(liveRef.startsWith('agy-live-'))

    const handoff1 = await adapter.prepareTerminalHandoff!({
      sessionId: 'ses_live_1',
      engineRef: liveRef,
      cwd: workDir,
    })
    assert.equal(handoff1.mode, 'fork')
    assert.ok(handoff1.forkRef && handoff1.forkRef !== liveRef)
    assert.equal(handoff1.command, `cd '${workDir}' && agy --conversation '${handoff1.forkRef}'`)
    // Exported to `~/.gemini/antigravity-cli`
    assert.equal(
      readFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${handoff1.forkRef}.db`), 'utf8'),
      `FORKED-FROM-${liveRef}`,
    )
    assert.equal(
      existsSync(join(home, '.gemini', 'antigravity-cli', 'brain', handoff1.forkRef, '.system_generated', 'logs', 'transcript.jsonl')),
      true,
    )
    // Temporary fork cleaned from `~/.gemini/antigravity`, original parent untouched
    assert.equal(existsSync(join(home, '.gemini', 'antigravity', 'conversations', `${handoff1.forkRef}.db`)), false)
    assert.equal(existsSync(join(home, '.gemini', 'antigravity', 'conversations', `${liveRef}.db`)), true)

    // 2. Imported `antigravity-cli` native session (`-32002` in `antigravity`) falls back to helper on `antigravity-cli`
    const cliOrigId = 'cli-native-777'
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${cliOrigId}.db`), 'CLI-NATIVE-DB')
    const handoff2 = await adapter.prepareTerminalHandoff!({
      sessionId: 'ses_cli_imported',
      engineRef: cliOrigId,
      cwd: workDir,
    })
    assert.equal(handoff2.mode, 'fork')
    assert.ok(handoff2.forkRef && handoff2.forkRef.startsWith('agy-fork-antigravity-cli-'))
    assert.equal(
      readFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${handoff2.forkRef}.db`), 'utf8'),
      `FORKED-FROM-${cliOrigId}`,
    )
    assert.equal(existsSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${cliOrigId}.db`)), true)

    // 3. Idle / closed host path forks via isolated helper and exports to `antigravity-cli`
    await liveSess.close()
    await adapter.dispose?.()
    const handoff3 = await adapter.prepareTerminalHandoff!({
      sessionId: 'ses_live_1',
      engineRef: liveRef,
      cwd: workDir,
    })
    assert.equal(handoff3.mode, 'fork')
    assert.ok(handoff3.forkRef && handoff3.forkRef !== liveRef)
    assert.equal(
      readFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', `${handoff3.forkRef}.db`), 'utf8'),
      `FORKED-FROM-${liveRef}`,
    )
    assert.equal(existsSync(join(home, '.gemini', 'antigravity', 'conversations', `${handoff3.forkRef}.db`)), false)
  } finally {
    await adapter.dispose?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode node.session.prepare_terminal_handoff relays adapter handoff and blocks archived/unsupported/missing engineRef', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-handoff-')))
  const homeDir = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const hub = await FakeHub.start()
  const calls: Array<{ sessionId: string; engineRef: string; cwd?: string }> = []
  let nextRef: string | undefined = 'agy-conv-1'

  const makeAdapter = (withHandoff: boolean): AgentAdapter => ({
    kind: 'acp:antigravity',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'native',
      ask: ['fork'],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
    }),
    dispose: async () => undefined,
    async open(o): Promise<AdapterSession> {
      const ref = nextRef
      const emitter = new DraftEmitter(o.sessionId)
      return {
        sessionId: o.sessionId,
        engineRef: () => ref,
        whenEngineRef: async () => ref,
        state: () => 'running',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
    },
    ...(withHandoff
      ? {
          prepareTerminalHandoff: async (opts) => {
            calls.push({ sessionId: opts.sessionId, engineRef: opts.engineRef, ...(opts.cwd ? { cwd: opts.cwd } : {}) })
            return {
              mode: 'fork' as const,
              forkRef: 'agy-fork-node-1',
              command: `cd '${opts.cwd ?? workspace}' && agy --conversation 'agy-fork-node-1'`,
              label: 'Fork in Antigravity CLI',
            }
          },
        }
      : {}),
  })

  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [
      { id: 'antigravity', name: 'Antigravity', adapter: makeAdapter(true) },
      { id: 'plain', name: 'Plain', adapter: makeAdapter(false) },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('handoff-code-1234')
  await node.link.pair('handoff-code-1234')
  await node.start()
  await waitFor(() => !!hub.conn, 4000, 'node connected')

  try {
    // 1. Live Antigravity session prepares fork handoff
    await hub.call('node.session.open', { sessionId: 'H1', agentId: 'antigravity', mode: 'new', cwd: workspace, writes: false })
    const res = await hub.call('node.session.prepare_terminal_handoff', { sessionId: 'H1' })
    assert.deepEqual(res, {
      mode: 'fork',
      forkRef: 'agy-fork-node-1',
      command: `cd '${workspace}' && agy --conversation 'agy-fork-node-1'`,
      label: 'Fork in Antigravity CLI',
    })
    assert.deepEqual(calls, [{ sessionId: 'H1', engineRef: 'agy-conv-1', cwd: workspace }])

    // 2. Agent without prepareTerminalHandoff returns E_UNSUPPORTED_METHOD
    await hub.call('node.session.open', { sessionId: 'H2', agentId: 'plain', mode: 'new', cwd: workspace, writes: false })
    await assert.rejects(
      hub.call('node.session.prepare_terminal_handoff', { sessionId: 'H2' }),
      (e: { code?: string }) => e.code === 'E_UNSUPPORTED_METHOD',
    )

    // 3. Session without engineRef returns E_NO_ENGINE_REF
    nextRef = undefined
    await hub.call('node.session.open', { sessionId: 'H3', agentId: 'antigravity', mode: 'new', cwd: workspace, writes: false })
    await assert.rejects(
      hub.call('node.session.prepare_terminal_handoff', { sessionId: 'H3' }),
      (e: { code?: string }) => e.code === 'E_NO_ENGINE_REF',
    )

    // 4. Archived session returns E_CONFLICT
    await hub.call('node.session.archive', { sessionId: 'H1' })
    await assert.rejects(
      hub.call('node.session.prepare_terminal_handoff', { sessionId: 'H1' }),
      (e: { code?: string }) => e.code === 'E_CONFLICT',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
