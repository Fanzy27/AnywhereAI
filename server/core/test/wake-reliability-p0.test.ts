/**
 * P0 Wake-up Reliability, Two-Phase Queue Ack, Zombie Loop Prevention, Per-Target Quiet Isolation,
 * Cascade/Cycle Breakers, and SQL-SSOT Daily Ticks Test Suite.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { wakeInputId } from '../src/chief/wake-dispatcher.ts'
import { makeEnv, stopShared, TestDevice, waitFor } from './helpers.ts'

after(async () => { await stopShared() })

test('Core-side Two-Phase Queue Ack: landed=queue holds delivered until turn starts, drops on withdraw, and safely requeues on runtime_restarted', async () => {
  const fixedNow = Date.parse('2026-12-10T14:00:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => fixedNow })
  const pair = await env.pairDevice('qack-host')
  const dev = new TestDevice(env, pair.token, 'qack-host')
  dev.agents = [
    { id: 'chief', kind: 'super', name: 'Anywhere', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false } },
  ]
  let sendBehavior: 'queue' | 'prompt' = 'queue'
  const receivedSends: Array<{ inputId: string; text: string }> = []
  dev.handlers.set('node.session.open', (p: any) => ({
    session: {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? `t-${p.sessionId}`,
      cwd: p.cwd ?? '/tmp/w',
      state: 'idle',
      startedBy: p.startedBy ?? 'user',
      writes: p.writes ?? true,
      queued: 0,
      privacy: p.privacy ?? 'normal',
      kind: 'normal',
      createdAt: Date.now(),
      lastAt: Date.now(),
      lastSeq: 0,
      turnCount: 0,
    },
    engineRef: `eng:${p.sessionId}`,
  }))
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.configure', () => ({ ok: true }))
  dev.handlers.set('node.lease.acquire', (p: any) => ({ lease: { leaseId: `ls_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd ?? '/tmp/w', sessionId: p.sessionId, acquiredAt: Date.now() } }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.session.withdraw', (p: any) => ({
    withdrawn: true,
    queue: { sessionId: p.sessionId, revision: 100, items: [] },
  }))
  dev.handlers.set('node.session.stop', (p: any) => {
    void env.store.setQueue(pair.deviceId, { sessionId: p.sessionId, revision: 200, items: [] })
    return { stopped: true, droppedInputs: 1 }
  })
  dev.handlers.set('node.session.send', (p: any) => {
    receivedSends.push({ inputId: p.inputId, text: p.text })
    return sendBehavior === 'queue'
      ? { sessionId: p.sessionId, inputId: p.inputId, landed: 'queue', queued: true }
      : { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  try {
    await dev.connect()
    const opened = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'chief', mode: 'new' },
    })
    assert.equal(opened.status, 201)
    const chiefSid = opened.body.session.id as string

    // 1. Enqueue Wake A while session is busy -> lands in 'queue' -> stays 'delivered' (queuedInSession=true), NOT prematurely acked!
    const wakeAId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 85,
      dedupeKey: 'qack-wake-a',
      text: 'Queued Wake A',
      taintLevel: 'external_untrusted',
      correlationId: 'corr-a',
    })
    assert.ok(wakeAId)
    await waitFor(async () => {
      if (receivedSends.length < 1) return false
      const r = (await env.db.query<{ queued: string | null }>(
        `SELECT payload->>'queuedInSession' AS queued FROM chief_wakes WHERE id = $1`,
        [wakeAId],
      )).rows[0]
      return r?.queued === 'true'
    }, 5_000)

    const rowA1 = (await env.db.query<{ status: string; payload: any; taint_level: string }>(
      `SELECT status, payload, taint_level FROM chief_wakes WHERE id = $1`,
      [wakeAId],
    )).rows[0]
    assert.equal(rowA1?.status, 'delivered', 'landed=queue MUST hold wake in delivered until execution starts')
    assert.equal(rowA1?.payload?.queuedInSession, true)
    assert.equal(rowA1?.taint_level, 'external_untrusted')
    // R3 P0-5: Queued untrusted wake MUST NOT poison the currently running clean turn before Phase-2 start!
    assert.equal(
      await env.hub.sessionTaint.getEffectiveTaint(chiefSid),
      'user_local',
      'queued untrusted wake must defer taint stamping until execution actually starts',
    )

    // 2. Host runtime restarts BEFORE Wake A ever emitted user_message/turn_active -> finalizeInterruptedSessions requeues it cleanly!
    sendBehavior = 'prompt'
    await env.hub.finalizeInterruptedSessions(pair.deviceId, 'runtime_restarted')

    // Re-delivery after restart succeeds (deliveries cache was reset!) and transitions to 'acked' on landed='prompt'!
    await waitFor(async () => {
      const r = (await env.db.query<{ status: string; taint_level: string; correlation_id: string; payload: any }>(
        `SELECT status, taint_level, correlation_id, payload FROM chief_wakes WHERE id = $1`,
        [wakeAId],
      )).rows[0]
      return r?.status === 'acked'
    }, 5_000)
    assert.equal(receivedSends.length, 2, 'requeued wake MUST be re-delivered after runtime restart')
    const rowA2 = (await env.db.query<{ taint_level: string; correlation_id: string; payload: any }>(
      `SELECT taint_level, correlation_id, payload FROM chief_wakes WHERE id = $1`,
      [wakeAId],
    )).rows[0]
    assert.equal(rowA2?.taint_level, 'external_untrusted', 'taint_level preserved across requeue')
    assert.equal(rowA2?.correlation_id, 'corr-a', 'correlation_id preserved across requeue')
    assert.equal(rowA2?.payload?.requeueAttempts, 1)

    // 3. Wake B lands in queue, then user_message with matching inputId arrives -> Phase 2 confirms -> status='acked'!
    sendBehavior = 'queue'
    const wakeBId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 85,
      dedupeKey: 'qack-wake-b',
      text: 'Queued Wake B',
    })
    assert.ok(wakeBId)
    await waitFor(() => receivedSends.length === 3, 5_000)
    await env.store.append(pair.deviceId, chiefSid, [{
      sessionId: chiefSid,
      agentPath: [],
      kind: 'user_message',
      evidence: 'acknowledged',
      input: 'Queued Wake B',
      inputId: wakeInputId(wakeBId),
      receivedAt: fixedNow + 1_000,
    }])
    await waitFor(async () => {
      const r = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [wakeBId])).rows[0]
      return r?.status === 'acked'
    }, 5_000)

    // 4. Wake C lands in queue, then user withdraws it -> status='dropped'!
    const wakeCId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 85,
      dedupeKey: 'qack-wake-c',
      text: 'Queued Wake C',
    })
    assert.ok(wakeCId)
    await waitFor(() => receivedSends.length === 4, 5_000)
    await env.store.append(pair.deviceId, chiefSid, [{
      sessionId: chiefSid,
      agentPath: [],
      kind: 'input_withdrawn',
      requestId: 'req_wd_1',
      inputId: wakeInputId(wakeCId),
      receivedAt: fixedNow + 2_000,
    }])
    await waitFor(async () => {
      const r = (await env.db.query<{ status: string; last_error: string }>(`SELECT status, last_error FROM chief_wakes WHERE id = $1`, [wakeCId])).rows[0]
      return r?.status === 'dropped'
    }, 5_000)

    // 5. R3 P0-1: Hidden wake landing in queue gets confirmed via onQueue dequeue fallback (even without user_message)!
    const wakeDId = await env.core.chief.wakes.enqueue({
      kind: 'daily_digest',
      priority: 85,
      hidden: true,
      dedupeKey: 'qack-wake-d-hidden',
      text: 'Hidden Queued Wake D',
      taintLevel: 'external_untrusted',
    })
    assert.ok(wakeDId)
    await waitFor(async () => {
      const r = (await env.db.query<{ queued: string | null }>(`SELECT payload->>'queuedInSession' AS queued FROM chief_wakes WHERE id = $1`, [wakeDId])).rows[0]
      return r?.queued === 'true'
    }, 5_000)
    // Simulate DeviceNode reporting live queue containing wakeD, then dequeuing it to start execution (`store.setQueue` -> `onQueue`)
    await env.store.setQueue(pair.deviceId, {
      sessionId: chiefSid,
      revision: 1,
      items: [{
        inputId: wakeInputId(wakeDId),
        status: 'queued',
        position: 0,
        when: 'after_turn',
        preview: 'Hidden Queued Wake D',
        queuedAt: fixedNow + 3_000,
      }],
    })
    await env.store.setQueue(pair.deviceId, {
      sessionId: chiefSid,
      revision: 2,
      items: [],
    })
    await waitFor(async () => {
      const r = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [wakeDId])).rows[0]
      return r?.status === 'acked'
    }, 5_000)
    assert.equal(
      await env.hub.sessionTaint.getEffectiveTaint(chiefSid),
      'external_untrusted',
      'Phase-2 start via onQueue fallback MUST stamp untrusted taint onto the session',
    )

    // 6. R2 P0-A: Real `hub.withdrawQueuedInput` (whose RPC returns empty queue -> `store.setQueue` -> `onQueue`)
    //    MUST drop a hidden queued wake (status='dropped'), NEVER false-ack it!
    await env.hub.sessionTaint.clearOnHumanTurn(chiefSid)
    const wakeEId = await env.core.chief.wakes.enqueue({
      kind: 'daily_digest',
      priority: 85,
      hidden: true,
      dedupeKey: 'qack-wake-e-withdraw-race',
      text: 'Withdrawn Hidden Wake E',
      taintLevel: 'external_untrusted',
    })
    assert.ok(wakeEId)
    await waitFor(async () => {
      const r = (await env.db.query<{ queued: string | null }>(`SELECT payload->>'queuedInSession' AS queued FROM chief_wakes WHERE id = $1`, [wakeEId])).rows[0]
      return r?.queued === 'true'
    }, 5_000)
    await env.store.setQueue(pair.deviceId, {
      sessionId: chiefSid,
      revision: 50,
      items: [{ inputId: wakeInputId(wakeEId), status: 'queued', position: 0, when: 'after_turn', preview: 'Wake E', queuedAt: fixedNow + 4_000 }],
    })
    await env.hub.withdrawQueuedInput(chiefSid, wakeInputId(wakeEId))
    const rowE = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [wakeEId])).rows[0]
    assert.equal(rowE?.status, 'dropped', 'withdrawQueuedInput MUST drop wake even when setQueue fires synchronously')
    assert.equal(await env.hub.sessionTaint.getEffectiveTaint(chiefSid), 'user_local', 'withdrawn untrusted wake MUST NOT taint session')

    // 7. R2 P0-B: `onDeviceBootChangedPreAttach` + immediate post-restart `setQueue(items: [])` MUST NOT false-ack lost pre-crash hidden wake!
    const wakeFId = await env.core.chief.wakes.enqueue({
      kind: 'daily_digest',
      priority: 85,
      hidden: true,
      dedupeKey: 'qack-wake-f-boot-race',
      text: 'Lost Pre-Crash Hidden Wake F',
      taintLevel: 'external_untrusted',
    })
    assert.ok(wakeFId)
    await waitFor(async () => {
      const r = (await env.db.query<{ queued: string | null }>(`SELECT payload->>'queuedInSession' AS queued FROM chief_wakes WHERE id = $1`, [wakeFId])).rows[0]
      return r?.queued === 'true'
    }, 5_000)
    await env.store.setQueue(pair.deviceId, {
      sessionId: chiefSid,
      revision: 150,
      items: [{ inputId: wakeInputId(wakeFId), status: 'queued', position: 0, when: 'after_turn', preview: 'Wake F', queuedAt: fixedNow + 5_000 }],
    })
    env.hub.onDeviceBootChangedPreAttach(pair.deviceId, fixedNow + 6_000)
    await env.store.setQueue(pair.deviceId, { sessionId: chiefSid, revision: 151, items: [] })
    // Yield a tick so any erroneous async `onQueue` confirm would have executed
    await new Promise((r) => setTimeout(r, 50))
    const rowF = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [wakeFId])).rows[0]
    assert.equal(rowF?.status, 'delivered', 'post-boot pushQueue(items:[]) MUST NOT false-ack lost pre-crash hidden wake')
  } finally {
    dev.close()
    await env.close()
  }
})

test('Per-target quiet flush isolation, maxAttempts ceiling, cascade depth/cycle breakers, and External Bot zombie termination', async () => {
  let now = Date.parse('2026-12-10T23:30:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => now })
  try {
    await env.core.chief.wakeDispatcher.stop()

    // 1. Quiet hours enabled 23:00-08:00 (digest mode): enqueue 2 Chief wakes + 2 Bot A wakes
    await env.core.chief.proactivity.update({
      enabled: true,
      timezone: 'Asia/Shanghai',
      quietHours: {
        enabled: true,
        start: '23:00',
        end: '08:00',
        timezone: 'Asia/Shanghai',
        onEnd: 'digest',
        categories: { reports: true, proactive: true, approval: false, urgent: false },
      },
    })
    const c1 = await env.core.chief.wakes.enqueue({ kind: 'morning_brief', priority: 65, dedupeKey: 'q-c1', text: 'Chief item 1' })
    const c2 = await env.core.chief.wakes.enqueue({ kind: 'daily_digest', priority: 65, dedupeKey: 'q-c2', text: 'Chief item 2', taintLevel: 'external_untrusted' })
    const b1 = await env.core.chief.wakes.enqueue({ kind: 'custom_rule', priority: 60, targetAgentId: 'bot_alpha', dedupeKey: 'q-b1', text: 'Bot Alpha item 1', payload: { ruleId: 'rule_alpha_1' } })
    const b2 = await env.core.chief.wakes.enqueue({ kind: 'custom_rule', priority: 60, targetAgentId: 'bot_alpha', dedupeKey: 'q-b2', text: 'Bot Alpha item 2', payload: { ruleId: 'rule_alpha_2' } })
    assert.ok(c1 && c2 && b1 && b2)

    // Advance past quiet hours end (08:05 next morning)
    now = Date.parse('2026-12-11T08:05:00+08:00')
    const flushed = await env.core.chief.wakes.flushQuietQueue(now)
    assert.equal(flushed.digested, 4)

    const digests = (await env.db.query<{ id: number; target_agent_id: string | null; taint_level: string; text: string }>(
      `SELECT id, target_agent_id, taint_level, text FROM chief_wakes WHERE kind = 'quiet_digest' ORDER BY id ASC`,
    )).rows
    assert.equal(digests.length, 2, 'Chief and bot_alpha MUST get strictly separate quiet_digest wakes')
    const chiefDigest = digests.find((d) => d.target_agent_id === null)!
    const botDigest = digests.find((d) => d.target_agent_id === 'bot_alpha')!
    assert.ok(chiefDigest && botDigest)
    assert.ok(!chiefDigest.text.includes('Bot Alpha item'), 'Chief digest MUST NOT leak Bot Alpha wakes')
    assert.ok(!botDigest.text.includes('Chief item'), 'Bot Alpha digest MUST NOT leak Chief wakes')
    assert.equal(chiefDigest.taint_level, 'external_untrusted', 'taint MUST propagate onto quiet_digest')
    assert.equal(botDigest.taint_level, 'trusted_metadata')

    // 2. Cascade depth breaker & cycle breaker
    const tooDeep = await env.core.chief.wakes.enqueueWithResult({
      kind: 'plugin_signal',
      targetAgentId: 'bot_alpha',
      text: 'deep',
      cascadeDepth: 3,
    })
    assert.equal(tooDeep.skippedReason, 'cascade_depth_exceeded')
    const cycle = await env.core.chief.wakes.enqueueWithResult({
      kind: 'plugin_signal',
      targetAgentId: 'bot_alpha',
      text: 'cycle',
      cascadeDepth: 1,
      visitedBotIds: ['chief', 'bot_alpha'],
    })
    assert.equal(cycle.skippedReason, 'cascade_cycle_detected')

    // 3. maxAttempts ceiling inside claim() transitions exhausted wake to 'failed'
    const exhaustedId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 90,
      dedupeKey: 'exhaust-lease',
      text: 'Exhausted wake',
    })
    assert.ok(exhaustedId)
    await env.db.query(
      `UPDATE chief_wakes SET status='delivered', attempts=5, lease_until=$2 WHERE id=$1`,
      [exhaustedId, now - 10_000],
    )
    const claimed = await env.core.chief.wakes.claim({ targetAgentId: null, onlyKinds: ['reminder_due'] })
    assert.equal(claimed, undefined)
    const exRow = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id=$1`, [exhaustedId])).rows[0]
    assert.equal(exRow?.status, 'failed')

    // 4. External Bot zombie loop termination: finished failed job causes enqueueForWake to terminally fail wake!
    const extBotRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        kind: 'external',
        name: 'Zombie Guard ExtBot',
        executionMode: 'server',
        executorKind: 'external-mcp',
      },
    })
    assert.equal(extBotRes.status, 201, JSON.stringify(extBotRes.body))
    const extBotId = extBotRes.body.bot.id as string
    await env.core.externalBots.configureConnector(extBotId, {
      provider: 'routine_webhook',
      triggerUrl: 'https://example.com/hook',
      issueCallbackToken: true,
      activateExecutor: false,
    }, { kind: 'admin' })
    const extWakeId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 85,
      targetAgentId: extBotId,
      dedupeKey: 'ext-zombie-1',
      text: 'Trigger external',
    })
    assert.ok(extWakeId)
    // Insert a finished failed external job for this wakeId
    await env.db.query(
      `INSERT INTO bot_external_jobs(id, bot_id, wake_id, source_kind, prompt_text, status, attempts, max_attempts, last_error, created_at, updated_at, finished_at)
       VALUES ('extjob_dead_1', $1, $2, 'wake', 'Trigger external', 'wake_failed', 3, 3, 'HTTP 400 permanent', $3, $3, $3)`,
      [extBotId, extWakeId, now - 5_000],
    )
    const wClaim = await env.core.chief.wakes.claim({ targetAgentId: extBotId })
    assert.ok(wClaim)
    const zRes = await env.core.externalBots.enqueueForWake(extBotId, null, wClaim)
    assert.equal(zRes, null, 'finished failed job MUST NOT spawn zombie loop')
    const deadWake = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [extWakeId])).rows[0]
    assert.equal(deadWake?.status, 'failed', 'zombie wake MUST transition terminally to failed')
  } finally {
    await env.close()
  }
})

test('Phase 3 SQL-SSOT todosTick & calendarTick fire even when anywhere.docs is disabled', async () => {
  const fixedNow = Date.parse('2026-12-10T10:30:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => fixedNow })
  try {
    await env.core.chief.wakeDispatcher.stop()
    await env.hub.plugins.disable('anywhere.docs')
    assert.equal(env.hub.plugins.isEnabled('anywhere.docs'), false)
    assert.equal(env.hub.plugins.isEnabled('anywhere.daily'), true)

    // Seed SQL-SSOT daily_todos and daily_events directly (no Vault markdown!)
    await env.db.query(
      `INSERT INTO daily_todos(id, title, state, done, due_date, sensitivity, created_at, updated_at)
       VALUES ('td_sql_1', 'SQL-only due todo', 'todo', FALSE, '2026-12-10', 'public', $1, $1)`,
      [fixedNow],
    )
    await env.db.query(
      `INSERT INTO daily_events(id, title, start_at, all_day, status, sensitivity, created_at, updated_at)
       VALUES ('ev_sql_1', 'SQL-only standup', '2026-12-10T10:40:00+08:00', FALSE, 'confirmed', 'public', $1, $1)`,
      [fixedNow],
    )

    await env.core.hub.proactive!.tick()
    const kinds = (await env.db.query<{ kind: string; text: string }>(
      `SELECT kind, text FROM chief_wakes WHERE kind IN ('todo_due', 'calendar_soon') ORDER BY kind`,
    )).rows
    assert.ok(kinds.some((k) => k.kind === 'todo_due' && k.text.includes('SQL-only due todo')), 'todo_due MUST fire from daily_todos when docs is disabled')
    assert.ok(kinds.some((k) => k.kind === 'calendar_soon' && k.text.includes('SQL-only standup')), 'calendar_soon MUST fire from daily_events when docs is disabled')
  } finally {
    await env.close()
  }
})

test('Wave 1B: expired-lease queued wake atomically resets queue-landed deliveries row inside claim() without touching prompt-landed deliveries', async () => {
  let fixedNow = Date.parse('2026-12-10T12:00:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => fixedNow })
  try {
    await env.core.chief.wakeDispatcher.stop()
    const pair = await env.pairDevice('expired-lease-dev')
    const sid = 'ses_expired_lease_1'
    await env.db.query(
      `INSERT INTO sessions(id, device_id, agent_id, title, state, started_by, writes, queued_count, queue, created_at, last_at)
       VALUES ($1, $2, 'chief', 'Chief', 'idle', 'you', true, 0, '[]'::jsonb, $3, $3)`,
      [sid, pair.deviceId, fixedNow],
    )

    // 1. Seed a queued wake whose lease expired and whose entry is no longer in `sessions.queue` or `session_events`
    const wQueueId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 90,
      dedupeKey: 'expired-lease-queue-reset',
      text: 'Expired queued wake needing delivery reset',
    })
    assert.ok(wQueueId)
    const qInputId = wakeInputId(wQueueId)
    const qCmid = `wake:${String(wQueueId)}`
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, result, created_at, updated_at)
       VALUES ($1, $2, $3, 'h1', 'landed', '{}'::jsonb, '{"landed":"queue"}'::jsonb, $4, $4)`,
      [sid, qCmid, qInputId, fixedNow - 120_000],
    )
    await env.db.query(
      `UPDATE chief_wakes
          SET status = 'delivered',
              attempts = 1,
              claimed_at = $2,
              lease_until = $3,
              payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object(
                'queuedInSession', true,
                'queuedSessionId', $4::text,
                'queuedInputId', $5::text,
                'queuedClientMessageId', $6::text
              )
        WHERE id = $1`,
      [wQueueId, fixedNow - 120_000, fixedNow - 5_000, sid, qInputId, qCmid],
    )

    // 2. Also seed a second wake whose deliveries row landed as `'prompt'` (must NEVER be reset!)
    const wPromptId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 80,
      dedupeKey: 'expired-lease-prompt-keep',
      text: 'Expired wake with prompt delivery',
    })
    assert.ok(wPromptId)
    const pInputId = wakeInputId(wPromptId)
    const pCmid = `wake:${String(wPromptId)}`
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, result, created_at, updated_at)
       VALUES ($1, $2, $3, 'h2', 'landed', '{}'::jsonb, '{"landed":"prompt"}'::jsonb, $4, $4)`,
      [sid, pCmid, pInputId, fixedNow - 120_000],
    )
    await env.db.query(
      `UPDATE chief_wakes
          SET status = 'delivered',
              attempts = 1,
              claimed_at = $2,
              lease_until = $3,
              payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object(
                'queuedInSession', true,
                'queuedSessionId', $4::text,
                'queuedInputId', $5::text,
                'queuedClientMessageId', $6::text
              )
        WHERE id = $1`,
      [wPromptId, fixedNow - 120_000, fixedNow - 5_000, sid, pInputId, pCmid],
    )

    const claimed1 = await env.core.chief.wakes.claim({ targetAgentId: null, onlyKinds: ['reminder_due'] })
    assert.equal(claimed1?.id, wQueueId)
    assert.equal(claimed1?.payload['queuedInSession'], undefined, 're-claimed expired wake must strip stale queuedInSession flag')

    const deliv1 = (await env.db.query<{ status: string; result: unknown }>(
      `SELECT status, result FROM deliveries WHERE session_id = $1 AND client_message_id = $2`,
      [sid, qCmid],
    )).rows[0]
    assert.equal(deliv1?.status, 'failed', 'queue-landed deliveries row MUST be atomically reset to failed on expired-lease reclaim')
    assert.equal(deliv1?.result, null)

    const claimed2 = await env.core.chief.wakes.claim({ targetAgentId: null, onlyKinds: ['reminder_due'] })
    assert.equal(claimed2?.id, wPromptId)
    const deliv2 = (await env.db.query<{ status: string; result: { landed?: string } | null }>(
      `SELECT status, result FROM deliveries WHERE session_id = $1 AND client_message_id = $2`,
      [sid, pCmid],
    )).rows[0]
    assert.equal(deliv2?.status, 'landed', 'prompt-landed deliveries row MUST NEVER be reset')
    assert.equal(deliv2?.result?.landed, 'prompt')

    // 3. Adversarial race regressions:
    //    (a) Stale confirmQueuedStarted() after claim() stripped queuedInSession MUST NOT falsely ack the reclaimed wake!
    const staleAck = await env.core.chief.wakes.confirmQueuedStarted(sid, qInputId)
    assert.equal(staleAck.length, 0, 'confirmQueuedStarted must be atomic on queuedInSession=true and ignore reclaimed wakes')
    const rowStillDelivered = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id = $1`, [wQueueId])).rows[0]
    assert.equal(rowStillDelivered?.status, 'delivered')

    //    (b) Expired-lease wake STILL present in sessions.queue (even if state='idle' / queued_count drifted to 0)
    //        MUST extend lease and NEVER reset deliveries!
    const wStillQueuedId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 95,
      hidden: true,
      dedupeKey: 'expired-lease-still-in-queue',
      text: 'Still queued hidden wake',
    })
    assert.ok(wStillQueuedId)
    const sqInputId = wakeInputId(wStillQueuedId)
    const sqCmid = `wake:${String(wStillQueuedId)}`
    await env.db.query(
      `UPDATE sessions SET state = 'idle', queued_count = 0, queue = $2::jsonb WHERE id = $1`,
      [sid, JSON.stringify([{ inputId: sqInputId, status: 'queued', position: 0, when: 'after_turn', preview: 'Still queued', queuedAt: fixedNow - 120_000 }])],
    )
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, result, created_at, updated_at)
       VALUES ($1, $2, $3, 'h3', 'landed', '{}'::jsonb, '{"landed":"queue"}'::jsonb, $4, $4)`,
      [sid, sqCmid, sqInputId, fixedNow - 120_000],
    )
    await env.db.query(
      `UPDATE chief_wakes
          SET status = 'delivered', attempts = 1, claimed_at = $2, lease_until = $3,
              payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object(
                'queuedInSession', true, 'queuedSessionId', $4::text, 'queuedInputId', $5::text, 'queuedClientMessageId', $6::text
              )
        WHERE id = $1`,
      [wStillQueuedId, fixedNow - 120_000, fixedNow - 5_000, sid, sqInputId, sqCmid],
    )
    const claimWhileQueued = await env.core.chief.wakes.claim({ targetAgentId: null, onlyKinds: ['reminder_due'] })
    assert.equal(claimWhileQueued, undefined, 'wake still present in sessions.queue must NOT be reclaimed')
    const deliv3 = (await env.db.query<{ status: string }>(`SELECT status FROM deliveries WHERE session_id = $1 AND client_message_id = $2`, [sid, sqCmid])).rows[0]
    assert.equal(deliv3?.status, 'landed', 'deliveries row for wake still in sessions.queue must NOT be reset')

    //    (c) Expired-lease hidden wake whose session just dequeued it and is actively running (turn_active=true)
    //        MUST receive a 1-shot grace extension rather than immediately resetting deliveries!
    const wRunningGraceId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 96,
      hidden: true,
      dedupeKey: 'expired-lease-running-grace',
      text: 'Freshly dequeued running hidden wake',
    })
    assert.ok(wRunningGraceId)
    const rgInputId = wakeInputId(wRunningGraceId)
    const rgCmid = `wake:${String(wRunningGraceId)}`
    await env.db.query(`UPDATE sessions SET state = 'running', turn_active = true, queued_count = 0, queue = '[]'::jsonb WHERE id = $1`, [sid])
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, result, created_at, updated_at)
       VALUES ($1, $2, $3, 'h4', 'landed', '{}'::jsonb, '{"landed":"queue"}'::jsonb, $4, $4)`,
      [sid, rgCmid, rgInputId, fixedNow - 120_000],
    )
    await env.db.query(
      `UPDATE chief_wakes
          SET status = 'delivered', attempts = 1, claimed_at = $2, lease_until = $3,
              payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object(
                'queuedInSession', true, 'queuedSessionId', $4::text, 'queuedInputId', $5::text, 'queuedClientMessageId', $6::text
              )
        WHERE id = $1`,
      [wRunningGraceId, fixedNow - 120_000, fixedNow - 5_000, sid, rgInputId, rgCmid],
    )
    const claimFirstGrace = await env.core.chief.wakes.claim({ targetAgentId: null, onlyKinds: ['reminder_due'], allowSessionBusy: true })
    assert.equal(claimFirstGrace, undefined, 'running session must grant 1-shot grace instead of immediately resetting deliveries')
    const deliv4 = (await env.db.query<{ status: string }>(`SELECT status FROM deliveries WHERE session_id = $1 AND client_message_id = $2`, [sid, rgCmid])).rows[0]
    assert.equal(deliv4?.status, 'landed', 'deliveries row must stay landed during 1-shot running grace')
    // Once grace expires without any started event, subsequent claim recovers cleanly
    fixedNow += 35_000
    const claimAfterGrace = await env.core.chief.wakes.claim({ targetAgentId: null, onlyKinds: ['reminder_due'], allowSessionBusy: true })
    assert.equal(claimAfterGrace?.id, wRunningGraceId)
    const deliv4After = (await env.db.query<{ status: string }>(`SELECT status FROM deliveries WHERE session_id = $1 AND client_message_id = $2`, [sid, rgCmid])).rows[0]
    assert.equal(deliv4After?.status, 'failed')
  } finally {
    await env.close()
  }
})
