import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, sleep, stopShared, TestDevice, waitFor } from './helpers.ts'

after(async () => { await stopShared() })

function makeImportedTurn(
  sessionId: string,
  ref: string,
  baseSeq: number,
  ts: number,
  prompt: string,
  reply: string,
) {
  const streamId = `import:${ref}`
  return [
    {
      kind: 'user_message',
      input: prompt,
      evidence: 'conversation',
      sessionId,
      agentPath: [],
      receivedAt: ts,
      source: { streamId, seq: baseSeq, index: 0 },
    },
    {
      kind: 'turn_started',
      sessionId,
      agentPath: [],
      receivedAt: ts + 10,
      source: { streamId, seq: baseSeq + 1, index: 0 },
    },
    {
      kind: 'text_delta',
      text: reply,
      sessionId,
      agentPath: [],
      receivedAt: ts + 50,
      source: { streamId, seq: baseSeq + 2, index: 0 },
    },
    {
      kind: 'turn_ended',
      outcome: { kind: 'completed' },
      sessionId,
      agentPath: [],
      receivedAt: ts + 60,
      source: { streamId, seq: baseSeq + 3, index: 0 },
    },
  ]
}

test('snapshotSession and enqueueExternalAutoImport still catch up by source_seq when benign platform metadata, notices, receipts, and prior import streams are mixed in', async () => {
  let fakeNow = Date.now()
  const env = await makeEnv({}, { chiefNow: () => fakeNow })
  try {
    const { deviceId, token } = await env.pairDevice('mixed-meta-mac')
    const dev = new TestDevice(env, token, 'mixed-meta-mac')
    await dev.connect()

    const ref = 'ext-mixed-meta-1'
    const sid = `dev:agent-1:${ref}`
    const t0 = fakeNow - 120_000

    await env.store.upsertSession(deviceId, {
      id: sid,
      agentId: 'agent-1',
      title: 'Initial External Title',
      titleSource: 'engine',
      engineRef: ref,
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: t0,
      lastAt: t0 + 100,
    })

    // Turn 1 imported under `import:<ref>` (source_seq 0..3)
    await env.store.append(deviceId, sid, makeImportedTurn(sid, ref, 0, t0, 'Turn 1', 'Reply 1') as never)

    // Mix in benign platform metadata/status/notice/receipt events AND a prior `import:*` stream:
    //  1) User title rename
    await env.store.patchTitle(sid, 'Renamed by User')
    //  2) Non-import device probes (mode_changed, commands_updated, usage, state_changed, command_result)
    await env.store.append(deviceId, sid, [
      { kind: 'mode_changed', modeId: 'plan', planMode: true, sessionId: sid, agentPath: [], receivedAt: t0 + 200, source: { streamId: 'probe-1', seq: 0, index: 0 } },
      { kind: 'commands_updated', commands: [{ name: 'compact', description: 'Compact', source: 'native' }], sessionId: sid, agentPath: [], receivedAt: t0 + 210, source: { streamId: 'probe-1', seq: 1, index: 0 } },
      { kind: 'usage', usage: { tokens: { input: 100, output: 50 } }, sessionId: sid, agentPath: [], receivedAt: t0 + 220, source: { streamId: 'probe-1', seq: 2, index: 0 } },
      { kind: 'state_changed', state: 'idle', sessionId: sid, agentPath: [], receivedAt: t0 + 230, source: { streamId: 'probe-1', seq: 3, index: 0 } },
      { kind: 'command_result', command: 'status', ok: true, output: 'ok', sessionId: sid, agentPath: [], receivedAt: t0 + 240, source: { streamId: 'probe-1', seq: 4, index: 0 } },
      // Prior import stream from an earlier engineRef lineage
      { kind: 'text_delta', text: 'Earlier lineage note', sessionId: sid, agentPath: [], receivedAt: t0 + 250, source: { streamId: 'import:ext-mixed-meta-old', seq: 0, index: 0 } },
    ] as never)
    //  3) Hub-generated notices, doc_written, Chief dispatch receipt, and Hub agent card
    await env.store.append(null, sid, [
      { kind: 'notice', tone: 'warn', code: 'E_EXTERNAL_SYNC_FAILED', text: 'Previous sync warning', sessionId: sid, agentPath: [], receivedAt: t0 + 260 },
      { kind: 'doc_written', path: 'notes/a.md', revision: 1, changesetId: 'cs-1', change: 'update', sessionId: sid, agentPath: [], receivedAt: t0 + 270 },
      { kind: 'message', id: 'receipt:req-1', role: 'agent', text: 'Chief receipt', sessionId: sid, agentPath: [], receivedAt: t0 + 280, source: { streamId: 'dispatch-receipts', seq: 1, index: 0 } },
      { kind: 'message', id: 'card-1', role: 'agent', from: 'chief', text: 'Platform status card', sessionId: sid, agentPath: [], receivedAt: t0 + 290 },
    ] as never)

    const turn2 = makeImportedTurn(sid, ref, 4, t0 + 10_000, 'Turn 2 after metadata', 'Reply 2 after metadata')
    const turn3 = makeImportedTurn(sid, ref, 8, t0 + 20_000, 'Turn 3 via auto-import', 'Reply 3 via auto-import')
    let available = [...makeImportedTurn(sid, ref, 0, t0, 'Turn 1', 'Reply 1'), ...turn2]
    const seenAfterSeqs: Array<number | undefined> = []

    dev.handlers.set('node.session.import_history', (p: any) => {
      seenAfterSeqs.push(p.afterSourceSeq)
      const after = typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : -1
      const filtered = available.filter((e) => e.source.seq > after)
      return {
        title: 'Initial External Title',
        events: filtered,
        nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
        hasMore: false,
        truncated: false,
        inProgress: false,
        externalState: 'idle',
      }
    })

    // 1. snapshotSession() MUST still trigger lazy catch-up strictly after source_seq=3!
    const snap = await env.hub.snapshotSession(sid)
    assert.deepEqual(seenAfterSeqs, [3], 'lazy catch-up must pull strictly after last imported source_seq=3')
    assert.equal(snap.session.title, 'Renamed by User', 'user-renamed title must be preserved')
    const usersAfterSnap = snap.events.filter((e) => e.kind === 'user_message') as Array<{ input: string }>
    assert.deepEqual(usersAfterSnap.map((u) => u.input), ['Turn 1', 'Turn 2 after metadata'])
    assert.ok(snap.events.some((e) => e.kind === 'message' && (e as any).id === 'receipt:req-1'), 'benign receipt stays intact')

    // 2. enqueueExternalAutoImport() MUST also continue pulling Turn 3 incrementally!
    available = [...available, ...turn3]
    env.hub.enqueueExternalAutoImport(sid, deviceId)
    await waitFor(async () => {
      const s = await env.store.snapshot(sid)
      return s.events.some((e) => e.kind === 'user_message' && (e as any).input === 'Turn 3 via auto-import')
    }, 3_000)
    assert.deepEqual(seenAfterSeqs, [3, 7])
    const finalSnap = await env.store.snapshot(sid)
    const allUsers = finalSnap.events.filter((e) => e.kind === 'user_message') as Array<{ input: string }>
    assert.deepEqual(allUsers.map((u) => u.input), ['Turn 1', 'Turn 2 after metadata', 'Turn 3 via auto-import'])

    dev.close()
  } finally {
    await env.close()
  }
})

