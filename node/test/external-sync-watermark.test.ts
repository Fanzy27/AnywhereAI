import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiscoveryBaselineStore } from '../src/discovery/baseline.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/types.ts'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

function makeFakeClaudeAdapter(): AgentAdapter {
  return {
    kind: 'claude',
    detect: async () => ({ found: true, path: '/usr/bin/claude', signedIn: 'yes' }),
    listModels: async () => [],
    defaultModel: () => undefined,
    capabilities: () => ({
      fork: 'none',
      ask: [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
      resume: true,
      transport: 'cli',
      commands: false,
    }),
    open: async () => { throw new Error('unused in discovery/import tests') },
    dispose: async () => undefined,
  }
}

function claudeTurnLines(sessionId: string, cwd: string, tsMs: number, prompt: string, reply: string): string[] {
  return [
    JSON.stringify({
      type: 'user',
      sessionId,
      cwd,
      timestamp: new Date(tsMs).toISOString(),
      message: { role: 'user', content: prompt },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId,
      cwd,
      timestamp: new Date(tsMs + 200).toISOString(),
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] },
    }),
  ]
}

test('DiscoveryBaselineStore.isBehind compares strictly against confirmed synced watermark and keeps commitSynced compatible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-baseline-behind-'))
  try {
    const store = new DiscoveryBaselineStore(join(dir, 'baseline.json'))
    const t1 = 1_750_000_000_000

    // Never confirmed imported yet -> behind for any real timestamp above tolerance
    assert.equal(store.syncedLastAt('claude', 'ref-1'), undefined)
    assert.equal(store.isBehind('claude', 'ref-1', t1), true)
    assert.equal(store.isBehind('claude', 'ref-1', 500), false)

    // After confirmed markImported(t1), within 1s tolerance is caught up; >1s ahead is behind
    store.markImported('claude', 'ref-1', t1)
    assert.equal(store.isBehind('claude', 'ref-1', t1), false)
    assert.equal(store.isBehind('claude', 'ref-1', t1 + 1_000), false)
    assert.equal(store.isBehind('claude', 'ref-1', t1 + 1_001), true)

    // Backward compatibility: commitSynced still advances synced when invoked directly
    store.commitSynced([{ agentId: 'claude', engineRef: 'ref-1', lastAt: t1 + 5_000 }], t1 + 6_000)
    assert.equal(store.syncedLastAt('claude', 'ref-1'), t1 + 5_000)
    assert.equal(store.isBehind('claude', 'ref-1', t1 + 5_000), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode.syncDiscovered does not advance confirmed watermark on queued core.sessions.sync, retries failed/truncated imports with bounded backoff even when file stops changing, and stops retrying after EOF markImported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-ext-watermark-retry-'))
  const homeDir = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  const claudeRoot = join(homeDir, '.claude')
  const projDir = join(claudeRoot, 'projects', 'p1')
  mkdirSync(projDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const ref = 'claude-watermark-retry-1'
  const sid = 'ses_ext_retry_1'
  const file = join(projDir, `${ref}.jsonl`)
  const t1 = Date.now() - 120_000
  let fakeNow = Date.now() + 5_000

  writeFileSync(file, claudeTurnLines(ref, workDir, t1, 'Turn 1 prompt', 'Turn 1 reply').join('\n') + '\n')

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-wm-1')
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'RetryMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'claude', name: 'Claude', adapter: makeFakeClaudeAdapter() }],
    discovery: { claude: claudeRoot, homeDir, autoSync: true },
    discoveryIntervalMs: 0,
    externalSyncRetryBaseMs: 30_000,
    externalSyncRetryMaxMs: 120_000,
    now: () => fakeNow,
  })

  try {
    await node.link.pair('pair-wm-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    await new Promise((r) => setTimeout(r, 60))

    // 1. Manually import session and complete EOF import for Turn 1
    await hub.call('node.session.open', {
      agentId: 'claude',
      mode: 'attach',
      startedBy: 'device',
      engineRef: ref,
      sessionId: sid,
      cwd: workDir,
      writes: true,
      title: 'Turn 1 prompt',
    })
    const imp1 = await hub.call('node.session.import_history', {
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      maxEvents: 100,
      maxBytes: 200_000,
    })
    assert.equal(imp1.hasMore, false)
    assert.equal(node.discoveryBaseline.syncedLastAt('claude', ref), t1 + 200)
    assert.equal(await node.syncDiscovered(), 0)
    hub.synced.length = 0

    // 2. Append Turn 2 on disk and STOP modifying the file (simulating local CLI finishing its turn)
    const savedBeforePush = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')) as {
      sessions: Array<{ id: string; lastAt?: number }>
    }
    const lastAtBeforePush = savedBeforePush.sessions.find((s) => s.id === sid)?.lastAt ?? 0
    const t2 = Math.max(t1 + 60_000, lastAtBeforePush + 60_000)
    fakeNow = t2 + 1_000
    writeFileSync(
      file,
      [
        ...claudeTurnLines(ref, workDir, t1, 'Turn 1 prompt', 'Turn 1 reply'),
        ...claudeTurnLines(ref, workDir, t2, 'Turn 2 prompt', 'Turn 2 reply'),
      ].join('\n') + '\n',
    )

    // Initial push (attempt 1): queues core.sessions.sync, MUST NOT advance confirmed baseline watermark!
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 1)
    assert.equal(
      node.discoveryBaseline.syncedLastAt('claude', ref),
      t1 + 200,
      'confirmed syncedLastAt must NOT advance merely because core.sessions.sync returned',
    )
    const savedAfterPush = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')) as {
      sessions: Array<{ id: string; lastAt?: number }>
    }
    assert.equal(
      savedAfterPush.sessions.find((s) => s.id === sid)?.lastAt,
      lastAtBeforePush,
      'rec.meta.lastAt must NOT speculatively jump to t2 before import confirms',
    )

    // 3. Hub auto-import fails (never calls import_history). Next 10s scan MUST NOT spam Hub during 30s backoff!
    fakeNow += 10_000
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 1)

    // 4. At +30s (base backoff elapsed), EVEN THOUGH file never changed again, device RETRIES (attempt 2)!
    fakeNow += 20_000 // total +30s since attempt 1
    assert.equal(await node.syncDiscovered(), 1, 'unconfirmed sync must retry automatically after base backoff')
    assert.equal(hub.synced.length, 2)

    // 5. Exponential backoff doubles to 60s after attempt 2
    fakeNow += 59_999
    assert.equal(await node.syncDiscovered(), 0, 'must wait 60s before attempt 3')
    fakeNow += 1
    assert.equal(await node.syncDiscovered(), 1, 'attempt 3 fires after 60s backoff')
    assert.equal(hub.synced.length, 3)

    // 6. Exponential backoff caps at externalSyncRetryMaxMs (120s) after attempt 3
    fakeNow += 119_999
    assert.equal(await node.syncDiscovered(), 0, 'must wait 120s cap before attempt 4')
    fakeNow += 1
    assert.equal(await node.syncDiscovered(), 1, 'attempt 4 fires after 120s cap')
    assert.equal(hub.synced.length, 4)

    // 7. Truncated partial import (hasMore: true) MUST NOT confirm watermark or stop retries!
    const partial = await hub.call('node.session.import_history', {
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      maxEvents: 1,
      maxBytes: 200_000,
    })
    assert.equal(partial.hasMore, true)
    assert.equal(node.discoveryBaseline.syncedLastAt('claude', ref), t1 + 200, 'truncated hasMore=true import must NOT confirm watermark')
    fakeNow += 120_000
    assert.equal(await node.syncDiscovered(), 1, 'truncated import must continue retrying after backoff')
    assert.equal(hub.synced.length, 5)

    // 8. Once EOF import succeeds, confirmed watermark advances and retries STOP permanently!
    const finalImp = await hub.call('node.session.import_history', {
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      afterSourceSeq: partial.nextSourceSeq,
      maxEvents: 100,
      maxBytes: 200_000,
    })
    assert.equal(finalImp.hasMore, false)
    assert.equal(node.discoveryBaseline.syncedLastAt('claude', ref), t2 + 200)

    fakeNow += 3_600_000
    assert.equal(await node.syncDiscovered(), 0, 'confirmed session must remain completely quiet with 0 retries')
    assert.equal(hub.synced.length, 5)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode.syncDiscovered resets retry backoff immediately on new file growth and recovers when legacy rec.meta.lastAt leads discoveryBaseline.syncedLastAt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-ext-watermark-recover-'))
  const homeDir = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  const claudeRoot = join(homeDir, '.claude')
  const projDir = join(claudeRoot, 'projects', 'p1')
  mkdirSync(projDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const ref = 'claude-stale-rec-1'
  const sid = `dev:claude:${ref}`
  const file = join(projDir, `${ref}.jsonl`)
  const t1 = 1_750_000_000_000
  const t2 = t1 + 30_000
  let fakeNow = t2 + 2_000

  // Disk transcript already finished at t2 (file stopped changing)
  writeFileSync(
    file,
    [
      ...claudeTurnLines(ref, workDir, t1, 'Old turn', 'Old reply'),
      ...claudeTurnLines(ref, workDir, t2, 'Missed turn', 'Missed reply'),
    ].join('\n') + '\n',
  )

  // Reproduce Issue #30 persisted state: `rec.meta.lastAt` was pushed ahead to `t2 + 5_000`,
  // while confirmed `discovery-baseline.json` is still behind at `t1 + 200`!
  writeFileSync(
    join(stateDir, 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: [{
        id: sid,
        agentId: 'claude',
        cwd: workDir,
        noProject: false,
        engineRef: ref,
        title: 'Old turn',
        titleSource: 'engine',
        writes: false,
        permissionMode: 'full',
        state: 'idle',
        startedBy: 'device',
        lastAt: t2 + 5_000,
      }],
    }),
  )
  writeFileSync(
    join(stateDir, 'discovery-baseline.json'),
    JSON.stringify({
      version: 1,
      installedAt: t1 - 60_000,
      agents: { claude: { addedAt: t1 - 60_000 } },
      ignored: {},
      synced: { [`claude\u0000${ref}`]: { lastAt: t1 + 200 } },
    }),
  )

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-wm-2')
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'RecoverMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'claude', name: 'Claude', adapter: makeFakeClaudeAdapter() }],
    discovery: { claude: claudeRoot, homeDir, autoSync: true },
    discoveryIntervalMs: 0,
    externalSyncRetryBaseMs: 30_000,
    externalSyncRetryMaxMs: 120_000,
    now: () => fakeNow,
  })

  try {
    await node.link.pair('pair-wm-2')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')

    // 1. Even though rec.meta.lastAt (t2+5s) > m.lastAt (t2+200ms), confirmed syncedLastAt is t1+200 ->
    //    MUST detect the unconfirmed lag immediately upon connect (onLinkState('online') -> syncDiscovered)!
    await waitFor(() => hub.synced.length === 1, 4_000, 'initial recovery sync')
    assert.equal(hub.synced.length, 1, 'rec.meta.lastAt ahead of syncedLastAt must never mask an unconfirmed lag')
    // Calling again immediately stays quiet during 30s backoff
    assert.equal(await node.syncDiscovered(), 0)

    // 2. Back off to attempt 2 (60s backoff)
    fakeNow += 30_000
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 2)

    // 3. Only 5s later (well inside the 60s backoff!), Turn 3 arrives -> MUST sync immediately and reset backoff to 30s!
    const t3 = fakeNow + 5_000
    fakeNow = t3 + 500
    writeFileSync(
      file,
      [
        ...claudeTurnLines(ref, workDir, t1, 'Old turn', 'Old reply'),
        ...claudeTurnLines(ref, workDir, t2, 'Missed turn', 'Missed reply'),
        ...claudeTurnLines(ref, workDir, t3, 'Fresh turn 3', 'Fresh reply 3'),
      ].join('\n') + '\n',
    )
    assert.equal(await node.syncDiscovered(), 1, 'new file growth during backoff must bypass old wait and push immediately')
    assert.equal(hub.synced.length, 3)

    // Verify backoff was reset to base (30s, not 120s)
    fakeNow += 29_999
    assert.equal(await node.syncDiscovered(), 0)
    fakeNow += 1
    assert.equal(await node.syncDiscovered(), 1, 'reset backoff must retry after base 30s')
    assert.equal(hub.synced.length, 4)

    // Confirm EOF -> goes permanently quiet
    await hub.call('node.session.import_history', {
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      maxEvents: 200,
      maxBytes: 200_000,
    })
    assert.equal(node.discoveryBaseline.syncedLastAt('claude', ref), t3 + 200)
    fakeNow += 300_000
    assert.equal(await node.syncDiscovered(), 0)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode.importSessionHistory does not let an older in-flight import falsely confirm a newer core.sessions.sync push', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-ext-watermark-race-'))
  const homeDir = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const ref = 'remote-race-1'
  const sid = 'ses_remote_race_1'
  const t1 = 1_750_000_000_000
  const t2 = t1 + 20_000
  let fakeNow = t1 + 1_000
  let discoveredLastAt = t1

  let releaseStaleImport!: () => void
  const staleImportGate = new Promise<void>((resolve) => { releaseStaleImport = resolve })
  let importCall = 0

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-wm-race')
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'RaceMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'claude', name: 'Claude', adapter: makeFakeClaudeAdapter() }],
    discovery: { homeDir, autoSync: true },
    remoteDiscovery: {
      discover: async () => [{
        agentId: 'claude',
        engine: 'claude',
        engineRef: ref,
        title: 'Remote Race',
        cwd: workDir,
        lastAt: discoveredLastAt,
        createdAt: t1,
        externalState: 'idle',
        canImportHistory: true,
      }],
      importHistory: async (p) => {
        importCall++
        if (importCall === 1) {
          await staleImportGate
          return {
            title: 'Remote Race',
            cwd: workDir,
            lastAt: t1,
            events: [{
              kind: 'user_message',
              input: 'Turn 1',
              evidence: 'conversation',
              sessionId: p.sessionId,
              agentPath: [],
              receivedAt: t1,
              source: { streamId: `import:${ref}`, seq: 0, index: 0 },
            }],
            nextSourceSeq: 0,
            hasMore: false,
            truncated: false,
            inProgress: false,
            externalState: 'idle',
          }
        }
        return {
          title: 'Remote Race',
          cwd: workDir,
          lastAt: t2,
          events: [{
            kind: 'user_message',
            input: 'Turn 2',
            evidence: 'conversation',
            sessionId: p.sessionId,
            agentPath: [],
            receivedAt: t2,
            source: { streamId: `import:${ref}`, seq: 1, index: 0 },
          }],
          nextSourceSeq: 1,
          hasMore: false,
          truncated: false,
          inProgress: false,
          externalState: 'idle',
        }
      },
    },
    discoveryIntervalMs: 0,
    externalSyncRetryBaseMs: 30_000,
    externalSyncRetryMaxMs: 120_000,
    now: () => fakeNow,
  })

  try {
    await node.link.pair('pair-wm-race')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    await new Promise((r) => setTimeout(r, 60))

    await hub.call('node.session.open', {
      agentId: 'claude',
      mode: 'attach',
      startedBy: 'device',
      engineRef: ref,
      sessionId: sid,
      cwd: workDir,
      writes: true,
      title: 'Remote Race',
    })

    // Start import #1 at fakeNow = t1 + 1_000 (paused in-flight)
    const staleImportPromise = node.importSessionHistory({
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      maxEvents: 100,
      maxBytes: 200_000,
    })

    // While import #1 is still in-flight, Turn 2 lands at t2 and syncDiscovered pushes core.sessions.sync
    fakeNow = t2 + 1_000
    discoveredLastAt = t2
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 1)

    // Now older import #1 finishes with lastAt = t1 (< t2)
    releaseStaleImport()
    await staleImportPromise

    // Confirmed watermark MUST ONLY be t1 (NOT t2!), so Turn 2 still retries after backoff!
    assert.equal(node.discoveryBaseline.syncedLastAt('claude', ref), t1)
    fakeNow += 30_000
    assert.equal(await node.syncDiscovered(), 1, 'older in-flight import must not suppress retry for newer Turn 2')
    assert.equal(hub.synced.length, 2)

    // Import #2 runs AFTER the push -> confirms t2 and stops retrying
    await node.importSessionHistory({
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      afterSourceSeq: 0,
      maxEvents: 100,
      maxBytes: 200_000,
    })
    assert.equal(node.discoveryBaseline.syncedLastAt('claude', ref), t2)
    fakeNow += 120_000
    assert.equal(await node.syncDiscovered(), 0)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode stops core.sessions.sync retry loops permanently after an imported external session runs a live AnywhereAI turn (and preserves liveTakenOver across restarts)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-ext-live-takeover-'))
  const homeDir = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  const claudeRoot = join(homeDir, '.claude')
  const projDir = join(claudeRoot, 'projects', 'p1')
  mkdirSync(projDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const ref = 'claude-live-takeover-1'
  const sid = 'ses_ext_takeover_1'
  const file = join(projDir, `${ref}.jsonl`)
  const t1 = Date.now() - 120_000
  let fakeNow = Date.now()

  writeFileSync(file, claudeTurnLines(ref, workDir, t1, 'Imported Turn 1', 'Imported Reply 1').join('\n') + '\n')

  const makeLiveTakeoverAdapter = (): AgentAdapter => ({
    ...makeFakeClaudeAdapter(),
    open: async (opts) => {
      const listeners = new Set<(d: SessionEventDraft) => void>()
      let curState: 'idle' | 'running' | 'closed' = 'idle'
      let seq = 0
      const streamId = `live-${opts.sessionId}`
      const emit = (d: Record<string, unknown>) => {
        const draft = {
          sessionId: opts.sessionId,
          agentPath: [],
          receivedAt: fakeNow,
          source: { streamId, seq: seq++, index: 0 },
          ...d,
        } as unknown as SessionEventDraft
        for (const fn of listeners) fn(draft)
      }
      const sess: AdapterSession = {
        sessionId: opts.sessionId,
        engineRef: () => opts.engineRef ?? ref,
        whenEngineRef: async () => opts.engineRef ?? ref,
        state: () => curState,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        prompt: async (inputId, text) => {
          curState = 'running'
          const liveTs = fakeNow + 5_000
          emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
          emit({ kind: 'turn_started' })
          emit({ kind: 'text_delta', text: 'Live AnywhereAI reply' })
          // Simulate CLI also appending the live turn into the local JSONL transcript file on disk
          writeFileSync(
            file,
            [
              ...claudeTurnLines(ref, workDir, t1, 'Imported Turn 1', 'Imported Reply 1'),
              ...claudeTurnLines(ref, workDir, liveTs, text, 'Live AnywhereAI reply'),
            ].join('\n') + '\n',
          )
          curState = 'idle'
          emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        },
        cancel: async () => { curState = 'idle' },
        answer: async () => false,
        close: async () => { curState = 'closed' },
      }
      return sess
    },
  })

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-takeover-1')
  const makeNode = () => new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'TakeoverMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'claude', name: 'Claude', adapter: makeLiveTakeoverAdapter() }],
    discovery: { claude: claudeRoot, homeDir, autoSync: true },
    discoveryIntervalMs: 0,
    externalSyncRetryBaseMs: 30_000,
    externalSyncRetryMaxMs: 120_000,
    now: () => fakeNow,
  })

  const node1 = makeNode()
  let node2: DeviceNode | undefined
  try {
    await node1.link.pair('pair-takeover-1')
    await node1.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello-1')
    await new Promise((r) => setTimeout(r, 60))

    // 1. Manually import session and complete EOF import for Turn 1
    await hub.call('node.session.open', {
      agentId: 'claude',
      mode: 'attach',
      startedBy: 'device',
      engineRef: ref,
      sessionId: sid,
      cwd: workDir,
      writes: true,
      title: 'Imported Turn 1',
    })
    await hub.call('node.session.import_history', {
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      maxEvents: 100,
      maxBytes: 200_000,
    })
    assert.equal(node1.discoveryBaseline.syncedLastAt('claude', ref), t1 + 200)
    hub.synced.length = 0

    // 2. User takes over the imported session in AnywhereAI and runs a live turn
    await hub.call('node.session.send', {
      sessionId: sid,
      text: 'Take over in AnywhereAI',
      when: 'now',
      inputId: '11111111-1111-4111-8111-111111111101',
    })

    // Confirmed baseline watermark advanced on root turn_ended, and liveTakenOver persisted in sessions.json
    assert.ok(
      (node1.discoveryBaseline.syncedLastAt('claude', ref) ?? 0) >= fakeNow,
      'root turn_ended on live takeover must advance discoveryBaseline watermark',
    )
    const persisted = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')) as {
      sessions: Array<{ id: string; liveTakenOver?: boolean }>
    }
    assert.equal(persisted.sessions.find((s) => s.id === sid)?.liveTakenOver, true)

    // 3. Even if disk transcript later advances further AND clocks advance past retry backoffs,
    //    syncDiscovered() MUST NOT enter a core.sessions.sync retry loop!
    const laterTs = fakeNow + 60_000
    writeFileSync(
      file,
      [
        ...claudeTurnLines(ref, workDir, t1, 'Imported Turn 1', 'Imported Reply 1'),
        ...claudeTurnLines(ref, workDir, fakeNow + 5_000, 'Take over in AnywhereAI', 'Live AnywhereAI reply'),
        ...claudeTurnLines(ref, workDir, laterTs, 'Later CLI note', 'Later CLI reply'),
      ].join('\n') + '\n',
    )
    fakeNow = laterTs + 10_000
    assert.equal(await node1.syncDiscovered(), 0)
    fakeNow += 300_000
    assert.equal(await node1.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0, 'live-taken-over session must produce 0 auto-sync retries')

    // 4. Restart DeviceNode from persisted stateDir -> liveTakenOver persists and still produces 0 retries!
    await node1.stop()
    node2 = makeNode()
    await node2.start()
    await waitFor(() => hub.hellos.length === 2, 4_000, 'hello-2')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(await node2.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0, 'restarted DeviceNode must keep liveTakenOver and emit 0 auto-sync retries')

    // 5. Explicit manual import_history still works on demand!
    const manualPull = await hub.call('node.session.import_history', {
      agentId: 'claude',
      engineRef: ref,
      sessionId: sid,
      maxEvents: 100,
      maxBytes: 200_000,
    })
    assert.equal(manualPull.hasMore, false)
    assert.ok(manualPull.events.some((e: { kind: string; input?: string }) => e.kind === 'user_message' && e.input === 'Later CLI note'))
  } finally {
    await node1.stop().catch(() => undefined)
    await node2?.stop().catch(() => undefined)
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
