import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, sleep, stopShared, TestDevice } from './helpers.ts'

after(async () => { await stopShared() })

test('session terminal reconciliation: fast restart, reconnect recovery (normal vs abnormal), historical stuck sessions, and scanStuck suppression', async () => {
  const env = await makeEnv()
  try {
    const { deviceId, token } = await env.pairDevice('recon-mac')

    // ── 1) Fast restart while wasOnline === true (new bootId before heartbeat timeout) ──
    const d1 = new TestDevice(env, token, 'recon-mac')
    await d1.connect({ hello: false })
    await d1.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: token,
      client: { kind: 'node', version: '0' },
      node: { ...nodeHello('recon-mac', 1), meta: { bootId: 'boot-1' } },
    })

    // Seed a running session with an open tool call + pending approval request
    const fastSid = 'ses_fast_restart_1'
    await env.store.upsertSession(deviceId, { id: fastSid, agentId: 'agent-1', title: 'Fast restart turn', state: 'idle', startedBy: 'you', writes: true })
    await env.store.append(deviceId, fastSid, [
      { sessionId: fastSid, agentPath: [], kind: 'user_message', input: 'run migration', evidence: 'acknowledged', receivedAt: Date.now() - 20_000 },
      { sessionId: fastSid, agentPath: [], kind: 'turn_started', receivedAt: Date.now() - 19_000 },
      { sessionId: fastSid, agentPath: [], kind: 'tool_call_started', callId: 'tc-fast-1', tool: 'bash', receivedAt: Date.now() - 18_000 },
      { sessionId: fastSid, agentPath: [], kind: 'app_request', requestId: 'req-fast-1', type: 'approval', requestKind: 'approval', receivedAt: Date.now() - 17_000 },
    ] as never)
    assert.equal((await env.store.getRow(fastSid))?.state, 'waiting_user')

    // Reconnect with boot-2 WHILE d1 is STILL OPEN (wasOnline === true)!
    const d2 = new TestDevice(env, token, 'recon-mac')
    await d2.connect({ hello: false })
    await d2.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: token,
      client: { kind: 'node', version: '0' },
      node: { ...nodeHello('recon-mac', 2), meta: { bootId: 'boot-2' } },
    })
    const fastAfter = await env.store.getRow(fastSid)
    assert.equal(fastAfter?.state, 'idle', 'fast restart while wasOnline=true must finalize dead running/waiting turn')
    assert.equal(fastAfter?.turn_active, false)
    const fastSnap = await env.store.snapshot(fastSid)
    assert.ok(fastSnap.events.some((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-fast-1' && (e as any).result === 'failed'))
    assert.ok(fastSnap.events.some((e) => e.kind === 'turn_ended' && (e as any).outcome?.kind === 'aborted'))
    assert.ok(fastSnap.events.some((e) => e.kind === 'app_request_cancelled' && (e as any).requestId === 'req-fast-1'))
    d1.close()

    // ── 2) Same-boot reconnect where turn_ended was lost: device reports normal completion + replyText -> recovered as DONE! ──
    const normSid = 'ses_missed_done_1'
    const crashSid = 'ses_missed_crash_1'
    const extDoneSid = 'dev:agent-1:ext-gmail-1'
    const ext47Sid = 'dev:agent-1:ext-config-47'
    const stillAliveSid = 'ses_genuinely_running_1'
    const tOld = Date.now() - 460 * 60_000 // 460 minutes ago

    await env.store.upsertSession(deviceId, { id: normSid, agentId: 'agent-1', title: 'Normal completion lost turn_ended', state: 'idle', startedBy: 'you', writes: true })
    await env.store.append(deviceId, normSid, [
      { sessionId: normSid, agentPath: [], kind: 'user_message', input: 'Summarize PR', evidence: 'acknowledged', receivedAt: tOld },
      { sessionId: normSid, agentPath: [], kind: 'turn_started', receivedAt: tOld + 10 },
      { sessionId: normSid, agentPath: [], kind: 'tool_call_started', callId: 'tc-norm-1', tool: 'read_file', receivedAt: tOld + 100 },
    ] as never)

    await env.store.upsertSession(deviceId, { id: crashSid, agentId: 'agent-1', title: 'Agent 配置持久化与标签分析', state: 'idle', startedBy: 'you', writes: true })
    await env.store.append(deviceId, crashSid, [
      { sessionId: crashSid, agentPath: [], kind: 'user_message', input: 'Refactor persistence', evidence: 'acknowledged', receivedAt: tOld },
      { sessionId: crashSid, agentPath: [], kind: 'turn_started', receivedAt: tOld + 10 },
      { sessionId: crashSid, agentPath: [], kind: 'tool_call_started', callId: 'tc-47', tool: 'edit_file', receivedAt: tOld + 200 },
    ] as never)

    // External imported session (1 turn, 4 tool calls, missing final reply & turn_ended)
    await env.store.upsertSession(deviceId, { id: extDoneSid, agentId: 'agent-1', title: 'Gmail Integration And User Onboarding Improvement', engineRef: 'ext-gmail-1', state: 'idle', startedBy: 'device', writes: false })
    await env.store.append(deviceId, extDoneSid, [
      { sessionId: extDoneSid, agentPath: [], kind: 'user_message', input: 'Improve Gmail onboarding', evidence: 'conversation', receivedAt: tOld, source: { streamId: 'import:ext-gmail-1', seq: 0, index: 0 } },
      { sessionId: extDoneSid, agentPath: [], kind: 'turn_started', receivedAt: tOld + 10, source: { streamId: 'import:ext-gmail-1', seq: 1, index: 0 } },
      { sessionId: extDoneSid, agentPath: [], kind: 'tool_call_started', callId: 'gm-1', tool: 'read_file', receivedAt: tOld + 100, source: { streamId: 'import:ext-gmail-1', seq: 2, index: 0 } },
      { sessionId: extDoneSid, agentPath: [], kind: 'tool_call_ended', callId: 'gm-1', result: 'ok', receivedAt: tOld + 200, source: { streamId: 'import:ext-gmail-1', seq: 3, index: 0 } },
    ] as never)

    // External imported session whose transcript file vanished after 47 tool calls (aborted)
    await env.store.upsertSession(deviceId, { id: ext47Sid, agentId: 'agent-1', title: 'Historical 47-tool external session', engineRef: 'ext-config-47', state: 'idle', startedBy: 'device', writes: false })
    await env.store.append(deviceId, ext47Sid, [
      { sessionId: ext47Sid, agentPath: [], kind: 'user_message', input: 'Edit 5 files', evidence: 'conversation', receivedAt: tOld, source: { streamId: 'import:ext-config-47', seq: 0, index: 0 } },
      { sessionId: ext47Sid, agentPath: [], kind: 'turn_started', receivedAt: tOld + 10, source: { streamId: 'import:ext-config-47', seq: 1, index: 0 } },
      { sessionId: ext47Sid, agentPath: [], kind: 'tool_call_started', callId: 'cfg-47', tool: 'edit_file', receivedAt: tOld + 100, source: { streamId: 'import:ext-config-47', seq: 2, index: 0 } },
    ] as never)

    // Session genuinely still running on device (must stay running & fire agent_stuck when silent!)
    await env.store.upsertSession(deviceId, { id: stillAliveSid, agentId: 'agent-1', title: 'Truly running long build', state: 'idle', startedBy: 'you', writes: true })
    await env.store.append(deviceId, stillAliveSid, [
      { sessionId: stillAliveSid, agentPath: [], kind: 'user_message', input: 'Long build', evidence: 'acknowledged', receivedAt: tOld },
      { sessionId: stillAliveSid, agentPath: [], kind: 'turn_started', receivedAt: tOld + 10 },
    ] as never)

    // Push last_at far in the past to simulate 460-minute historical stuck rows
    await env.db.query(`UPDATE sessions SET last_at=$1 WHERE id = ANY($2::text[])`, [tOld, [normSid, crashSid, extDoneSid, ext47Sid, stillAliveSid]])

    // Disconnect d2 and reconnect d3 (SAME bootId = 'boot-2') with authoritative `node.sessions.status` + `node.session.import_history`
    d2.close()
    await sleep(80)
    const d3 = new TestDevice(env, token, 'recon-mac')
    d3.handlers.set('node.sessions.status', (p: any) => ({
      statuses: (p.sessions as any[]).map((q) => {
        if (q.sessionId === normSid) {
          return {
            sessionId: normSid,
            state: 'idle',
            source: 'digest',
            outcome: 'completed',
            endedAt: tOld + 5_000,
            replyText: 'PR summarized successfully with 3 action items.',
            digestTurnCount: 1,
          }
        }
        if (q.sessionId === crashSid) {
          return {
            sessionId: crashSid,
            state: 'idle',
            source: 'runtime',
            outcome: 'failed',
            reason: 'CLI process exited with SIGKILL',
            endedAt: tOld + 9_000,
          }
        }
        if (q.sessionId === extDoneSid) {
          return {
            sessionId: extDoneSid,
            state: 'idle',
            source: 'transcript',
            outcome: 'completed',
            endedAt: tOld + 4_000,
            replyText: 'Gmail integration and onboarding flow completed.',
            hasExternalTranscript: true,
          }
        }
        if (q.sessionId === ext47Sid) {
          return {
            sessionId: ext47Sid,
            state: 'idle',
            source: 'transcript',
            outcome: 'aborted',
            reason: 'external transcript ended mid-tool without reply',
            endedAt: tOld + 8_000,
            hasExternalTranscript: true,
          }
        }
        if (q.sessionId === stillAliveSid) {
          return { sessionId: stillAliveSid, state: 'running', source: 'runtime' }
        }
        return { sessionId: q.sessionId, state: 'missing', source: 'none', outcome: 'aborted' }
      }),
    }))
    d3.handlers.set('node.session.import_history', (p: any) => {
      if (p.engineRef === 'ext-gmail-1') {
        return {
          title: 'Gmail Integration And User Onboarding Improvement',
          events: [
            { sessionId: p.sessionId, agentPath: [], kind: 'text_delta', text: 'Gmail integration and onboarding flow completed.', receivedAt: tOld + 4_000, source: { streamId: 'import:ext-gmail-1', seq: 4, index: 0 } },
            { sessionId: p.sessionId, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: tOld + 4_000, source: { streamId: 'import:ext-gmail-1', seq: 4, index: 1 } },
          ],
          nextSourceSeq: 4,
          hasMore: false,
          truncated: false,
          inProgress: false,
          externalState: 'idle',
        }
      }
      // ext-config-47 returns 0 new lines, idle -> healOpenImportTurnIfNeeded closes abnormally
      return {
        events: [],
        nextSourceSeq: Math.max(0, p.afterSourceSeq ?? 2),
        hasMore: false,
        truncated: false,
        inProgress: false,
        externalState: 'idle',
      }
    })
    d3.handlers.set('node.session.digest_pull', () => ({ entries: [], throughSeq: 0, hasMore: false }))

    await d3.connect({ hello: false })
    await d3.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: token,
      client: { kind: 'node', version: '0' },
      node: {
        ...nodeHello('recon-mac', 3),
        activeSessions: [{ sessionId: stillAliveSid, state: 'running', startedBy: 'you' }],
        pendingOutboxSessions: [],
        meta: { bootId: 'boot-2' },
      },
    })

    // Wait for async post-connect reconciliation to settle all 4 stuck sessions
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const states = await Promise.all([normSid, crashSid, extDoneSid, ext47Sid].map((id) => env.store.getRow(id).then((r) => r?.state)))
      if (states.every((s) => s === 'idle')) break
      await sleep(50)
    }
    await env.core.chief.idle()

    // Verify normSid: normal completion + recovered reply summary + digest captured!
    const normRow = await env.store.getRow(normSid)
    assert.equal(normRow?.state, 'idle')
    assert.equal(normRow?.last_turn_reason, 'done')
    assert.match(String(normRow?.last_preview), /PR summarized successfully/)
    const normSnap = await env.store.snapshot(normSid)
    assert.ok(normSnap.events.some((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-norm-1' && (e as any).result === 'ok'))
    assert.ok(normSnap.events.some((e) => e.kind === 'turn_ended' && (e as any).outcome?.kind === 'completed'))
    const normDigest = await env.core.chief.digest.query({ session: normSid, limit: 5, detail: 'entries' })
    assert.equal(normDigest.items[0]?.entries.length, 1)
    assert.equal(normDigest.items[0]?.entries[0]?.outcome, 'done')
    assert.match(String(normDigest.items[0]?.entries[0]?.replySummary), /PR summarized successfully/)

    // Verify crashSid: abnormal interruption (failed + E_RUNTIME_EXITED notice + failed tool end)
    const crashRow = await env.store.getRow(crashSid)
    assert.equal(crashRow?.state, 'idle')
    assert.equal(crashRow?.last_turn_reason, 'error')
    const crashSnap = await env.store.snapshot(crashSid)
    assert.ok(crashSnap.events.some((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-47' && (e as any).result === 'failed'))
    assert.ok(crashSnap.events.some((e) => e.kind === 'turn_ended' && (e as any).outcome?.kind === 'failed'))
    assert.ok(crashSnap.events.some((e) => e.kind === 'notice' && (e as any).code === 'E_RUNTIME_EXITED'))

    // Verify extDoneSid: recovered final reply + completed!
    const extDoneRow = await env.store.getRow(extDoneSid)
    assert.equal(extDoneRow?.state, 'idle')
    assert.equal(extDoneRow?.last_turn_reason, 'done')
    assert.match(String(extDoneRow?.last_preview), /Gmail integration and onboarding flow completed/)

    // Verify ext47Sid: settled cleanly to idle!
    const ext47Row = await env.store.getRow(ext47Sid)
    assert.equal(ext47Row?.state, 'idle')
    assert.equal(ext47Row?.turn_active, false)

    // Verify stillAliveSid stayed running -> scanStuck fires agent_stuck ONLY for stillAliveSid!
    assert.equal((await env.store.getRow(stillAliveSid))?.state, 'running')
    const beforeStuck = env.core.chief.events.lastId
    const stuckCount = await env.core.chief.scanStuck()
    const stuckEvs = env.core.chief.events.since(beforeStuck).events.filter((e) => e.kind === 'agent_stuck')
    assert.equal(stuckCount, 1)
    assert.deepEqual(stuckEvs.map((e) => e.sessionId), [stillAliveSid])

    // ── 3) Offline paired device is preserved across offline sweeps; only revoked/orphan devices are auto-finalized ──
    const offDev = await env.pairDevice('offline-mac')
    const zeroTurnSid = 'ses_zero_turn_494m'
    const t494 = Date.now() - 494 * 60_000
    await env.store.upsertSession(offDev.deviceId, { id: zeroTurnSid, agentId: 'agent-1', title: '0-turn stuck session', state: 'idle', startedBy: 'you', writes: false })
    await env.store.append(offDev.deviceId, zeroTurnSid, [
      { sessionId: zeroTurnSid, agentPath: [], kind: 'turn_started', receivedAt: t494 },
    ] as never)
    await env.db.query(`UPDATE sessions SET last_at=$2 WHERE id=$1`, [zeroTurnSid, t494])
    await env.db.query(
      `INSERT INTO device_presence(device_id, state, last_seen_at, offline_since, revision) VALUES ($1,'offline',$2,$2,1)
       ON CONFLICT (device_id) DO UPDATE SET state='offline', offline_since=$2`,
      [offDev.deviceId, t494],
    )
    await env.hub.loadPresence()

    // Healthy (non-revoked) offline device must NOT be prematurely aborted so local work can finish and resync on reconnect.
    const healedWhilePaired = await env.hub.reconcileStaleSessions({ startupOnlyOffline: true })
    assert.equal(healedWhilePaired, 0)
    assert.equal(await env.hub.reconcileStaleSession(zeroTurnSid), false)
    assert.equal((await env.store.getRow(zeroTurnSid))?.state, 'running')

    // Once the device is revoked (cannot reconnect), offline sweep heals the stale session cleanly.
    await env.auth.revokeDevice({ kind: 'admin' }, offDev.deviceId, 'test_revoked')
    const healed = await env.hub.reconcileStaleSessions({ startupOnlyOffline: true })
    assert.ok(healed >= 1)
    const zeroAfter = await env.store.getRow(zeroTurnSid)
    assert.equal(zeroAfter?.state, 'idle')
    assert.equal(zeroAfter?.turn_active, false)
    assert.equal(zeroAfter?.last_turn_reason, 'error')
    const zeroSnap = await env.store.snapshot(zeroTurnSid)
    assert.ok(zeroSnap.events.some((e) => e.kind === 'notice' && (e as any).code === 'E_DEVICE_OFFLINE'))

    // ── 4) pendingOutboxSessions protects an offline-completed turn from premature abort on new boot ──
    const outboxSid = 'ses_outbox_protected_1'
    await env.store.upsertSession(deviceId, { id: outboxSid, agentId: 'agent-1', title: 'Offline finish in outbox', state: 'idle', startedBy: 'you', writes: true })
    await env.store.append(deviceId, outboxSid, [
      { sessionId: outboxSid, agentPath: [], kind: 'user_message', input: 'Finish while offline', evidence: 'acknowledged', receivedAt: Date.now() - 10_000 },
      { sessionId: outboxSid, agentPath: [], kind: 'turn_started', receivedAt: Date.now() - 9_900 },
    ] as never)
    d3.close()
    await sleep(60)
    const d4 = new TestDevice(env, token, 'recon-mac')
    d4.handlers.set('node.sessions.status', () => ({ statuses: [{ sessionId: outboxSid, state: 'flushing', source: 'outbox', outboxPending: 2 }] }))
    await d4.connect({ hello: false })
    await d4.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: token,
      client: { kind: 'node', version: '0' },
      node: {
        ...nodeHello('recon-mac', 4),
        activeSessions: [],
        pendingOutboxSessions: [outboxSid],
        meta: { bootId: 'boot-3' },
      },
    })
    await sleep(100)
    // Must STILL be running while waiting for outbox flush (NOT aborted!)
    assert.equal((await env.store.getRow(outboxSid))?.state, 'running')
    // Outbox flushes the real completed reply + turn_ended!
    await d4.rpc('core.events.append', {
      sessionId: outboxSid,
      events: [
        { sessionId: outboxSid, agentPath: [], kind: 'text_delta', text: 'Completed cleanly while offline!', receivedAt: Date.now(), source: { streamId: 'st-off', seq: 1, index: 0 } },
        { sessionId: outboxSid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st-off', seq: 2, index: 0 } },
      ],
    })
    const outboxAfter = await env.store.getRow(outboxSid)
    assert.equal(outboxAfter?.state, 'idle')
    assert.equal(outboxAfter?.last_turn_reason, 'done')
    assert.match(String(outboxAfter?.last_preview), /Completed cleanly while offline/)

    // ── 5) Already-reconciled 0-char external session (poisoned with source_stream=NULL closure) self-heals on open/reconnect,
    //       AND overnight reconciliation preserves real historical end timestamps instead of stamping Date.now()! ──
    const poisonedSid = 'dev:agent-1:ext-gmail-poisoned'
    const tNightStart = Date.now() - 11 * 60 * 60_000
    const tNightEnd = tNightStart + 16 * 60_000
    await env.store.upsertSession(deviceId, {
      id: poisonedSid,
      agentId: 'agent-1',
      title: 'Gmail Integration And User Onboarding Improvement',
      engineRef: 'ext-gmail-poisoned',
      state: 'idle',
      startedBy: 'device',
      writes: false,
    })
    // Simulate mid-turn import (4 tool calls) followed by a broken earlier reconciliation with source_stream=NULL at Date.now()!
    await env.store.append(deviceId, poisonedSid, [
      { sessionId: poisonedSid, agentPath: [], kind: 'user_message', input: 'Improve Gmail onboarding', evidence: 'conversation', receivedAt: tNightStart, source: { streamId: 'import:ext-gmail-poisoned', seq: 0, index: 0 } },
      { sessionId: poisonedSid, agentPath: [], kind: 'turn_started', receivedAt: tNightStart, source: { streamId: 'import:ext-gmail-poisoned', seq: 1, index: 0 } },
      { sessionId: poisonedSid, agentPath: [], kind: 'tool_call_started', callId: 'g-tc-1', tool: 'read_file', receivedAt: tNightStart + 1_000, source: { streamId: 'import:ext-gmail-poisoned', seq: 2, index: 0 } },
    ] as never)
    await env.store.append(null, poisonedSid, [
      { sessionId: poisonedSid, agentPath: [], kind: 'tool_call_ended', callId: 'g-tc-1', result: 'failed', receivedAt: Date.now() - 60_000 },
      { sessionId: poisonedSid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'aborted' }, receivedAt: Date.now() - 60_000 },
      { sessionId: poisonedSid, agentPath: [], kind: 'notice', tone: 'warn', code: 'E_SESSION_RECONCILED', receivedAt: Date.now() - 60_000 },
    ] as never)
    assert.equal((await env.store.getRow(poisonedSid))?.state, 'idle')
    assert.equal((await env.store.getRow(poisonedSid))?.last_turn_reason, 'cancelled')
    assert.ok(!String((await env.store.getRow(poisonedSid))?.last_preview ?? '').includes('已完成 Gmail'))

    d4.handlers.set('node.session.import_history', (p: any) => {
      if (p.engineRef === 'ext-gmail-poisoned') {
        assert.equal(p.afterSourceSeq, 2, 'must resume incrementally from last real import source_seq=2')
        return {
          events: [
            { sessionId: poisonedSid, agentPath: [], kind: 'tool_call_ended', callId: 'g-tc-1', result: 'ok', receivedAt: tNightStart + 2_000, source: { streamId: 'import:ext-gmail-poisoned', seq: 3, index: 0 } },
            { sessionId: poisonedSid, agentPath: [], kind: 'text_delta', text: '已完成 Gmail 信息源引导改造并验证通过。', receivedAt: tNightEnd, source: { streamId: 'import:ext-gmail-poisoned', seq: 4, index: 0 } },
            { sessionId: poisonedSid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: tNightEnd, source: { streamId: 'import:ext-gmail-poisoned', seq: 4, index: 1 } },
          ],
          nextSourceSeq: 4,
          hasMore: false,
          truncated: false,
          inProgress: false,
          externalState: 'idle',
        }
      }
      return { events: [], nextSourceSeq: Math.max(0, p.afterSourceSeq ?? 0), hasMore: false, truncated: false, inProgress: false, externalState: 'idle' }
    })

    // Opening the already-idle 0-char external session in the UI MUST catch up the remaining transcript tail & reply!
    const healedSnap = await env.hub.snapshotSession(poisonedSid)
    assert.equal(healedSnap.session.state, 'idle')
    assert.equal(healedSnap.session.lastTurnReason, 'done')
    assert.match(String(healedSnap.session.lastPreview), /已完成 Gmail 信息源引导改造并验证通过/)
    assert.ok(healedSnap.events.some((e) => e.kind === 'text_delta' && String((e as any).text).includes('已完成 Gmail 信息源引导改造并验证通过')))
    const healedDigest = await env.core.chief.digest.query({ session: poisonedSid, limit: 5, detail: 'entries' })
    assert.ok(healedDigest.items[0]?.entries.some((e) => e.outcome === 'done' && String(e.replySummary).includes('已完成 Gmail 信息源引导改造并验证通过')))

    // Verify authentic timestamp preservation on overnight live crash reconciliation (must NOT stamp wall-clock Date.now()!)
    const overnightSid = 'ses_overnight_timestamp_honest'
    await env.store.upsertSession(deviceId, { id: overnightSid, agentId: 'agent-1', title: 'Overnight crash', state: 'idle', startedBy: 'you', writes: false })
    await env.store.append(deviceId, overnightSid, [
      { sessionId: overnightSid, agentPath: [], kind: 'user_message', input: 'Run overnight', evidence: 'acknowledged', receivedAt: tNightStart },
      { sessionId: overnightSid, agentPath: [], kind: 'turn_started', receivedAt: tNightStart },
      { sessionId: overnightSid, agentPath: [], kind: 'tool_call_started', callId: 'ov-1', tool: 'bash', receivedAt: tNightStart + 30_000 },
    ] as never)
    d4.handlers.set('node.sessions.status', () => ({
      statuses: [{ sessionId: overnightSid, state: 'missing', source: 'none', outcome: 'aborted', reason: 'no_active_runtime' }],
    }))
    const settledOvernight = await env.hub.reconcileStaleSession(overnightSid)
    assert.equal(settledOvernight, true)
    const ovSnap = await env.store.snapshot(overnightSid)
    const ovEnd = ovSnap.events.find((e) => e.kind === 'turn_ended')
    const ovNotice = ovSnap.events.find((e) => e.kind === 'notice' && (e as any).code === 'E_SESSION_RECONCILED')
    assert.equal(ovEnd?.receivedAt, tNightStart + 30_000, 'turn_ended must anchor to last real turn event, NOT Date.now()')
    assert.equal(ovNotice?.receivedAt, tNightStart + 30_000, 'reconciliation notice must anchor to endedAt, NOT Date.now()')

    d4.close()
  } finally {
    await env.close()
  }
})

test('PG-safe sanitization: core.events.append, upsertSession, and digest handle NUL bytes (Vite \\u0000) and lone surrogates without SQLSTATE 22P05/22021', async () => {
  const env = await makeEnv()
  try {
    const { deviceId, token } = await env.pairDevice('nul-mac')
    const dev = new TestDevice(env, token, 'nul-mac')
    await dev.connect()

    const sid = 'ses_vite_nul_pg_safe'
    await env.store.upsertSession(deviceId, {
      id: sid,
      agentId: 'agent-1',
      title: 'Build \u0000vite web\uD83D',
      state: 'idle',
      startedBy: 'you',
      writes: true,
    })

    // Reproduce the exact Vite Rollup virtual-module NUL byte (`\u0000vite/preload-helper.js`) that triggered PG 22P05,
    // alongside a valid literal `\\u0000` code snippet that MUST be preserved verbatim.
    const now = Date.now()
    const appendRes = await dev.rpc('core.events.append', {
      sessionId: sid,
      events: [
        { sessionId: sid, agentPath: [], kind: 'user_message', input: 'npm run build', evidence: 'acknowledged', receivedAt: now, source: { streamId: 'st-nul', seq: 1, index: 0 } },
        { sessionId: sid, agentPath: [], kind: 'turn_started', receivedAt: now + 1, source: { streamId: 'st-nul', seq: 2, index: 0 } },
        { sessionId: sid, agentPath: [], kind: 'tool_call_started', callId: 'c_vite', tool: 'bash', receivedAt: now + 2, source: { streamId: 'st-nul', seq: 3, index: 0 } },
        {
          sessionId: sid,
          agentPath: [],
          kind: 'tool_call_ended',
          callId: 'c_vite',
          result: 'ok',
          content: [
            { type: 'text', text: 'transforming (14) \u0000vite/preload-helper.js\n✓ built in 1.5s\uD83D' },
            { type: 'text', text: 'const sep = "\\u0000"' },
          ],
          receivedAt: now + 3,
          source: { streamId: 'st-nul', seq: 4, index: 0 },
        },
        { sessionId: sid, agentPath: [], kind: 'text_delta', text: 'Build succeeded (\u0000clean 🚀)!', receivedAt: now + 4, source: { streamId: 'st-nul', seq: 5, index: 0 } },
        { sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: now + 5, source: { streamId: 'st-nul', seq: 6, index: 0 } },
      ],
    })
    assert.equal((appendRes as any).accepted, 6)

    const row = await env.store.getRow(sid)
    assert.equal(row?.title, 'Build vite web\uFFFD')
    assert.equal(row?.state, 'idle')
    assert.equal(row?.last_turn_reason, 'done')
    assert.equal(row?.last_preview, 'Build succeeded (clean 🚀)!')

    const snap = await env.store.snapshot(sid)
    const toolEnd = snap.events.find((e) => e.kind === 'tool_call_ended') as any
    assert.equal(toolEnd.content[0].text, 'transforming (14) vite/preload-helper.js\n✓ built in 1.5s\uFFFD')
    assert.equal(toolEnd.content[1].text, 'const sep = "\\u0000"')

    // Verify digest.push also strips NUL bytes cleanly in both head and entries
    await env.core.chief.idle()
    await dev.rpc('core.digest.push', {
      head: {
        sessionId: sid,
        agentId: 'agent-1',
        privacy: 'normal',
        turnCount: 2,
        rollingSummary: 'Rolling \u0000ok',
        topics: ['vite\u0000build'],
        lastEventSeq: 6,
        digestState: 'fresh',
      },
      entries: [
        {
          sessionId: sid,
          turn: 2,
          queryText: 'Check \u0000vite',
          replyText: 'All \u0000clear!',
          replyLen: 11,
          replyTruncated: false,
          outcome: 'done',
          startedAt: now + 10,
          endedAt: now + 20,
        },
      ],
    })
    const dig = await env.core.chief.digest.query({ session: sid, limit: 5, detail: 'entries' })
    assert.ok(dig.items[0]?.entries.some((e) => e.turn === 2 && String(e.replySummary).includes('All clear!')))

    dev.close()
  } finally {
    await env.close()
  }
})

test('core.outbox.drained only reconciles post-reconnect pendingOutboxSessions and never prematurely aborts live streaming turns', async () => {
  const env = await makeEnv()
  try {
    const { deviceId, token } = await env.pairDevice('live-drain-dev')
    const dev = new TestDevice(env, token, 'live-drain-dev')
    let statusCalls: Array<{ sessionIds: string[] }> = []
    dev.handlers.set('node.sessions.status', (p: any) => {
      statusCalls.push({ sessionIds: (p.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId) })
      // Simulate an older/buggy runtime momentarily reporting idle mid-turn (the exact opsd-shift failure mode)
      return {
        statuses: (p.sessions as Array<{ sessionId: string }>).map((s) => ({
          sessionId: s.sessionId,
          state: 'idle',
          source: 'runtime',
          outcome: 'aborted',
          reason: 'runtime_idle_without_turn_end',
        })),
      }
    })
    await dev.connect({ hello: false })
    await dev.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: token,
      client: { kind: 'node', version: '0' },
      node: {
        ...nodeHello('live-drain-dev', 1),
        activeSessions: [],
        pendingOutboxSessions: [],
        meta: { bootId: 'boot-live-1' },
      },
    })

    // 1) Newly created Project Bot kickoff turn streaming normally while online:
    //    Even if an older node emits `core.outbox.drained` right after flushing text_delta (before turn_ended),
    //    Hub MUST ignore it because this session was not in `pendingOutboxSessions`!
    const liveSid = 'ses_opsd_shift_kickoff_1'
    const t0 = Date.now()
    await env.store.upsertSession(deviceId, { id: liveSid, agentId: 'agent-1', title: 'opsd-shift 管家', state: 'idle', startedBy: 'you', writes: false })
    await dev.rpc('core.events.append', {
      sessionId: liveSid,
      events: [
        { sessionId: liveSid, agentPath: [], kind: 'turn_started', receivedAt: t0, source: { streamId: 'st-kick', seq: 1, index: 0 } },
        { sessionId: liveSid, agentPath: [], kind: 'reasoning', messageId: '1:a1', content: { kind: 'text', text: '核对项目配置。' }, receivedAt: t0 + 500, source: { streamId: 'st-kick', seq: 2, index: 0 } },
        { sessionId: liveSid, agentPath: [], kind: 'text_delta', messageId: '1:a1', text: '当前一切就绪，等你直接交代任务。', receivedAt: t0 + 1800, source: { streamId: 'st-kick', seq: 3, index: 0 } },
      ],
    })
    assert.equal((await env.store.getRow(liveSid))?.state, 'running')

    // Send unsolicited live `core.outbox.drained` (simulating pre-fix DeviceNode live streaming)
    dev.raw(JSON.stringify({ type: 'notification', method: 'core.outbox.drained', params: { sessionIds: [liveSid], at: t0 + 1810 } }))
    await sleep(80)
    assert.equal(statusCalls.length, 0, 'Hub must NOT probe node.sessions.status on normal live core.outbox.drained')
    assert.equal((await env.store.getRow(liveSid))?.state, 'running', 'live kickoff turn must remain running until turn_ended')

    // Real turn_ended(completed) arrives 200ms later -> settles cleanly as done with ZERO E_SESSION_RECONCILED!
    await dev.rpc('core.events.append', {
      sessionId: liveSid,
      events: [
        { sessionId: liveSid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: t0 + 2000, source: { streamId: 'st-kick', seq: 4, index: 0 } },
      ],
    })
    const liveRow = await env.store.getRow(liveSid)
    assert.equal(liveRow?.state, 'idle')
    assert.equal(liveRow?.last_turn_reason, 'done')
    const liveSnap = await env.store.snapshot(liveSid)
    assert.equal(
      liveSnap.events.some((e) => e.kind === 'notice' && (e as any).code === 'E_SESSION_RECONCILED'),
      false,
      'normally completed kickoff turn must never carry E_SESSION_RECONCILED',
    )

    // 2) Legitimate post-reconnect pendingOutboxSessions: when a session genuinely had offline backlog
    //    declared in core.hello.node.pendingOutboxSessions and its turn died (no turn_ended in outbox),
    //    core.outbox.drained STILL reconciles it accurately as E_SESSION_RECONCILED!
    const deadSid = 'ses_reconnect_dead_1'
    await env.store.upsertSession(deviceId, { id: deadSid, agentId: 'agent-1', title: 'Dead after reconnect', state: 'idle', startedBy: 'you', writes: false })
    await env.store.append(deviceId, deadSid, [
      { sessionId: deadSid, agentPath: [], kind: 'turn_started', receivedAt: t0 - 10_000 },
      { sessionId: deadSid, agentPath: [], kind: 'tool_call_started', callId: 'tc-dead-1', tool: 'bash', receivedAt: t0 - 9_000 },
    ] as never)
    dev.close()
    await sleep(60)

    statusCalls = []
    const dev2 = new TestDevice(env, token, 'live-drain-dev')
    dev2.handlers.set('node.sessions.status', (p: any) => {
      statusCalls.push({ sessionIds: (p.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId) })
      return {
        statuses: (p.sessions as Array<{ sessionId: string }>).map((s) => ({
          sessionId: s.sessionId,
          state: 'missing',
          source: 'none',
          outcome: 'aborted',
          reason: 'no_active_runtime',
        })),
      }
    })
    await dev2.connect({ hello: false })
    await dev2.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: token,
      client: { kind: 'node', version: '0' },
      node: {
        ...nodeHello('live-drain-dev', 2),
        activeSessions: [],
        pendingOutboxSessions: [deadSid],
        meta: { bootId: 'boot-live-2' },
      },
    })
    await sleep(60)
    // Deferred during initial connect probe because it was in pendingOutboxSessions
    assert.equal((await env.store.getRow(deadSid))?.state, 'running')
    assert.equal(statusCalls.length, 0)

    // Once outbox drains without delivering turn_ended, core.outbox.drained reconciles deadSid cleanly
    dev2.raw(JSON.stringify({ type: 'notification', method: 'core.outbox.drained', params: { sessionIds: [deadSid], at: Date.now() } }))
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && (await env.store.getRow(deadSid))?.state === 'running') {
      await sleep(30)
    }
    assert.equal(statusCalls.length, 1)
    assert.deepEqual(statusCalls[0]?.sessionIds, [deadSid])
    const deadRow = await env.store.getRow(deadSid)
    assert.equal(deadRow?.state, 'idle')
    assert.equal(deadRow?.last_turn_reason, 'cancelled')
    const deadSnap = await env.store.snapshot(deadSid)
    assert.ok(deadSnap.events.some((e) => e.kind === 'notice' && (e as any).code === 'E_SESSION_RECONCILED'))

    dev2.close()
  } finally {
    await env.close()
  }
})