test('sessions with genuine user-driven live platform turns are protected from duplicate turns during lazy, proactive, and periodic auto-sync', async () => {
  let fakeNow = Date.now()
  const env = await makeEnv({}, { chiefNow: () => fakeNow })
  try {
    const { deviceId, token } = await env.pairDevice('live-mixed-mac')
    const dev = new TestDevice(env, token, 'live-mixed-mac')
    await dev.connect()

    const t0 = fakeNow - 60_000
    const sidAdapterLive = 'dev:agent-1:ext-live-adapter'
    const sidHubUserLive = 'dev:agent-1:ext-live-hubuser'

    await env.store.upsertSession(deviceId, {
      id: sidAdapterLive,
      agentId: 'agent-1',
      title: 'Live Adapter Takeover',
      engineRef: 'ext-live-adapter',
      state: 'idle',
      startedBy: 'device',
      writes: true,
      createdAt: t0,
      lastAt: t0 + 100,
    })
    await env.store.append(deviceId, sidAdapterLive, makeImportedTurn(sidAdapterLive, 'ext-live-adapter', 0, t0, 'Imported Turn 1', 'Imported Reply 1') as never)
    // User took over in AnywhereAI -> live adapter emitted Turn 2 under a non-import streamId
    await env.store.append(deviceId, sidAdapterLive, [
      { kind: 'user_message', input: 'Live prompt from AnywhereAI', evidence: 'acknowledged', sessionId: sidAdapterLive, agentPath: [], receivedAt: t0 + 5_000, source: { streamId: 'live-adapter-stream-1', seq: 0, index: 0 } },
      { kind: 'turn_started', sessionId: sidAdapterLive, agentPath: [], receivedAt: t0 + 5_010, source: { streamId: 'live-adapter-stream-1', seq: 1, index: 0 } },
      { kind: 'text_delta', text: 'Live reply from AnywhereAI', sessionId: sidAdapterLive, agentPath: [], receivedAt: t0 + 5_050, source: { streamId: 'live-adapter-stream-1', seq: 2, index: 0 } },
      { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: sidAdapterLive, agentPath: [], receivedAt: t0 + 5_060, source: { streamId: 'live-adapter-stream-1', seq: 3, index: 0 } },
    ] as never)

    await env.store.upsertSession(deviceId, {
      id: sidHubUserLive,
      agentId: 'agent-1',
      title: 'Hub User Message Takeover',
      engineRef: 'ext-live-hubuser',
      state: 'idle',
      startedBy: 'device',
      writes: true,
      createdAt: t0,
      lastAt: t0 + 100,
    })
    await env.store.append(deviceId, sidHubUserLive, makeImportedTurn(sidHubUserLive, 'ext-live-hubuser', 0, t0, 'Imported Turn 1', 'Imported Reply 1') as never)
    await env.store.append(null, sidHubUserLive, [
      { kind: 'user_message', input: 'Direct hub user message', evidence: 'acknowledged', sessionId: sidHubUserLive, agentPath: [], receivedAt: t0 + 5_000 },
    ] as never)

    let importCalls = 0
    dev.handlers.set('node.session.import_history', (p: any) => {
      importCalls++
      return {
        events: makeImportedTurn(p.sessionId, p.engineRef, 4, t0 + 5_000, 'Live prompt from AnywhereAI', 'Live reply from AnywhereAI'),
        nextSourceSeq: 7,
        hasMore: false,
        truncated: false,
        inProgress: false,
        externalState: 'idle',
      }
    })

    // Lazy snapshot catch-up, proactive enqueue, and periodic sweep MUST ALL skip both sessions (0 duplicates!)
    const snap1 = await env.hub.snapshotSession(sidAdapterLive)
    const snap2 = await env.hub.snapshotSession(sidHubUserLive)
    env.hub.enqueueExternalAutoImport(sidAdapterLive, deviceId)
    env.hub.enqueueExternalAutoImport(sidHubUserLive, deviceId)
    const sweep = await env.hub.reconcileExternalSessionsPeriodic({ now: fakeNow })
    await sleep(60)

    assert.equal(importCalls, 0, 'auto-sync must not re-import live platform turns and duplicate them')
    assert.equal(sweep.sessionsChecked, 0)
    assert.equal(snap1.events.filter((e) => e.kind === 'user_message').length, 2)
    assert.equal(snap2.events.filter((e) => e.kind === 'user_message').length, 2)

    dev.close()
  } finally {
    await env.close()
  }
})

