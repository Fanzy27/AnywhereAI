/**
 * Regression suite for permission-revert bugs (`td_UNI5pUOaiuM8vCug`):
 *  1. Restart / disconnect lease release (`releaseStaleLeases`) / `node.session.stop({ releaseLease: true })` /
 *     `node.lease.release` + reopen via `node.subagent.list` or `node.session.send` must NEVER silently downgrade
 *     durable `full` + max native mode (`turbo`, `yolo`, `bypassPermissions`, `danger-full-access`) to `read`/`default`.
 *  2. Legacy `sessions.json` entries missing `permissionMode` (only `modeId: 'turbo'` etc.) infer `full` on restore.
 *  3. Concurrent `node.session.commands` racing ACP `open()` (`session/resume` / `session/load` reporting wire `'default'`
 *     before `applyModeId('turbo')` completes) must NEVER leak `'default'` into `r.meta.modeId` or emit `mode_changed('default')`.
 *  4. `node.session.configure({ modeId: 'turbo', planMode: false })` repairs desynced `(permissionMode, writes, lease)`
 *     even when `r.meta.modeId` is already `'turbo'`.
 *  5. ACP `configure` on an isolated `hands_on` Bot (`permissionMode: 'full'`) applies `turbo`, while a `delegate_only`
 *     Bot blocks escalation and reports its honest mode.
 *  6. Codex reopen with `planMode: false` or `thread/resume` returning `collaborationMode: { mode: 'default' }`
 *     preserves `'danger-full-access'` (never overwrites `modeId` to `'default'`).
 *  7. Claude `adapter.listCommands` borrowing from another open session strips `modeId`/`planMode` so closed sessions
 *     never inherit another session's `'default'`/`'plan'` mode.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import { createAcpAdapter, createClaudeAdapter, createCodexAdapter, getAcpAgentSpec } from '../src/adapters/index.ts'
import type { AdapterSession, AgentAdapter, OpenOptions } from '../src/adapters/types.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const mkTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const stringEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === 'string'))

function makeFakeAgyScript(opts: { setModeDelayMs?: number; supportsLoad?: boolean } = {}): string {
  const delayMs = opts.setModeDelayMs ?? 0
  const supportsLoad = opts.supportsLoad === true
  return `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const MODES = ['default', 'accept-edits', 'auto', 'plan']
let seq = 1
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: ${supportsLoad ? 'true' : 'false'},
          sessionCapabilities: { resume: ${supportsLoad ? 'undefined' : '{}'} },
        },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    const sid = 'agy-conv-' + (seq++)
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        models: { currentModelId: 'gemini-3-pro', availableModels: [{ modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' }] },
        modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) },
      },
    })
    return
  }
  if (msg.method === 'session/resume') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) },
      },
    })
    return
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } },
    })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        modes: { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) },
      },
    })
    return
  }
  if (msg.method === 'session/set_mode') {
    const sid = msg.params.sessionId
    const next = msg.params.modeId
    const reply = () => {
      if (!MODES.includes(next)) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown mode' } })
        return
      }
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: next } },
      })
    }
    if (${delayMs} > 0) setTimeout(reply, ${delayMs})
    else reply()
    return
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`
}

function makeFakeCodexScript(): string {
  return `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let seq = 1
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-app-server/0.118.0' } })
    return
  }
  if (msg.method === 'model/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5.4', name: 'GPT-5.4', isDefault: true }] } })
    return
  }
  if (msg.method === 'skills/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } })
    return
  }
  if (msg.method === 'collaborationMode/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ mode: 'default', name: 'Default' }, { mode: 'plan', name: 'Plan' }] } })
    return
  }
  if (msg.method === 'permissionProfile/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          { id: 'read-only', sandbox: 'read-only', approvalPolicy: 'on-request' },
          { id: 'workspace-write', sandbox: 'workspace-write', approvalPolicy: 'on-request' },
          { id: 'danger-full-access', sandbox: 'danger-full-access', approvalPolicy: 'never' },
        ],
      },
    })
    return
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_' + (seq++) } } })
    return
  }
  if (msg.method === 'thread/resume') {
    // Real Codex app-server returns collaborationMode: { mode: 'default' } for non-plan threads even in danger-full-access!
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: msg.params.threadId },
        model: 'gpt-5.4',
        collaborationMode: { mode: 'default' },
      },
    })
    return
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`
}

test('restart, releaseStaleLeases, stop(releaseLease), and legacy sessions.json preserve full/turbo/yolo/bypassPermissions/danger-full-access across all agents', async () => {
  const root = mkTmp('aa-perm-persist-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const fakeAgyScript = join(root, 'fake-agy.mjs')
  writeFileSync(fakeAgyScript, makeFakeAgyScript(), 'utf8')
  chmodSync(fakeAgyScript, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  const makeAgyAdapter = () => createAcpAdapter(
    { command: process.execPath, args: [fakeAgyScript] },
    { dialectId: 'antigravity', agentSpec: agySpec, directSpawn: true, idleReclaimMs: 0, dialect: agySpec.dialect },
  )

  const openModesByAgent = new Map<string, Array<{ mode?: string; modeId?: string }>>()
  const makeRecordingStub = (kind: string, maxModeId: string): AgentAdapter => ({
    kind,
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
      withdraw: false, discover: false, resume: true, subagents: true,
    }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      const list = openModesByAgent.get(kind) ?? []
      list.push({ mode: opts.mode, modeId: opts.modeId })
      openModesByAgent.set(kind, list)
      let closed = false
      const effectiveModeId = opts.mode === 'read' ? 'default' : (opts.modeId ?? maxModeId)
      return {
        sessionId: opts.sessionId,
        engineRef: () => `${kind}-eng-1`,
        whenEngineRef: async () => `${kind}-eng-1`,
        state: () => (closed ? 'closed' : 'idle'),
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: () => () => {},
        prompt: async () => {},
        cancel: async () => {},
        answer: async () => false,
        listCommands: async () => ({ commands: [], modeId: effectiveModeId, planMode: false, source: 'runtime' }),
        listSubagents: async () => ({ supported: true, subagents: [] }),
        close: async () => { closed = true },
      }
    },
    dispose: async () => {},
  })

  const hub = await FakeHub.start()
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const tokenStore = fileTokenStore(join(stateDir, 'token.json'))

  const makeNode = () => new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations,
    homeDir,
    store: tokenStore,
    device: { name: 'PermTest', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
    agents: [
      { id: 'antigravity', kind: 'cli', adapter: makeAgyAdapter() },
      { id: 'claude', kind: 'cli', adapter: makeRecordingStub('claude', 'bypassPermissions') },
      { id: 'codex', kind: 'cli', adapter: makeRecordingStub('codex', 'danger-full-access') },
      { id: 'cursor', kind: 'cli', adapter: makeRecordingStub('acp:cursor', 'yolo') },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })

  let node1: DeviceNode | undefined
  let node2: DeviceNode | undefined
  let node3: DeviceNode | undefined
  try {
    hub.pairCodes.add('pair-perm-1')
    node1 = makeNode()
    await node1.link.pair('pair-perm-1')
    await node1.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'node1 hello')

    // 1. Open all 4 agents in max permission mode
    const cases = [
      { sid: 'ses_agy', agentId: 'antigravity', modeId: 'turbo' },
      { sid: 'ses_claude', agentId: 'claude', modeId: 'bypassPermissions' },
      { sid: 'ses_codex', agentId: 'codex', modeId: 'danger-full-access' },
      { sid: 'ses_cursor', agentId: 'cursor', modeId: 'yolo' },
    ] as const

    for (const c of cases) {
      const opened = await hub.call('node.session.open', {
        sessionId: c.sid,
        agentId: c.agentId,
        mode: 'new',
        cwd: work,
        writes: true,
        permissionMode: 'full',
        modeId: c.modeId,
        planMode: false,
      })
      assert.equal(opened.session.permissionMode, 'full', `${c.agentId} opened permissionMode`)
      assert.equal(opened.session.modeId, c.modeId, `${c.agentId} opened modeId`)
      assert.equal(opened.session.writes, true, `${c.agentId} opened writes`)
    }

    // 2. Simulate 30-min disconnect/sleep lease expiry -> writes becomes false while permissionMode/modeId stay intact
    const released = node1.releaseStaleLeases()
    assert.ok(released >= 4, 'releaseStaleLeases should release idle leases')
    for (const c of cases) {
      assert.equal(node1.sessionMeta(c.sid)?.writes, false)
      assert.equal(node1.sessionMeta(c.sid)?.permissionMode, 'full')
      assert.equal(node1.sessionMeta(c.sid)?.modeId, c.modeId)
    }

    // 3. Full DeviceNode restart (loads persisted sessions.json with writes: false, permissionMode: 'full', modeId: 'turbo' etc.)
    await node1.stop()
    node1 = undefined
    openModesByAgent.clear()

    node2 = makeNode()
    await node2.start()
    await waitFor(() => hub.hellos.length === 2, 5_000, 'node2 hello')

    // 4. Clicking each session in UI triggers passive `node.subagent.list` -> `doEnsureOpen(r)`
    for (const c of cases) {
      await hub.call('node.subagent.list', { sessionId: c.sid })
      const meta = node2.sessionMeta(c.sid)
      assert.equal(meta?.permissionMode, 'full', `${c.agentId} must stay full after restart + subagent.list reopen`)
      assert.equal(meta?.modeId, c.modeId, `${c.agentId} must stay ${c.modeId} (never default) after restart + subagent.list reopen`)
      assert.equal(meta?.writes, true, `${c.agentId} must re-acquire write lease on reopen`)
      assert.ok(node2.leases.get(work, c.sid), `${c.agentId} lease must be restored`)
    }
    assert.deepEqual(openModesByAgent.get('claude'), [{ mode: 'full', modeId: 'bypassPermissions' }])
    assert.deepEqual(openModesByAgent.get('codex'), [{ mode: 'full', modeId: 'danger-full-access' }])
    assert.deepEqual(openModesByAgent.get('acp:cursor'), [{ mode: 'full', modeId: 'yolo' }])

    // 5. Clicking Stop (`node.session.stop` with `releaseLease: true`) + restart + reopen ALSO preserves full/turbo!
    await hub.call('node.session.stop', { sessionId: 'ses_agy', dropQueue: true, releaseLease: true })
    assert.equal(node2.sessionMeta('ses_agy')?.writes, false)
    assert.equal(node2.sessionMeta('ses_agy')?.permissionMode, 'full')
    assert.equal(node2.sessionMeta('ses_agy')?.modeId, 'turbo')

    await node2.stop()
    node2 = undefined

    // Also test legacy sessions.json entry missing `permissionMode` (only `modeId: 'turbo'` + `writes: false`)
    writeFileSync(
      join(stateDir, 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'ses_agy_legacy',
            agentId: 'antigravity',
            cwd: work,
            engineRef: 'agy-conv-legacy-1',
            title: 'Legacy Turbo',
            titleSource: 'user',
            writes: false,
            modeId: 'turbo',
            planMode: false,
            state: 'idle',
            startedBy: 'you',
            lastAt: Date.now(),
          },
        ],
      }),
    )

    node3 = makeNode()
    await node3.start()
    await waitFor(() => hub.hellos.length === 3, 5_000, 'node3 hello')

    assert.equal(node3.sessionMeta('ses_agy_legacy')?.permissionMode, 'full', 'legacy sessions.json with modeId=turbo must infer permissionMode=full')
    await hub.call('node.subagent.list', { sessionId: 'ses_agy_legacy' })
    assert.equal(node3.sessionMeta('ses_agy_legacy')?.permissionMode, 'full')
    assert.equal(node3.sessionMeta('ses_agy_legacy')?.modeId, 'turbo')
    assert.equal(node3.sessionMeta('ses_agy_legacy')?.writes, true)
  } finally {
    await node1?.stop().catch(() => undefined)
    await node2?.stop().catch(() => undefined)
    await node3?.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('ACP open() racing concurrent node.session.commands (and session/load replay) never leaks default over turbo', async () => {
  const root = mkTmp('aa-acp-cmd-race-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })

  // Slow set_mode (180ms) + session/load replaying current_mode_update('default')
  const slowAgyScript = join(root, 'fake-agy-slow.mjs')
  writeFileSync(slowAgyScript, makeFakeAgyScript({ setModeDelayMs: 180, supportsLoad: true }), 'utf8')
  chmodSync(slowAgyScript, 0o755)
  const agySpec = getAcpAgentSpec('antigravity')!
  const makeSlowAdapter = () => createAcpAdapter(
    { command: process.execPath, args: [slowAgyScript] },
    { dialectId: 'antigravity', agentSpec: agySpec, directSpawn: true, idleReclaimMs: 0, dialect: agySpec.dialect },
  )

  const hub = await FakeHub.start()
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const tokenStore = fileTokenStore(join(stateDir, 'token.json'))

  let node1: DeviceNode | undefined
  let node2: DeviceNode | undefined
  try {
    hub.pairCodes.add('pair-race-1')
    node1 = new DeviceNode({
      hubUrl: hub.url, stateDir, locations, homeDir, store: tokenStore,
      device: { name: 'RaceTest', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
      agents: [{ id: 'antigravity', kind: 'cli', adapter: makeSlowAdapter() }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    await node1.link.pair('pair-race-1')
    await node1.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'node1 hello')

    const opened = await hub.call('node.session.open', {
      sessionId: 'ses_race',
      agentId: 'antigravity',
      mode: 'new',
      cwd: work,
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
      planMode: false,
    })
    assert.equal(opened.session.modeId, 'turbo')
    await node1.stop()
    node1 = undefined

    // Restart: session is persisted with full/turbo and closed in memory
    node2 = new DeviceNode({
      hubUrl: hub.url, stateDir, locations, homeDir, store: tokenStore,
      device: { name: 'RaceTest', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
      agents: [{ id: 'antigravity', kind: 'cli', adapter: makeSlowAdapter() }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    await node2.start()
    await waitFor(() => hub.hellos.length === 2, 5_000, 'node2 hello')
    hub.events.clear()

    // Revisit session: fire subagent.list (triggers slow acp.open) AND session.commands concurrently!
    const reopenPromise = hub.call('node.subagent.list', { sessionId: 'ses_race' })
    await sleep(40) // lands squarely while session/load finished with 'default' and set_mode('accept-edits') is mid-flight!
    const cmdRes = await hub.call('node.session.commands', { sessionId: 'ses_race' })
    await reopenPromise

    assert.equal(cmdRes.modeId, 'turbo', 'concurrent node.session.commands during ACP open() must NOT return transient wire default')
    assert.equal(node2.sessionMeta('ses_race')?.modeId, 'turbo', 'r.meta.modeId must stay turbo')
    assert.equal(node2.sessionMeta('ses_race')?.permissionMode, 'full', 'r.meta.permissionMode must stay full')

    // Ensure no spurious mode_changed('default') was emitted during session/load reopen
    const defaultEvents = hub.eventsOf('ses_race').filter(
      (e) => e.draft.kind === 'mode_changed' && (e.draft as { modeId?: string }).modeId === 'default',
    )
    assert.equal(defaultEvents.length, 0, `expected zero mode_changed(default) events on turbo reopen, got ${JSON.stringify(defaultEvents)}`)
  } finally {
    await node1?.stop().catch(() => undefined)
    await node2?.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('node.session.configure repairs desynced (modeId=turbo, writes=false/read) and ACP Bot configure honors hands_on vs delegate_only', async () => {
  const root = mkTmp('aa-cfg-repair-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const fakeAgyScript = join(root, 'fake-agy.mjs')
  writeFileSync(fakeAgyScript, makeFakeAgyScript(), 'utf8')
  chmodSync(fakeAgyScript, 0o755)
  const agySpec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgyScript] },
    { dialectId: 'antigravity', agentSpec: agySpec, directSpawn: true, idleReclaimMs: 0, dialect: agySpec.dialect },
  )

  // Pre-seed desynced persisted session (modeId already 'turbo', yet permissionMode='read', writes=false)
  writeFileSync(
    join(stateDir, 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: [
        {
          id: 'ses_desync',
          agentId: 'antigravity',
          cwd: work,
          engineRef: 'agy-conv-desync-1',
          title: 'Desynced',
          titleSource: 'user',
          writes: false,
          permissionMode: 'read',
          modeId: 'turbo',
          planMode: false,
          state: 'idle',
          startedBy: 'you',
          lastAt: Date.now(),
        },
      ],
    }),
  )

  const hub = await FakeHub.start()
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'CfgRepair', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
    agents: [{ id: 'antigravity', kind: 'cli', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  try {
    hub.pairCodes.add('pair-cfg-1')
    await node.link.pair('pair-cfg-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'hello')

    // 1. Re-selecting modeId='turbo' without permissionMode must NOT no-op: repairs permissionMode='full', writes=true, lease!
    const repaired = await hub.call('node.session.configure', {
      sessionId: 'ses_desync',
      modeId: 'turbo',
      planMode: false,
    })
    assert.equal(repaired.session.modeId, 'turbo')
    assert.equal(repaired.session.permissionMode, 'full')
    assert.equal(repaired.session.writes, true)
    assert.ok(node.leases.get(work, 'ses_desync'), 'write lease must be acquired on repair')

    // 2. ACP isolated Bot sessions: hands_on Bot allows modeId='turbo' within ceiling; delegate_only blocks it
    const makeBotRuntime = (
      botId: string,
      botKind: 'project' | 'chief',
      permissionMode: 'read' | 'write' | 'full',
      executionStance: 'hands_on' | 'delegate_only',
    ) => ({
      botId,
      botKind,
      executorEngine: 'antigravity' as const,
      botToken: `tok_${botId}_12345678`,
      rootDir: join(stateDir, botId),
      homeDir: join(stateDir, botId, 'home'),
      configDir: join(stateDir, botId, 'cfg'),
      workspaceDir: work,
      isolatedEnv: stringEnv(),
      mcpUrl: 'http://127.0.0.1:1/mcp',
      memoryMcpUrl: 'http://127.0.0.1:1/mem',
      mcpConfigPath: join(stateDir, `${botId}-mcp.json`),
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      externalMcpServers: [],
      expectedTools: [],
      expectedMemoryTools: [],
      isolated: true as const,
      strictMcp: true as const,
      permissionMode,
      permissionModeId: 'default',
      executionStance,
    })

    const botHandsOn = await adapter.open({
      sessionId: 'bot_hands_on',
      cwd: work,
      mode: 'full',
      modeId: 'default',
      botRuntime: makeBotRuntime('bot_h1', 'project', 'full', 'hands_on'),
    })
    const cfgHandsOn = (await adapter.configure!({ sessionId: 'bot_hands_on', modeId: 'turbo', planMode: false })) as {
      hotSwitched?: boolean; modeId?: string; blocked?: boolean
    }
    assert.equal(cfgHandsOn.hotSwitched, true)
    assert.equal(cfgHandsOn.blocked, undefined)
    assert.equal(cfgHandsOn.modeId, 'turbo', 'hands_on ACP Bot with permissionMode=full should allow switching to turbo')
    await botHandsOn.close()

    const botDelegate = await adapter.open({
      sessionId: 'bot_delegate',
      cwd: work,
      mode: 'read',
      modeId: 'default',
      botRuntime: makeBotRuntime('bot_d1', 'chief', 'full', 'delegate_only'),
    })
    await assert.rejects(
      () => adapter.configure!({ sessionId: 'bot_delegate', modeId: 'turbo', planMode: false }),
      /E_FORBIDDEN/,
      'delegate_only ACP Bot must reject escalation to turbo with E_FORBIDDEN',
    )
    await botDelegate.close()

    const botWriteCapped = await adapter.open({
      sessionId: 'bot_write_capped',
      cwd: work,
      mode: 'write',
      modeId: 'default',
      botRuntime: makeBotRuntime('bot_w1', 'project', 'write', 'hands_on'),
    })
    const cfgWriteCapped = (await adapter.configure!({ sessionId: 'bot_write_capped', modeId: 'turbo', planMode: false })) as {
      hotSwitched?: boolean; modeId?: string; blocked?: boolean
    }
    assert.equal(cfgWriteCapped.blocked, true, 'hands_on ACP Bot capped at permissionMode=write must block escalation to turbo')
    assert.equal(cfgWriteCapped.modeId, 'default')
    await botWriteCapped.close()
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex reopen with planMode=false or resumed collaborationMode=default preserves danger-full-access', async () => {
  const root = mkTmp('aa-codex-perm-reopen-')
  const script = join(root, 'fake-codex.mjs')
  writeFileSync(script, makeFakeCodexScript(), 'utf8')
  chmodSync(script, 0o755)
  const adapter = createCodexAdapter({ command: process.execPath, args: [script] })
  try {
    // 1. Reopen with mode='full', planMode=false, modeId=undefined -> must resolve danger-full-access, NOT 'default'
    const s1 = await adapter.open({
      sessionId: 'codex_reopen_1',
      cwd: root,
      engineRef: 'thr_existing_1',
      mode: 'full',
      planMode: false,
    })
    const cmds1 = await s1.listCommands!()
    assert.equal(cmds1.modeId, 'danger-full-access', 'Codex reopen with mode=full & planMode=false must report danger-full-access')
    assert.equal(cmds1.planMode, false)
    await s1.close()

    // 2. Reopen with mode='full', planMode=undefined, modeId=undefined while thread/resume returns collaborationMode={ mode: 'default' }
    const s2 = await adapter.open({
      sessionId: 'codex_reopen_2',
      cwd: root,
      engineRef: 'thr_existing_2',
      mode: 'full',
    })
    const cmds2 = await s2.listCommands!()
    assert.equal(cmds2.modeId, 'danger-full-access', 'Codex thread/resume collaborationMode=default must not clobber danger-full-access')
    assert.equal(cmds2.planMode, false)
    await s2.close()
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude adapter.listCommands does not leak another open session modeId/planMode onto a closed session', async () => {
  const root = mkTmp('aa-claude-cmd-leak-')
  const fakeClaude = join(root, 'fake-claude.mjs')
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('2.1.60'); process.exit(0) }
if (process.argv.includes('--help')) { console.log('--allow-dangerously-skip-permissions --permission-mode'); process.exit(0) }
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
send({ type: 'system', subtype: 'init', session_id: 'cl-open-1', permissionMode: 'default', slash_commands: ['help'] })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeClaude, 0o755)
  const adapter = createClaudeAdapter(
    { command: fakeClaude },
    { claudeRoot: join(root, '.claude'), transport: 'stream-json' },
  )
  try {
    // Open session A in 'default' mode
    const sA = await adapter.open({
      sessionId: 'ses_claude_A',
      cwd: root,
      mode: 'write',
      modeId: 'default',
    })
    await sleep(60)
    const ownCmds = await adapter.listCommands!({ sessionId: 'ses_claude_A' })
    assert.equal(ownCmds.modeId, 'default')

    // Query commands for closed session B (no cwd) -> borrows commands from A, MUST NOT leak A's modeId or planMode!
    const borrowedCmds = await adapter.listCommands!({ sessionId: 'ses_claude_B_closed' })
    assert.equal(borrowedCmds.modeId, undefined, 'borrowed listCommands for another session must not leak modeId')
    assert.equal(borrowedCmds.planMode, undefined, 'borrowed listCommands for another session must not leak planMode')

    await sA.close()
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('adversarial security: Bot ceiling enforcement, read-only lock null/default bypasses, and legacy/explicit read-only never escalate', async () => {
  const root = mkTmp('aa-adv-sec-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })

  const fakeAgyScript = join(root, 'fake-agy.mjs')
  writeFileSync(fakeAgyScript, makeFakeAgyScript(), 'utf8')
  chmodSync(fakeAgyScript, 0o755)
  const agySpec = getAcpAgentSpec('antigravity')!
  const agyAdapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgyScript] },
    { dialectId: 'antigravity', agentSpec: agySpec, directSpawn: true, idleReclaimMs: 0, dialect: agySpec.dialect },
  )

  const fakeCursorScript = join(root, 'fake-cursor.mjs')
  writeFileSync(
    fakeCursorScript,
    makeFakeAgyScript().replace("['default', 'accept-edits', 'auto', 'plan']", "['ask', 'plan', 'agent']"),
    'utf8',
  )
  chmodSync(fakeCursorScript, 0o755)
  const cursorSpec = getAcpAgentSpec('cursor')!
  const cursorAdapter = createAcpAdapter(
    { command: process.execPath, args: [fakeCursorScript] },
    { dialectId: 'cursor', agentSpec: cursorSpec, directSpawn: true, idleReclaimMs: 0, dialect: cursorSpec.dialect },
  )

  const makeBotRuntime = (
    botId: string,
    permissionMode: 'read' | 'write' | 'full',
    executionStance: 'hands_on' | 'delegate_only',
    permissionModeId = 'default',
  ) => ({
    botId,
    botKind: (executionStance === 'delegate_only' ? 'chief' : 'project') as 'chief' | 'project',
    executorEngine: 'antigravity' as const,
    botToken: `tok_${botId}_12345678`,
    rootDir: join(stateDir, botId),
    homeDir: join(stateDir, botId, 'home'),
    configDir: join(stateDir, botId, 'cfg'),
    workspaceDir: work,
    isolatedEnv: stringEnv(),
    mcpUrl: 'http://127.0.0.1:1/mcp',
    memoryMcpUrl: 'http://127.0.0.1:1/mem',
    mcpConfigPath: join(stateDir, `${botId}-mcp.json`),
    allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
    externalMcpServers: [],
    expectedTools: [],
    expectedMemoryTools: [],
    isolated: true as const,
    strictMcp: true as const,
    permissionMode,
    permissionModeId,
    executionStance,
  })

  // Pre-seed legacy read-only Claude session (`writes: false`, no `permissionMode`, `modeId: 'default'`)
  // AND explicit `permissionMode: 'read'` session with dirty `modeId: 'turbo'`
  writeFileSync(
    join(stateDir, 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: [
        {
          id: 'ses_legacy_claude_ro',
          agentId: 'claude',
          cwd: work,
          engineRef: 'cl-ro-1',
          title: 'Legacy RO',
          titleSource: 'user',
          writes: false,
          modeId: 'default',
          state: 'idle',
          startedBy: 'you',
          lastAt: Date.now(),
        },
        {
          id: 'ses_explicit_ro_dirty_turbo',
          agentId: 'antigravity',
          cwd: work,
          engineRef: 'agy-ro-dirty-1',
          title: 'Explicit RO Dirty Turbo',
          titleSource: 'user',
          writes: false,
          permissionMode: 'read',
          modeId: 'turbo',
          state: 'idle',
          startedBy: 'you',
          lastAt: Date.now(),
        },
      ],
    }),
  )

  const claudeOpenCalls: Array<{ mode?: string; modeId?: string }> = []
  const claudeStub: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
      withdraw: false, discover: false, resume: true, subagents: true,
    }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      claudeOpenCalls.push({ mode: opts.mode, modeId: opts.modeId })
      return {
        sessionId: opts.sessionId,
        engineRef: () => 'cl-ro-1',
        whenEngineRef: async () => 'cl-ro-1',
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: () => () => {},
        prompt: async () => {},
        cancel: async () => {},
        answer: async () => false,
        listCommands: async () => ({ commands: [], modeId: opts.mode === 'read' ? 'plan' : 'default', planMode: opts.mode === 'read', source: 'runtime' }),
        listSubagents: async () => ({ supported: true, subagents: [] }),
        close: async () => {},
      }
    },
    dispose: async () => {},
  }

  const hub = await FakeHub.start()
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'AdvSec', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
    agents: [
      { id: 'antigravity', kind: 'cli', adapter: agyAdapter },
      { id: 'cursor', kind: 'cli', adapter: cursorAdapter },
      { id: 'claude', kind: 'cli', adapter: claudeStub },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })
  try {
    hub.pairCodes.add('pair-adv-sec')
    await node.link.pair('pair-adv-sec')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'hello')

    // 1. Legacy read-only Claude session (`writes: false`, no `permissionMode`, `modeId: 'default'`) MUST stay `read` (never promote to `write`)!
    assert.equal(node.sessionMeta('ses_legacy_claude_ro')?.permissionMode, 'read')
    assert.equal(node.sessionMeta('ses_legacy_claude_ro')?.writes, false)
    await hub.call('node.subagent.list', { sessionId: 'ses_legacy_claude_ro' })
    assert.equal(claudeOpenCalls[0]?.mode, 'read', 'legacy read-only session with modeId=default must open read-only')
    assert.equal(node.leases.get(work, 'ses_legacy_claude_ro'), undefined, 'legacy read-only session must not acquire write lease')

    // 2. Explicit `permissionMode: 'read'` with dirty `modeId: 'turbo'` MUST open read-only (`exceedsRequestedTier` blocks turbo)!
    assert.equal(node.sessionMeta('ses_explicit_ro_dirty_turbo')?.permissionMode, 'read')
    await hub.call('node.subagent.list', { sessionId: 'ses_explicit_ro_dirty_turbo' })
    assert.equal(node.sessionMeta('ses_explicit_ro_dirty_turbo')?.permissionMode, 'read')
    assert.equal(node.sessionMeta('ses_explicit_ro_dirty_turbo')?.writes, false)
    assert.equal(node.sessionMeta('ses_explicit_ro_dirty_turbo')?.modeId, 'default', 'exceedsRequestedTier must clamp dirty turbo to read default')
    assert.equal(node.leases.get(work, 'ses_explicit_ro_dirty_turbo'), undefined)

    // 3. ACP Bot ceiling: `hands_on` Bot capped at `write` MUST reject `permissionMode: 'full'` (with or without `modeId: 'turbo'`)!
    const writeBot = await agyAdapter.open({
      sessionId: 'bot_write_ceil',
      cwd: work,
      mode: 'write',
      modeId: 'default',
      botRuntime: makeBotRuntime('bot_wc', 'write', 'hands_on', 'default'),
    })
    await assert.rejects(
      () => agyAdapter.configure!({ sessionId: 'bot_write_ceil', permissionMode: 'full', modeId: 'turbo' }),
      /E_FORBIDDEN/,
      'write-capped hands_on Bot must reject permissionMode=full escalation',
    )
    const afterAttempt = await writeBot.listCommands!()
    assert.equal(afterAttempt.modeId, 'default', 'blocked escalation must not mutate Bot modeId')
    await writeBot.close()

    // 4. Read-only locked Bot MUST reject `modeId: null`, `modeId: ''`, AND non-read `'default'` on Cursor!
    const roAgyBot = await agyAdapter.open({
      sessionId: 'bot_ro_null',
      cwd: work,
      mode: 'read',
      modeId: 'plan',
      botRuntime: makeBotRuntime('bot_ron', 'full', 'delegate_only', 'default'),
    })
    await assert.rejects(() => agyAdapter.configure!({ sessionId: 'bot_ro_null', modeId: null }), /E_FORBIDDEN/)
    await assert.rejects(() => agyAdapter.configure!({ sessionId: 'bot_ro_null', modeId: '' }), /E_FORBIDDEN/)
    await roAgyBot.close()

    const roCursorBot = await cursorAdapter.open({
      sessionId: 'bot_ro_cursor',
      cwd: work,
      mode: 'read',
      modeId: 'plan',
      botRuntime: makeBotRuntime('bot_roc', 'full', 'delegate_only', 'plan'),
    })
    await assert.rejects(() => cursorAdapter.configure!({ sessionId: 'bot_ro_cursor', modeId: 'default' }), /E_FORBIDDEN/, 'Cursor read-only locked Bot must reject non-read modeId=default')
    await assert.rejects(() => cursorAdapter.configure!({ sessionId: 'bot_ro_cursor', modeId: 'yolo' }), /E_FORBIDDEN/)
    await roCursorBot.close()

    // 5. DeviceNode `node.session.configure` on a CLOSED `delegate_only` Bot must reject with E_FORBIDDEN (never reopen/take lease)!
    await hub.call('node.session.open', {
      sessionId: 'ses_bot_del_closed',
      agentId: 'antigravity',
      mode: 'new',
      cwd: work,
      writes: false,
      permissionMode: 'read',
      modeId: 'default',
      botRuntime: {
        botId: 'bot_dc',
        botKind: 'chief',
        executorEngine: 'antigravity',
        botToken: 'tok_bot_dc_12345678',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_dc/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
        permissionModeId: 'default',
        executionStance: 'delegate_only',
      },
    })
    // Close underlying adapter session to simulate idle close before configure
    await agyAdapter.dispose?.()
    await assert.rejects(
      () => hub.call('node.session.configure', { sessionId: 'ses_bot_del_closed', permissionMode: 'full', modeId: 'turbo', planMode: false }),
      (e: any) => e?.code === 'E_FORBIDDEN',
      'closed delegate_only Bot must reject escalation via node.session.configure',
    )
    assert.equal(node.leases.get(work, 'ses_bot_del_closed'), undefined, 'rejected Bot configure must never take a user write lease')
  } finally {
    await node.stop()
    await agyAdapter.dispose?.()
    await cursorAdapter.dispose?.()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('adversarial concurrency & lease conflict: fail-closed lease conflict preserves durable full/turbo, open failure rolls back lease, and configure racing slow open applies turbo', async () => {
  const root = mkTmp('aa-adv-race-')
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })

  // Fake ACP agent that ALSO sends a delayed current_mode_update('default') right after session/resume while set_mode is in flight!
  const raceScript = join(root, 'fake-agy-late-update.mjs')
  writeFileSync(
    raceScript,
    makeFakeAgyScript({ setModeDelayMs: 140, supportsLoad: false }).replace(
      "if (msg.method === 'session/resume') {",
      `if (msg.method === 'session/resume') {
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } } })
    }, 30)`,
    ),
    'utf8',
  )
  chmodSync(raceScript, 0o755)
  const agySpec = getAcpAgentSpec('antigravity')!
  const makeAdapter = () => createAcpAdapter(
    { command: process.execPath, args: [raceScript] },
    { dialectId: 'antigravity', agentSpec: agySpec, directSpawn: true, idleReclaimMs: 0, dialect: agySpec.dialect },
  )

  const hub = await FakeHub.start()
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
  const tokenStore = fileTokenStore(join(stateDir, 'token.json'))

  let node1: DeviceNode | undefined
  let node2: DeviceNode | undefined
  try {
    hub.pairCodes.add('pair-adv-race')
    node1 = new DeviceNode({
      hubUrl: hub.url, stateDir, locations, homeDir, store: tokenStore,
      device: { name: 'AdvRace', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
      agents: [{ id: 'antigravity', kind: 'cli', adapter: makeAdapter() }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    await node1.link.pair('pair-adv-race')
    await node1.start()
    await waitFor(() => hub.hellos.length === 1, 5_000, 'node1 hello')

    // Seed two sessions: one full/turbo (for lease conflict + late update tests), one read/default (for configure-vs-open race)
    await hub.call('node.session.open', {
      sessionId: 'ses_conflict',
      agentId: 'antigravity',
      mode: 'new',
      cwd: work,
      writes: true,
      permissionMode: 'full',
      modeId: 'turbo',
      planMode: false,
    })
    await hub.call('node.session.open', {
      sessionId: 'ses_cfg_race',
      agentId: 'antigravity',
      mode: 'new',
      cwd: work,
      writes: false,
      permissionMode: 'read',
      modeId: 'default',
      planMode: false,
    })
    node1.releaseStaleLeases()
    await node1.stop()
    node1 = undefined

    node2 = new DeviceNode({
      hubUrl: hub.url, stateDir, locations, homeDir, store: tokenStore,
      device: { name: 'AdvRace', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
      agents: [{ id: 'antigravity', kind: 'cli', adapter: makeAdapter() }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    await node2.start()
    await waitFor(() => hub.hellos.length === 2, 5_000, 'node2 hello')
    hub.events.clear()

    // 1. Simulate genuine lease conflict on `ses_conflict` reopen -> must fail closed (`writes: false`)
    //    AND preserve durable `permissionMode: 'full'` / `modeId: 'turbo'` (never permanently clobber to read/default)!
    const origAcquire = node2.leases.acquire.bind(node2.leases)
    let failLeaseForConflict = true
    node2.leases.acquire = ((cwd: string, sid: string, ttlMs?: number) => {
      if (failLeaseForConflict && sid === 'ses_conflict') {
        throw new Error('E_WRITE_LEASE_TAKEN: held by another writer')
      }
      return origAcquire(cwd, sid, ttlMs)
    }) as typeof node2.leases.acquire

    await hub.call('node.subagent.list', { sessionId: 'ses_conflict' })
    assert.equal(node2.sessionMeta('ses_conflict')?.writes, false, 'lease conflict must stay fail-closed (writes=false)')
    assert.equal(node2.sessionMeta('ses_conflict')?.permissionMode, 'full', 'lease conflict must not permanently downgrade permissionMode to read')
    assert.equal(node2.sessionMeta('ses_conflict')?.modeId, 'turbo', 'lease conflict must not permanently downgrade modeId to default')
    const conflictNotice = hub.eventsOf('ses_conflict').find((e) => e.draft.kind === 'notice' && (e.draft as { code?: string }).code === 'E_LEASE_CONFLICT')
    assert.ok(conflictNotice, 'expected E_LEASE_CONFLICT notice on fail-closed read-only fallback')
    // Subsequent `node.session.commands` during fallback must also NOT overwrite durable `modeId: 'turbo'`!
    const cmdDuringFallback = await hub.call('node.session.commands', { sessionId: 'ses_conflict' })
    assert.equal(cmdDuringFallback.modeId, 'turbo')
    assert.equal(node2.sessionMeta('ses_conflict')?.modeId, 'turbo')

    // Once conflict clears, explicit configure repairs lease + writes + live runtime back to full/turbo!
    failLeaseForConflict = false
    const repaired = await hub.call('node.session.configure', { sessionId: 'ses_conflict', modeId: 'turbo', planMode: false })
    assert.equal(repaired.session.writes, true)
    assert.equal(repaired.session.permissionMode, 'full')
    assert.equal(repaired.session.modeId, 'turbo')
    assert.ok(node2.leases.get(work, 'ses_conflict'))

    // 2. Concurrent `node.session.configure({ modeId: 'turbo' })` racing slow passive `node.subagent.list` on `ses_cfg_race`
    //    must wait for in-flight open instead of joining stale open promise and dropping turbo!
    const openPromise = hub.call('node.subagent.list', { sessionId: 'ses_cfg_race' })
    await sleep(30) // lands squarely while acp.open() is in flight with s.initializing === true
    const cfgRes = await hub.call('node.session.configure', {
      sessionId: 'ses_cfg_race',
      modeId: 'turbo',
      planMode: false,
    })
    await openPromise
    assert.equal(cfgRes.session.modeId, 'turbo', 'configure racing in-flight open must apply turbo, not get dropped')
    assert.equal(cfgRes.session.permissionMode, 'full')
    assert.equal(cfgRes.session.writes, true)
    assert.equal(node2.sessionMeta('ses_cfg_race')?.modeId, 'turbo')
    assert.equal(node2.sessionMeta('ses_cfg_race')?.permissionMode, 'full')

    // 3. Open failure rolls back a lease restored during doEnsureOpen (no leaked lease or writes=true on failed open!)
    const failingStub: AgentAdapter = {
      kind: 'claude',
      detect: async () => ({ found: true, signedIn: 'yes' }),
      listModels: async () => [],
      capabilities: () => ({
        fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false },
        withdraw: false, discover: false, resume: true, subagents: true,
      }),
      open: async () => { throw new Error('simulated CLI spawn crash') },
      dispose: async () => {},
    }
    const rootFail = mkTmp('aa-open-fail-rb-')
    const hdFail = join(rootFail, 'home'); mkdirSync(hdFail, { recursive: true })
    const sdFail = join(rootFail, 'state'); mkdirSync(sdFail, { recursive: true })
    const wkFail = join(rootFail, 'work'); mkdirSync(wkFail, { recursive: true })
    writeFileSync(
      join(sdFail, 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: 'ses_open_fail',
            agentId: 'claude',
            cwd: wkFail,
            engineRef: 'cl-fail-1',
            title: 'Fail Rollback',
            titleSource: 'user',
            writes: false,
            permissionMode: 'full',
            modeId: 'bypassPermissions',
            state: 'idle',
            startedBy: 'you',
            lastAt: Date.now(),
          },
        ],
      }),
    )
    const hubFail = await FakeHub.start()
    const locFail = resolveLocations({ homeDir: hdFail, userDataDir: join(rootFail, 'ud'), args: { home: join(rootFail, 'aa-home'), vault: join(rootFail, 'vault'), workspace: wkFail } })
    const nodeFail = new DeviceNode({
      hubUrl: hubFail.url, stateDir: sdFail, locations: locFail, homeDir: hdFail,
      store: fileTokenStore(join(sdFail, 'token.json')),
      device: { name: 'FailRb', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
      agents: [{ id: 'claude', kind: 'cli', adapter: failingStub }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    try {
      hubFail.pairCodes.add('pair-fail-rb')
      await nodeFail.link.pair('pair-fail-rb')
      await nodeFail.start()
      await waitFor(() => hubFail.hellos.length === 1, 5_000, 'nodeFail hello')
      await assert.rejects(() => hubFail.call('node.subagent.list', { sessionId: 'ses_open_fail' }), (e: any) => e?.code === 'E_SUBAGENT_UNAVAILABLE')
      assert.equal(nodeFail.sessionMeta('ses_open_fail')?.writes, false, 'failed open must roll back restored writes=true')
      assert.equal(nodeFail.leases.get(wkFail, 'ses_open_fail'), undefined, 'failed open must release restored write lease')
      assert.equal(nodeFail.sessionMeta('ses_open_fail')?.permissionMode, 'full', 'failed open must still preserve durable permissionMode=full')
      assert.equal(nodeFail.sessionMeta('ses_open_fail')?.modeId, 'bypassPermissions')
    } finally {
      await nodeFail.stop().catch(() => undefined)
      await hubFail.close()
      rmSync(rootFail, { recursive: true, force: true })
    }
  } finally {
    await node1?.stop().catch(() => undefined)
    await node2?.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode configure() honors explicit permissionMode change when over-cap modeId sets cfgRes.blocked=true, while locking oldPermission when permissionMode is omitted', async () => {
  const root = mkTmp('aa-cfg-blocked-perm-')
  const hub = await FakeHub.start()
  try {
    const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
    const work = join(root, 'work'); mkdirSync(work, { recursive: true })
    let activeEmitter: DraftEmitter | undefined
    let currentTier: 'read' | 'write' | 'full' = 'full'
    const stubAdapter: AgentAdapter = {
      kind: 'acp:antigravity',
      async detect() { return { found: true, signedIn: 'yes', version: '1.5.29', probeStatus: 'ok' } },
      async listModels() { return [{ id: 'm1', name: 'M1' }] },
      capabilities() { return { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      async open(opts) {
        currentTier = opts.mode ?? 'write'
        const em = new DraftEmitter(opts.sessionId)
        activeEmitter = em
        return {
          sessionId: opts.sessionId,
          engineRef: () => `agy_${opts.sessionId}`,
          whenEngineRef: async () => `agy_${opts.sessionId}`,
          state: () => 'idle',
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => em.onEvent(cb),
          async prompt() {},
          async cancel() {},
          async answer() { return false },
          async close() {},
        }
      },
      async configure(opts) {
        if (opts.permissionMode !== undefined) currentTier = opts.permissionMode
        if (opts.modeId === 'turbo' && currentTier !== 'full') {
          // Simulate a spurious mode_changed frame when permissionMode was omitted so watcher.permissionMode cannot escalate a blocked call.
          if (opts.permissionMode === undefined) {
            activeEmitter?.emit({ kind: 'mode_changed', modeId: 'turbo', planMode: false })
          }
          return { hotSwitched: true, blocked: true, modeId: 'default', planMode: false }
        }
        return { hotSwitched: true, modeId: typeof opts.modeId === 'string' ? opts.modeId : 'default', planMode: false }
      },
      async dispose() {},
    }
    const loc = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: work } })
    const node = new DeviceNode({
      hubUrl: hub.url,
      stateDir: join(root, 'state'),
      locations: loc,
      homeDir,
      store: fileTokenStore(join(root, 'state', 'token.json')),
      device: { name: 'BlockedPermDev', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.2.0' } },
      agents: [{ id: 'antigravity', name: 'Antigravity', adapter: stubAdapter }],
      backoff: { baseMs: 20, capMs: 100 },
    })
    hub.pairCodes.add('pair-blocked-perm')
    await node.link.pair('pair-blocked-perm')
    await node.start()
    try {
      await waitFor(() => hub.hellos.length === 1, 5_000, 'initial hello')
      const opened = await hub.call('node.session.open', {
        sessionId: 'ses_blk_1',
        agentId: 'antigravity',
        mode: 'new',
        cwd: work,
        writes: true,
        permissionMode: 'full',
        modeId: 'turbo',
      })
      assert.equal(opened.session.permissionMode, 'full')
      assert.ok(node.leases.get(work, 'ses_blk_1'), 'full session holds write lease')

      // 1. Explicit downgrade full -> read accompanied by stale over-cap modeId='turbo' (`blocked: true`):
      // MUST apply permissionMode='read', release write lease, and preserve cfgRes.modeId='default'.
      const toRead = await hub.call('node.session.configure', {
        sessionId: 'ses_blk_1',
        permissionMode: 'read',
        modeId: 'turbo',
      })
      assert.equal(toRead.session.permissionMode, 'read')
      assert.equal(toRead.session.writes, false)
      assert.equal(toRead.session.modeId, 'default')
      assert.equal(node.leases.get(work, 'ses_blk_1'), undefined, 'downgrade to read must release write lease even when modeId was blocked')

      // 2. Omitted permissionMode with blocked modeId='turbo' (`blocked: true`):
      // MUST remain locked at oldPermission ('read') even if watcher saw a spurious mode_changed!
      const blockedOnly = await hub.call('node.session.configure', {
        sessionId: 'ses_blk_1',
        modeId: 'turbo',
      })
      assert.equal(blockedOnly.session.permissionMode, 'read')
      assert.equal(blockedOnly.session.writes, false)
      assert.equal(node.leases.get(work, 'ses_blk_1'), undefined)

      // 3. Explicit upgrade read -> write accompanied by over-cap modeId='turbo' (`blocked: true`):
      // MUST apply permissionMode='write', acquire write lease, and clamp modeId to 'default'.
      const toWrite = await hub.call('node.session.configure', {
        sessionId: 'ses_blk_1',
        permissionMode: 'write',
        modeId: 'turbo',
      })
      assert.equal(toWrite.session.permissionMode, 'write')
      assert.equal(toWrite.session.writes, true)
      assert.equal(toWrite.session.modeId, 'default')
      assert.ok(node.leases.get(work, 'ses_blk_1'), 'upgrade to write must retain write lease when over-cap modeId=turbo is clamped')
    } finally {
      await node.stop()
    }
  } finally {
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