test('Hub periodic external catch-up timer catches up long-online idle external sessions, skips stale/archived sessions, and cleans up on hub.stop()', async () => {
  const now = Date.now()
  const env = await makeEnv({}, { chiefNow: () => now })
  try {
    assert.equal(env.hub.hasPeriodicExternalCatchupTimer, true, 'Hub should start periodic external catch-up timer by default')

    const { deviceId, token } = await env.pairDevice('long-online-mac')
    const dev = new TestDevice(env, token, 'long-online-mac')
    await dev.connect()

    const recentIdleSid = 'dev:agent-1:ext-long-idle-1'
    const oldIdleSid = 'dev:agent-1:ext-old-10d'
    const archivedSid = 'dev:agent-1:ext-archived-1'

    const recentAt = now - 2 * 3_600_000 // 2h ago (within 7d window)
    const oldAt = now - 10 * 24 * 3_600_000 // 10d ago (outside 7d window)

    // 1. Long-online idle session with normal completed Turn 1 (NO reconnect, NO device watermark push)
    await env.store.upsertSession(deviceId, {
      id: recentIdleSid,
      agentId: 'agent-1',
      title: 'Long Online Idle',
      engineRef: 'ext-long-idle-1',
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: recentAt - 10_000,
      lastAt: recentAt,
    })
    await env.store.append(deviceId, recentIdleSid, makeImportedTurn(recentIdleSid, 'ext-long-idle-1', 0, recentAt - 5_000, 'Turn 1', 'Reply 1') as never)
    await env.db.query(`UPDATE sessions SET last_at=$1 WHERE id=$2`, [recentAt, recentIdleSid])

    // 2. Old (>7d) idle session — must be skipped by periodic sweep
    await env.store.upsertSession(deviceId, {
      id: oldIdleSid,
      agentId: 'agent-1',
      title: 'Old Idle 10d',
      engineRef: 'ext-old-10d',
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: oldAt - 10_000,
      lastAt: oldAt,
    })
    await env.store.append(deviceId, oldIdleSid, makeImportedTurn(oldIdleSid, 'ext-old-10d', 0, oldAt - 5_000, 'Old 1', 'Old Reply 1') as never)
    await env.db.query(`UPDATE sessions SET last_at=$1 WHERE id=$2`, [oldAt, oldIdleSid])

    // 3. Archived external session — must be skipped
    await env.store.upsertSession(deviceId, {
      id: archivedSid,
      agentId: 'agent-1',
      title: 'Archived Ext',
      engineRef: 'ext-archived-1',
      state: 'archived',
      startedBy: 'device',
      writes: false,
      createdAt: recentAt - 10_000,
      lastAt: recentAt,
    })

    const requestedRefs: string[] = []
    dev.handlers.set('node.session.import_history', (p: any) => {
      requestedRefs.push(String(p.engineRef))
      const after = typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : -1
      if (p.engineRef === 'ext-long-idle-1') {
        const turn2 = makeImportedTurn(recentIdleSid, 'ext-long-idle-1', 4, recentAt + 60_000, 'Turn 2 while online', 'Reply 2 caught by periodic sweep')
        const filtered = turn2.filter((e) => e.source.seq > after)
        return {
          title: 'Long Online Idle',
          events: filtered,
          nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
          hasMore: false,
          truncated: false,
          inProgress: false,
          externalState: 'idle',
        }
      }
      return { events: [], nextSourceSeq: Math.max(0, after), hasMore: false, truncated: false, inProgress: false, externalState: 'idle' }
    })

    // Configure a fast periodic catch-up timer so the real timer callback executes
    env.hub.startPeriodicExternalCatchup({ intervalMs: 35, maxAgeMs: 7 * 24 * 3_600_000, batchPerDevice: 25 })
    await waitFor(async () => {
      const snap = await env.store.snapshot(recentIdleSid)
      return snap.events.some((e) => e.kind === 'user_message' && (e as any).input === 'Turn 2 while online')
    }, 3_000)

    assert.ok(requestedRefs.includes('ext-long-idle-1'), 'recent long-online idle session must be caught up by periodic timer')
    assert.ok(!requestedRefs.includes('ext-old-10d'), 'sessions older than maxAgeMs must not be scanned')
    assert.ok(!requestedRefs.includes('ext-archived-1'), 'archived sessions must not be scanned')

    // Calling hub.stop() must clear the periodic timer cleanly so no further ticks fire!
    await env.hub.stop()
    assert.equal(env.hub.hasPeriodicExternalCatchupTimer, false, 'hub.stop() must clear periodic external catch-up timer')
    const countAfterStop = requestedRefs.length
    await sleep(100)
    assert.equal(requestedRefs.length, countAfterStop, 'no periodic sweeps may fire after hub.stop()')

    dev.close()
  } finally {
    await env.close()
  }
})

test('failed and truncated external sync emit deduplicated visible warning notices without breaking subsequent auto-sync', async () => {
  let fakeNow = Date.now()
  const env = await makeEnv({}, { chiefNow: () => fakeNow })
  try {
    const { deviceId, token } = await env.pairDevice('notice-mac')
    const dev = new TestDevice(env, token, 'notice-mac')
    await dev.connect()

    const t0 = fakeNow - 60_000

    // ── Part A: RPC failure during lazy snapshot catch-up -> deduped E_EXTERNAL_SYNC_FAILED notice, then recovers cleanly ──
    const failRef = 'ext-fail-notice-1'
    const failSid = `dev:agent-1:${failRef}`
    await env.store.upsertSession(deviceId, {
      id: failSid,
      agentId: 'agent-1',
      title: 'Sync Failure Notice',
      engineRef: failRef,
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: t0,
      lastAt: t0 + 100,
    })
    await env.store.append(deviceId, failSid, makeImportedTurn(failSid, failRef, 0, t0, 'Turn 1', 'Reply 1') as never)

    let shouldFail = true
    dev.handlers.set('node.session.import_history', (p: any) => {
      if (p.engineRef === failRef) {
        if (shouldFail) throw Object.assign(new Error('device RPC timeout'), { code: 'E_TIMEOUT' })
        const after = typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : -1
        const turn2 = makeImportedTurn(failSid, failRef, 4, t0 + 10_000, 'Turn 2 recovered', 'Reply 2 recovered')
        const filtered = turn2.filter((e) => e.source.seq > after)
        return {
          events: filtered,
          nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
          hasMore: false,
          truncated: false,
          inProgress: false,
          externalState: 'idle',
        }
      }
      // Part B: 3-page transcript for truncation test
      const after = typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : -1
      const allPages = [
        { minAfter: -1, seqEnd: 3, events: makeImportedTurn(p.sessionId, p.engineRef, 0, t0, 'Page 1 prompt', 'Page 1 reply') },
        { minAfter: 3, seqEnd: 7, events: makeImportedTurn(p.sessionId, p.engineRef, 4, t0 + 5_000, 'Page 2 prompt', 'Page 2 reply') },
        { minAfter: 7, seqEnd: 11, events: makeImportedTurn(p.sessionId, p.engineRef, 8, t0 + 10_000, 'Page 3 prompt', 'Page 3 reply') },
      ]
      const pageIdx = allPages.findIndex((pg) => pg.seqEnd > after)
      if (pageIdx < 0) {
        return { events: [], nextSourceSeq: Math.max(0, after), hasMore: false, truncated: false, inProgress: false, externalState: 'idle' }
      }
      const pg = allPages[pageIdx]!
      const hasMore = pageIdx < allPages.length - 1
      return {
        events: pg.events.filter((e) => e.source.seq > after),
        nextSourceSeq: pg.seqEnd,
        hasMore,
        truncated: hasMore,
        inProgress: false,
        externalState: 'idle',
      }
    })

    // First failed snapshot emits 1 visible E_EXTERNAL_SYNC_FAILED notice
    const failSnap1 = await env.hub.snapshotSession(failSid)
    const failNotices1 = failSnap1.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_FAILED')
    assert.equal(failNotices1.length, 1, 'failed auto-sync must surface a visible E_EXTERNAL_SYNC_FAILED notice')
    assert.equal((failNotices1[0] as any).tone, 'warn')

    // Second failure 35s later (past 30s snapshot cooldown, within 10min notice dedupe cooldown) MUST NOT spam a duplicate notice!
    fakeNow += 35_000
    const failSnap2 = await env.hub.snapshotSession(failSid)
    const failNotices2 = failSnap2.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_FAILED')
    assert.equal(failNotices2.length, 1, 'repeated failures within cooldown must be deduplicated')

    // Now device recovers -> E_EXTERNAL_SYNC_FAILED notice MUST NOT have disabled snapshotSession lazy catch-up!
    shouldFail = false
    fakeNow += 35_000
    const recoveredSnap = await env.hub.snapshotSession(failSid)
    const recoveredUsers = recoveredSnap.events.filter((e) => e.kind === 'user_message') as Array<{ input: string }>
    assert.deepEqual(
      recoveredUsers.map((u) => u.input),
      ['Turn 1', 'Turn 2 recovered'],
      'E_EXTERNAL_SYNC_FAILED notice must never disable subsequent lazy auto-sync',
    )

    // ── Part B: IMPORT_MAX_PAGES truncation -> deduped E_EXTERNAL_SYNC_TRUNCATED notice, then lazy snapshot catches up page 3 ──
    const truncRef = 'ext-trunc-notice-1'
    const truncSid = `dev:agent-1:${truncRef}`
    await env.store.upsertSession(deviceId, {
      id: truncSid,
      agentId: 'agent-1',
      title: 'Truncated Sync',
      engineRef: truncRef,
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: t0,
      lastAt: t0 + 100,
    })

    // Hit maxPages=1 truncation -> Page 1 imported, truncated=true, 1 E_EXTERNAL_SYNC_TRUNCATED notice emitted
    const truncRes1 = await env.hub.syncExternalSession(truncSid, { maxPages: 1 })
    assert.equal(truncRes1.truncated, true)
    const truncSnap1 = await env.store.snapshot(truncSid)
    const truncNotices1 = truncSnap1.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_TRUNCATED')
    assert.equal(truncNotices1.length, 1, 'truncated sync must surface a visible E_EXTERNAL_SYNC_TRUNCATED notice')

    // Hit maxPages=1 truncation again immediately (Page 2 imported, still truncated) -> notice MUST be deduplicated (still 1!)
    const truncRes2 = await env.hub.syncExternalSession(truncSid, { maxPages: 1 })
    assert.equal(truncRes2.truncated, true)
    const truncSnap2 = await env.store.snapshot(truncSid)
    const truncNotices2 = truncSnap2.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_TRUNCATED')
    assert.equal(truncNotices2.length, 1, 'repeated truncation within cooldown must be deduplicated')

    // Now open via snapshotSession() -> E_EXTERNAL_SYNC_TRUNCATED notice MUST NOT block lazy catch-up of Page 3!
    const finalTruncSnap = await env.hub.snapshotSession(truncSid)
    const truncUsers = finalTruncSnap.events.filter((e) => e.kind === 'user_message') as Array<{ input: string }>
    assert.deepEqual(
      truncUsers.map((u) => u.input),
      ['Page 1 prompt', 'Page 2 prompt', 'Page 3 prompt'],
      'E_EXTERNAL_SYNC_TRUNCATED notice must not disable subsequent lazy catch-up of remaining pages',
    )

    dev.close()
  } finally {
    await env.close()
  }
})

test('file-head-truncated EOF (>24 MiB: hasMore=false, truncated=true) does not emit false E_EXTERNAL_SYNC_TRUNCATED notices or bump last_at', async () => {
  let fakeNow = Date.now()
  const env = await makeEnv({}, { chiefNow: () => fakeNow })
  try {
    const { deviceId, token } = await env.pairDevice('bigfile-eof-mac')
    const dev = new TestDevice(env, token, 'bigfile-eof-mac')
    await dev.connect()

    const ref = 'ext-bigfile-eof-1'
    const sid = `dev:agent-1:${ref}`
    const tOld = fakeNow - 2 * 24 * 3_600_000 // 2 days ago

    await env.store.upsertSession(deviceId, {
      id: sid,
      agentId: 'agent-1',
      title: 'Huge >24 MiB Transcript',
      engineRef: ref,
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: tOld - 10_000,
      lastAt: tOld,
    })
    await env.store.append(deviceId, sid, makeImportedTurn(sid, ref, 0, tOld, 'Turn 1', 'Reply 1') as never)
    await env.db.query(`UPDATE sessions SET last_at=$1 WHERE id=$2`, [tOld, sid])

    // Simulate >24 MiB transcript already at EOF: `hasMore: false`, `truncated: true`, 0 new events
    dev.handlers.set('node.session.import_history', (p: any) => ({
      events: [],
      nextSourceSeq: typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : 3,
      hasMore: false,
      truncated: true,
      inProgress: false,
      externalState: 'idle',
    }))

    const logsBefore = env.logs.length
    const res1 = await env.hub.syncExternalSession(sid)
    assert.equal(res1.truncated, true, 'response still reports file-head truncated flag honestly')
    assert.equal(res1.importedEvents, 0)

    const snap1 = await env.store.snapshot(sid)
    const truncNotices = snap1.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_TRUNCATED')
    assert.equal(truncNotices.length, 0, 'EOF with hasMore=false must NOT emit E_EXTERNAL_SYNC_TRUNCATED notice')
    assert.equal(Number((await env.store.getRow(sid))?.last_at), tOld, 'EOF no-op sync must NOT bump sessions.last_at')
    assert.ok(
      !env.logs.slice(logsBefore).some((l) => l.includes('external session sync truncated before EOF')),
      'EOF with hasMore=false must NOT log truncated-before-EOF warning',
    )

    // Repeat via periodic catch-up -> still 0 notices and last_at untouched!
    fakeNow += 35 * 60_000
    await env.hub.reconcileExternalSessionsPeriodic({ now: fakeNow })
    const snap2 = await env.store.snapshot(sid)
    assert.equal(snap2.events.filter((e) => e.kind === 'notice').length, 0)
    assert.equal(Number((await env.store.getRow(sid))?.last_at), tOld)

    dev.close()
  } finally {
    await env.close()
  }
})

test('persistent sync failures past cooldown and across Hub restarts do not append duplicate E_EXTERNAL_SYNC_FAILED notices or keep bumping last_at', async () => {
  let fakeNow = Date.now()
  const env = await makeEnv({}, { chiefNow: () => fakeNow })
  try {
    const { deviceId, token } = await env.pairDevice('persist-fail-mac')
    const dev = new TestDevice(env, token, 'persist-fail-mac')
    await dev.connect()

    const ref = 'ext-persist-fail-1'
    const sid = `dev:agent-1:${ref}`
    const t0 = fakeNow - 3_600_000

    await env.store.upsertSession(deviceId, {
      id: sid,
      agentId: 'agent-1',
      title: 'Persistently Failing Transcript',
      engineRef: ref,
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: t0 - 10_000,
      lastAt: t0,
    })
    await env.store.append(deviceId, sid, makeImportedTurn(sid, ref, 0, t0, 'Turn 1', 'Reply 1') as never)
    await env.db.query(`UPDATE sessions SET last_at=$1 WHERE id=$2`, [t0, sid])

    dev.handlers.set('node.session.import_history', () => {
      throw Object.assign(new Error('corrupt transcript file'), { code: 'E_INTERNAL' })
    })

    // 1. First periodic failure appends exactly 1 E_EXTERNAL_SYNC_FAILED notice
    await env.hub.reconcileExternalSessionsPeriodic({ now: fakeNow })
    const rowAfterFirst = await env.store.getRow(sid)
    const snapAfterFirst = await env.store.snapshot(sid)
    const notices1 = snapAfterFirst.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_FAILED')
    assert.equal(notices1.length, 1, 'initial failure should append 1 E_EXTERNAL_SYNC_FAILED notice')
    const lastAtAfterFirst = Number(rowAfterFirst?.last_at)
    const lastSeqAfterFirst = Number(rowAfterFirst?.last_seq)

    // 2. Advance 35 minutes (well past 10m in-memory notice cooldown) and run periodic catch-up again
    fakeNow += 35 * 60_000
    await env.hub.reconcileExternalSessionsPeriodic({ now: fakeNow })
    const rowAfterSecond = await env.store.getRow(sid)
    assert.equal(Number(rowAfterSecond?.last_seq), lastSeqAfterFirst, 'persistent failure past cooldown must NOT append a duplicate notice')
    assert.equal(Number(rowAfterSecond?.last_at), lastAtAfterFirst, 'persistent failure must NOT bump sessions.last_at')

    // 3. Simulate Hub restart (in-memory externalSyncNoticeAt map cleared!) and run periodic catch-up 1 hour later
    ;(env.hub as unknown as { externalSyncNoticeAt: Map<string, number> }).externalSyncNoticeAt.clear()
    fakeNow += 60 * 60_000
    await env.hub.reconcileExternalSessionsPeriodic({ now: fakeNow })
    const rowAfterRestart = await env.store.getRow(sid)
    const snapAfterRestart = await env.store.snapshot(sid)
    assert.equal(
      snapAfterRestart.events.filter((e) => e.kind === 'notice' && (e as any).code === 'E_EXTERNAL_SYNC_FAILED').length,
      1,
      'persistent DB tail dedupe must prevent duplicate notices across Hub restarts',
    )
    assert.equal(Number(rowAfterRestart?.last_at), lastAtAfterFirst, 'persistent failure across restart must NOT resurrect last_at')

    // 4. Advance 8 days past lastAtAfterFirst -> session naturally ages out of the 7-day periodic sweep window!
    fakeNow = lastAtAfterFirst + 8 * 24 * 3_600_000
    const sweepAgedOut = await env.hub.reconcileExternalSessionsPeriodic({ now: fakeNow })
    assert.equal(sweepAgedOut.sessionsChecked, 0, 'permanently failing session must age out of the 7-day periodic sweep')

    dev.close()
  } finally {
    await env.close()
  }
})

test('reconcileExternalSessionsPeriodic runs per-device sweeps in parallel so a stalled device never blocks a healthy device', async () => {
  const now = Date.now()
  const env = await makeEnv({}, { chiefNow: () => now })
  try {
    const pStalled = await env.pairDevice('stalled-dev')
    const pHealthy = await env.pairDevice('healthy-dev')
    const stalledDev = new TestDevice(env, pStalled.token, 'stalled-dev')
    const healthyDev = new TestDevice(env, pHealthy.token, 'healthy-dev')
    await stalledDev.connect()
    await healthyDev.connect()

    const t0 = now - 60_000
    const stalledSid = 'dev:agent-1:ext-stalled-1'
    const healthySid = 'dev:agent-1:ext-healthy-1'

    await env.store.upsertSession(pStalled.deviceId, {
      id: stalledSid,
      agentId: 'agent-1',
      title: 'Stalled Device Session',
      engineRef: 'ext-stalled-1',
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: t0,
      lastAt: t0,
    })
    await env.store.append(pStalled.deviceId, stalledSid, makeImportedTurn(stalledSid, 'ext-stalled-1', 0, t0, 'Stalled T1', 'Stalled R1') as never)

    await env.store.upsertSession(pHealthy.deviceId, {
      id: healthySid,
      agentId: 'agent-1',
      title: 'Healthy Device Session',
      engineRef: 'ext-healthy-1',
      state: 'idle',
      startedBy: 'device',
      writes: false,
      createdAt: t0,
      lastAt: t0,
    })
    await env.store.append(pHealthy.deviceId, healthySid, makeImportedTurn(healthySid, 'ext-healthy-1', 0, t0, 'Healthy T1', 'Healthy R1') as never)

    let releaseStalled!: () => void
    const stalledGate = new Promise<void>((resolve) => { releaseStalled = resolve })
    let stalledStarted = false

    stalledDev.handlers.set('node.session.import_history', async (p: any) => {
      stalledStarted = true
      await stalledGate
      return { events: [], nextSourceSeq: p.afterSourceSeq ?? 3, hasMore: false, truncated: false, inProgress: false, externalState: 'idle' }
    })
    healthyDev.handlers.set('node.session.import_history', (p: any) => {
      const after = typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : -1
      const turn2 = makeImportedTurn(healthySid, 'ext-healthy-1', 4, t0 + 10_000, 'Healthy T2', 'Healthy R2')
      return {
        events: turn2.filter((e) => e.source.seq > after),
        nextSourceSeq: 7,
        hasMore: false,
        truncated: false,
        inProgress: false,
        externalState: 'idle',
      }
    })

    // Start sweep: stalledDev hangs on stalledGate, yet healthyDev MUST catch up immediately in parallel!
    const sweepPromise = env.hub.reconcileExternalSessionsPeriodic({ now })
    await waitFor(() => stalledStarted, 2_000)
    await waitFor(async () => {
      const snap = await env.store.snapshot(healthySid)
      return snap.events.some((e) => e.kind === 'user_message' && (e as any).input === 'Healthy T2')
    }, 2_000)

    // Release stalledDev and verify sweep finishes cleanly
    releaseStalled()
    const summary = await sweepPromise
    assert.equal(summary.devicesScanned, 2)
    assert.equal(summary.sessionsChecked, 2)
    assert.equal(summary.sessionsSynced, 1)

    stalledDev.close()
    healthyDev.close()
  } finally {
    await env.close()
  }
})
