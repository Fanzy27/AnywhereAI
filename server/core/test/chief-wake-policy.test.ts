/** Real Core/PG/REST/device WS/SSE verifies passive digest vs dispatched delivery. Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, stopShared, ADMIN } from './helpers.ts'
import { AnywhereBridge } from '../../../agents/src/bridge.ts'
import { resolveConfig } from '../../../agents/src/config.ts'
import { StaticChiefLocator } from '../../../agents/src/locator.ts'
import { recoverDispatches } from '../src/chief/receipts.ts'
import { emitTaskCandidate } from '../src/extract/notify.ts'
import { commit, SYSTEM_SESSION } from '../src/docs/commit.ts'

test('ordinary turns maintain queryable digest without waking Chief; explicit completion delivers once', async () => {
  const env = await makeEnv()
  const paired = await env.pairDevice('wake-policy-device')
  const device = new TestDevice(env, paired.token, 'wake-policy-device')
  const worker = 'wake-policy-worker', requester = 'wake-policy-chief'
  const messages: unknown[] = []
  let inputId: string | undefined, sourceSeq = 0
  const bridge = new AnywhereBridge({
    config: resolveConfig({ hubUrl: env.base, token: ADMIN, ownSessionIds: [requester], wakeBatchMs: 10 }, {})!,
    locator: new StaticChiefLocator(['native-chief']),
    host: { makeMessage: (text, kind) => ({ text, kind }), mountMcp: async () => {}, agentOf: async () => ({ id: 'native-chief', followup: message => messages.push(message) }) },
  })
  const run = async (text: string, id?: string) => {
    await device.append(worker, [
      ev(worker, 'user_message', ++sourceSeq, { input: 'Synthetic work', ...(id ? { inputId: id } : {}), evidence: 'acknowledged' }),
      ev(worker, 'turn_started', ++sourceSeq), ev(worker, 'text_delta', ++sourceSeq, { text, messageId: 'reply-' + sourceSeq }),
      ev(worker, 'turn_ended', ++sourceSeq, { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.idle()
  }
  const mcp = async (name: string, arguments_: Record<string, unknown>) => {
    const response = await env.http('POST', '/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: arguments_ } } })
    assert.equal(response.status, 200)
    assert.equal(response.body.result?.structuredContent?.ok, true, JSON.stringify(response.body))
    return response.body.result.structuredContent
  }
  try {
    await device.connect()
    await device.upsertSession(requester)
    await device.upsertSession(worker)
    device.handlers.set('node.session.send', params => { inputId = params.inputId; return { sessionId: params.sessionId, inputId: params.inputId, landed: 'prompt', queued: false } })
    bridge.start()
    await waitFor(() => bridge.streamState === 'open')
    await run('Unsolicited user conversation reply')
    await waitFor(() => bridge.stats.eventsSeen > 0)
    await new Promise(resolve => setTimeout(resolve, 30)); await bridge.drain()
    assert.equal(messages.length, 0, 'ordinary turn/device events must never enter model inbox')
    const passive = await mcp('session_list', { session: worker, detail: 'entries' })
    assert.match(JSON.stringify(passive), /Unsolicited user conversation reply/, 'Chief can still query the maintained digest')
    const ordinary = (await env.http('GET', '/api/v1/chief/events?wait=false')).body.events
    assert.ok(ordinary.some((entry: { kind: string; details?: { receipt?: boolean } }) => entry.kind === 'turn_done' && entry.details?.receipt !== true), 'passive observability is retained')

    await mcp('agent_send', { session: worker, message: 'Assigned synthetic task', from_session: requester, reply_to: 'chief', request_id: 'wake-policy-dispatch' })
    assert.ok(inputId)
    await run('Explicit task delivery', inputId)
    await waitFor(() => messages.length === 1)
    assert.match(JSON.stringify(messages), /Explicit task delivery/)
    assert.doesNotMatch(JSON.stringify(messages), /Unsolicited user conversation reply/)
    const receiptCount = await env.db.query('SELECT 1 FROM session_events WHERE session_id=$1 AND source_stream=$2', [requester, 'dispatch-receipts'])
    assert.equal(receiptCount.rowCount, 1)

    await env.db.query('UPDATE agent_dispatch_receipts SET delivered_at=NULL WHERE request_id=$1', ['wake-policy-dispatch'])
    const before = bridge.stats.eventsSeen
    await recoverDispatches(env.hub, env.core.chief.events, env.core.chief.ledger)
    await waitFor(() => bridge.stats.eventsSeen > before)
    await new Promise(resolve => setTimeout(resolve, 30)); await bridge.drain()
    assert.equal(messages.length, 1, 'a replay with a new feed id must not reawaken the Chief')
    const digest = await mcp('session_list', { session: worker, detail: 'entries' })
    assert.match(JSON.stringify(digest), /Unsolicited user conversation reply/)
    assert.match(JSON.stringify(digest), /Explicit task delivery/)
  } finally { await bridge.stop(); device.close(); await env.close(); await stopShared() }
})

test('RC-6 + NR-7 + RC-1 chief-side: quiet-hours urgency inversion fixed, Rule.quiet & bot turn_done bypass, projectAliases matching, and sealed/ blocked in locateTodo', async () => {
  // 23:30 Asia/Shanghai (inside default quiet hours 23:00–07:30)
  const quietNow = Date.parse('2026-11-29T23:30:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => quietNow, docNow: () => quietNow })
  try {
    await env.core.chief.proactivity.update({
      enabled: true, timezone: 'Asia/Shanghai', quietStart: '23:00', quietEnd: '07:30', quietMinPriority: 80,
    })

    // 1) RC-6: critical (90) & urgent (82) task_candidates pierce quiet hours; normal (70) is deferred
    const baseCand = {
      sourceId: 'src_1', kind: 'task' as const, confidence: 0.92, evidence: [], status: 'pending' as const, createdAt: quietNow,
    }
    emitTaskCandidate(env.core.chief.events, { ...baseCand, id: 'cnd_crit', title: 'SEV-1 API down', payload: { goal: 'Mitigate', urgency: 'critical', project: 'pulse-api' } })
    emitTaskCandidate(env.core.chief.events, { ...baseCand, id: 'cnd_urg', title: 'Urgent blocker', payload: { goal: 'Unblock', urgency: 'urgent' } })
    emitTaskCandidate(env.core.chief.events, { ...baseCand, id: 'cnd_norm', title: 'Low prio typo', payload: { goal: 'Fix typo', urgency: 'normal' } })
    await new Promise((r) => setTimeout(r, 60))

    const wakes = (await env.db.query<{ dedupe_key: string; priority: number; available_at: number }>(
      `SELECT dedupe_key, priority, available_at FROM chief_wakes WHERE kind = 'task_candidate' ORDER BY priority DESC`,
    )).rows
    const byKey = new Map(wakes.map((w) => [w.dedupe_key, w]))
    assert.equal(byKey.get('task_candidate:cnd_crit')?.priority, 90)
    assert.equal(Number(byKey.get('task_candidate:cnd_crit')?.available_at), quietNow, 'critical task_candidate must pierce quiet hours')
    assert.equal(byKey.get('task_candidate:cnd_urg')?.priority, 82)
    assert.equal(Number(byKey.get('task_candidate:cnd_urg')?.available_at), quietNow, 'urgent task_candidate must pierce quiet hours')
    assert.equal(byKey.get('task_candidate:cnd_norm')?.priority, 70)
    assert.ok(Number(byKey.get('task_candidate:cnd_norm')?.available_at) > quietNow, 'normal task_candidate must be deferred during quiet hours')

    // 2) NR-7: Rule with quiet=true & condition.project='pulse-api' fires on task_candidate and bypasses quiet hours even at priority=60
    const rule = await env.core.chief.rules.create({
      name: 'PulseAPI incident watch',
      triggerKind: 'event',
      condition: { kinds: ['task_candidate'], project: 'pulse-api' },
      action: { kind: 'wake', text: 'Immediate PulseAPI check' },
      quiet: true,
      priority: 60,
    })
    emitTaskCandidate(env.core.chief.events, { ...baseCand, id: 'cnd_rule_hit', title: 'PulseAPI alert', payload: { goal: 'Check', project: 'pulse-api', urgency: 'normal' } })
    await new Promise((r) => setTimeout(r, 80))
    const ruleWake = (await env.db.query<{ priority: number; available_at: number }>(
      `SELECT priority, available_at FROM chief_wakes WHERE kind = 'custom_rule' AND payload->>'ruleId' = $1`,
      [rule.id],
    )).rows[0]
    assert.ok(ruleWake, 'NR-7 event rule matching project slug must fire on task_candidate')
    assert.equal(Number(ruleWake!.available_at), quietNow, 'Rule.quiet=true must bypass quiet-hours deferral even with priority=60')

    // 3) Quiet-hours bypass for internal Project Bot turn_done receipt (targetAgentId !== null, priority=50)
    const botReceiptId = await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      priority: 50,
      text: 'Child receipt for bot',
      targetAgentId: 'bot_prj_quiet',
      dedupeKey: 'quiet-bot-receipt-1',
    })
    assert.ok(botReceiptId)
    const claimedBot = await env.core.chief.wakes.claim({ targetAgentId: 'bot_prj_quiet' })
    assert.ok(claimedBot, 'internal bot turn_done receipt must bypass quiet hours')

    // 4) RC-1 chief-side: locateTodo rejects sealed/ doc_path and hides sealed/ todos from fallback scan
    const c = await commit(
      {
        session: SYSTEM_SESSION,
        lang: 'zh',
        source: 'human',
        writes: [{ path: 'sealed/private-todos', body: '---\ntype: note\ncreated: 2026-11-29\n---\n# Sealed\n\n- [ ] Secret sealed task <!-- todo:td_sealed_secret -->\n', base_revision: 0 }],
      },
      { db: env.db, now: () => quietNow },
    )
    assert.equal(c.ok, true)
    const launchExplicit = await env.http('POST', '/api/v1/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_send', arguments: { todo_id: 'td_sealed_secret', doc_path: 'sealed/private-todos' } } },
    })
    assert.equal(launchExplicit.body.result.structuredContent.ok, false)
    assert.equal(launchExplicit.body.result.structuredContent.code, 'E_TODO_NOT_FOUND')

    const launchScan = await env.http('POST', '/api/v1/mcp', {
      body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_send', arguments: { todo_id: 'td_sealed_secret' } } },
    })
    assert.equal(launchScan.body.result.structuredContent.ok, false)
    assert.equal(launchScan.body.result.structuredContent.code, 'E_TODO_NOT_FOUND')
  } finally {
    await env.close()
    await stopShared()
  }
})

test('wake reliability regressions: cross-target cap isolation, per-project escalation cooldown, multi-candidate handoff survival, mid-turn turn_done deferral, newest board notices, and agent proactivity read', async () => {
  const dayNow = Date.parse('2026-11-30T15:00:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
  try {
    const wakes = env.core.chief.wakes
    const { buildChiefBoard } = await import('../src/chief/board.ts')
    const { markCandidate } = await import('../src/extract/candidates.ts')

    // 1) Project Bot wakes do NOT count against Chief's maxModelTurnsPerDay/maxWakesPerDay, and hitting
    //    maxModelTurnsPerDay on routine Chief wakes does NOT starve project_escalation, urgent wakes, or Project Bot wakes.
    await env.core.chief.proactivity.update({
      enabled: true, timezone: 'Asia/Shanghai', quietStart: '23:00', quietEnd: '07:30', quietMinPriority: 80,
      maxWakesPerDay: 2, maxModelTurnsPerDay: 1,
    })
    // Ack 2 Project Bot targeted wakes -> Chief's modelTurnsToday must still be 0
    for (let i = 1; i <= 2; i++) {
      const id = await wakes.enqueue({ kind: 'turn_done', priority: 80, text: `bot receipt ${i}`, targetAgentId: 'bot_a', dedupeKey: `bot-rcpt-${i}` })
      assert.ok(id)
      const claimed = await wakes.claim({ includeAnyTarget: true })
      assert.equal(claimed?.id, id)
      await wakes.ack(id!, true)
    }
    const proactData = await env.core.chief.proactivity.get()
    assert.equal(await env.core.chief.proactivity.modelTurnsToday(proactData), 0, 'Project Bot acks must not consume Chief modelTurnsToday')
    assert.equal(await env.core.chief.proactivity.wakesToday(proactData), 0, 'Project Bot wakes must not consume Chief wakesToday')

    // Now consume Chief's 1 routine turn budget
    const routine1 = await wakes.enqueue({ kind: 'morning_brief', priority: 65, text: 'brief 1', dedupeKey: 'cap-brief-1' })
    assert.ok(routine1)
    assert.equal((await wakes.claim({ includeAnyTarget: true }))?.id, routine1)
    await wakes.ack(routine1!, true)

    // Another routine low-priority wake is throttled at claim(), while project_escalation + Project Bot wake still claim!
    const routine2 = await wakes.enqueue({ kind: 'morning_brief', priority: 65, text: 'brief 2', dedupeKey: 'cap-brief-2' })
    assert.ok(routine2)
    const escA = await wakes.enqueueWithResult({
      kind: 'project_escalation', priority: 70, text: 'Proj A asks to change default model',
      targetAgentId: null, dedupeKey: 'esc-a-1', payload: { projectId: 'prj_a' },
    })
    assert.ok(escA.id, 'project_escalation must bypass routine daily cap')
    // Per-project cooldown: Project B escalating within 60s must NOT be dropped by Project A's escalation!
    const escB = await wakes.enqueueWithResult({
      kind: 'project_escalation', priority: 70, text: 'Proj B asks something else',
      targetAgentId: null, dedupeKey: 'esc-b-1', payload: { projectId: 'prj_b' },
    })
    assert.ok(escB.id, 'different projectId must not hit global 60s cooldown')
    // Same projectId routine escalation within 60s hits cooldown and reports skippedReason explicitly
    const escADup = await wakes.enqueueWithResult({
      kind: 'project_escalation', priority: 70, text: 'Proj A repeat',
      targetAgentId: null, dedupeKey: 'esc-a-2', payload: { projectId: 'prj_a' },
    })
    assert.equal(escADup.id, undefined)
    assert.equal(escADup.skippedReason, 'cooldown')
    // Urgent escalation on same project bypasses 60s cooldown
    const escAUrg = await wakes.enqueueWithResult({
      kind: 'project_escalation', priority: 82, text: 'Proj A urgent blocker',
      targetAgentId: null, dedupeKey: 'esc-a-urg', payload: { projectId: 'prj_a' },
    })
    assert.ok(escAUrg.id, 'urgent escalation (>=80) must bypass cooldown')

    const c1 = await wakes.claim({ includeAnyTarget: true })
    assert.equal(c1?.id, escAUrg.id)
    const c2 = await wakes.claim({ includeAnyTarget: true })
    assert.equal(c2?.id, escA.id)
    const c3 = await wakes.claim({ includeAnyTarget: true })
    assert.equal(c3?.id, escB.id)
    const c4 = await wakes.claim({ includeAnyTarget: true })
    assert.equal(c4, undefined, 'routine morning_brief stays throttled when Chief modelTurnsToday >= maxModelTurnsPerDay')
    await wakes.ack(escAUrg.id!, true)
    await wakes.ack(escA.id!, true)
    await wakes.ack(escB.id!, true)

    // 2) Multi-candidate handoff wake survives deciding 1 of 4 candidates until ALL 4 are decided
    await env.core.chief.proactivity.update({ maxWakesPerDay: 60, maxModelTurnsPerDay: 30 })
    await env.db.query(`INSERT INTO information_sources(id,kind,name,created_at,updated_at) VALUES('src_multi','wechat','WX',$1,$1)`, [dayNow])
    for (const cid of ['c_m1', 'c_m2', 'c_m3', 'c_m4']) {
      await env.db.query(
        `INSERT INTO candidates(id,source_id,kind,title,confidence,payload,evidence,status,created_at) VALUES($1,'src_multi','doc_patch',$1,0.9,'{}'::jsonb,'[]'::jsonb,'pending',$2)`,
        [cid, dayNow],
      )
    }
    const handoffId = await wakes.enqueue({
      kind: 'task_candidate', priority: 70, text: '4 candidates ready', dedupeKey: 'doc_patch_handoff:w_multi',
      payload: { candidateId: 'c_m1', candidateIds: ['c_m1', 'c_m2', 'c_m3', 'c_m4'] },
    })
    assert.ok(handoffId)
    await markCandidate(env.db, 'c_m1', { status: 'rejected', by: 'user' }, dayNow)
    const afterOne = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE id=$1`, [handoffId])).rows[0]!
    assert.equal(afterOne.status, 'pending', 'resolving 1 of 4 candidates must NOT drop the multi-candidate wake')
    // Claim still succeeds because c_m2..c_m4 are pending
    const claimedMulti = await wakes.claim({ targetAgentId: null })
    assert.equal(claimedMulti?.id, handoffId)
    await wakes.ack(handoffId!, true)

    // 3) Mid-turn `turn_done` (priority 80) defers when Project Bot is running so it never interrupts user chat
    await env.db.query(
      `INSERT INTO sessions(id,agent_id,state,kind,worker,title,privacy,created_at,last_at) VALUES('ses_pbot_busy','bot_busy','running','normal',false,'Bot','normal',$1,$1)`,
      [dayNow],
    )
    const botTurnDone = await wakes.enqueue({
      kind: 'turn_done', priority: 80, text: 'child finished', targetAgentId: 'bot_busy', dedupeKey: 'bot-busy-td',
    })
    assert.ok(botTurnDone)
    assert.equal(await wakes.claim({ targetAgentId: 'bot_busy' }), undefined, 'turn_done must defer while Project Bot is running')
    const deferredRow = (await env.db.query<{ status: string; available_at: number }>(`SELECT status, available_at FROM chief_wakes WHERE id=$1`, [botTurnDone])).rows[0]!
    assert.equal(deferredRow.status, 'pending')
    assert.ok(Number(deferredRow.available_at) > dayNow)

    // 4) Chief board shows newest unread notices first (no LIMIT 5 starvation)
    for (let i = 1; i <= 6; i++) {
      await env.db.query(
        `INSERT INTO chief_notices(id,from_agent,kind,subject,text,refs,created_at) VALUES($1,'bot_a','note',$2,'body','[]'::jsonb,$3)`,
        [`ntc_order_${i}`, `Notice #${i}`, dayNow + i * 1000],
      )
    }
    const board = await buildChiefBoard(env.db, { now: dayNow + 10_000 })
    assert.match(board.text, /Notice #6/, 'newest escalation notice must appear on Chief board even with >5 unread notices')

    // 5) GET /api/v1/proactivity allows Chief agent token read (fixes AnywhereBridge userTimezone 403)
    const pCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const pPair = await env.auth.pair({
      protocolVersions: ['1.0'],
      pairingCode: pCode.pairingCode,
      device: { id: 'chief-tz-host', name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    }, '127.0.0.1')
    const tzResp = await env.http('GET', '/api/v1/proactivity', { token: pPair.deviceToken })
    assert.equal(tzResp.status, 200)
    assert.equal(tzResp.body.settings?.timezone, 'Asia/Shanghai')

    // 6) ALL system messages to Super Agent (even priority >= 80: acceptance_decided 90, reminder_due 80, critical task_candidate 90)
    //    must queue while Super Agent is running, waiting_user, or draining queued user inputs, and drain immediately once idle!
    await env.db.query(
      `INSERT INTO sessions(id,agent_id,state,kind,worker,title,privacy,created_at,last_at,queued_count)
       VALUES('ses_chief_live','chief','running','normal',false,'Anywhere','normal',$1,$1,0)`,
      [dayNow],
    )
    const accWakeId = await wakes.enqueue({ kind: 'acceptance_decided', priority: 90, text: 'user accepted card', dedupeKey: 'chief-busy-acc' })
    const remWakeId = await wakes.enqueue({ kind: 'reminder_due', priority: 80, text: 'meeting in 5m', dedupeKey: 'chief-busy-rem' })
    const critWakeId = await wakes.enqueue({ kind: 'task_candidate', priority: 90, text: 'P0 incident', dedupeKey: 'chief-busy-crit', payload: { urgency: 'critical', forceRetry: true } })
    assert.ok(accWakeId && remWakeId && critWakeId)

    // While running: NONE of the wakes may claim; daily-digest/run also defers cleanly
    assert.equal(await wakes.claim({ targetAgentId: null }), undefined, 'running Super Agent must queue ALL incoming system wakes regardless of priority')
    const dailyBusy = await env.http('POST', '/api/v1/daily-digest/run', { token: pPair.deviceToken })
    assert.equal(dailyBusy.status, 200)
    assert.equal(dailyBusy.body.ok, false)
    assert.equal(dailyBusy.body.deferred, true)
    assert.equal(dailyBusy.body.reason, 'chief_busy')

    // Verify busy-deferred flag is recorded and attempts remained 0
    const accRow = (await env.db.query<{ status: string; attempts: number; payload: Record<string, unknown> }>(
      `SELECT status, attempts, payload FROM chief_wakes WHERE id=$1`,
      [accWakeId],
    )).rows[0]!
    assert.equal(accRow.status, 'pending')
    assert.equal(accRow.attempts, 0)
    assert.equal(accRow.payload.sessionBusyDeferred, true)

    // Still queued while waiting_user or idle with queued user inputs
    await env.db.query(`UPDATE sessions SET state='waiting_user' WHERE id='ses_chief_live'`)
    await wakes.releaseBusyDeferred('chief')
    assert.equal(await wakes.claim({ targetAgentId: null }), undefined, 'waiting_user Super Agent must keep wakes queued')

    await env.db.query(`UPDATE sessions SET state='idle', queued_count=1 WHERE id='ses_chief_live'`)
    await wakes.releaseBusyDeferred('chief')
    assert.equal(await wakes.claim({ targetAgentId: null }), undefined, 'Super Agent with queued user inputs must keep wakes queued')

    // Once Super Agent transitions to idle with queued_count=0, releaseBusyDeferred immediately makes queued wakes claimable
    await env.db.query(`UPDATE sessions SET state='idle', queued_count=0, last_at=$1 WHERE id='ses_chief_live'`, [dayNow - 120_000])
    const released = await wakes.releaseBusyDeferred('chief')
    assert.ok(released >= 3, `expected >= 3 wakes released, got ${released}`)

    const claimed1 = await wakes.claim({ targetAgentId: null })
    assert.ok(claimed1 && [accWakeId, critWakeId].includes(claimed1.id))
    // Runtime split-second race fallback: ack with { ok: false, defer: true } re-queues without penalizing attempts
    const deferResp = await env.http('POST', `/api/v1/chief/wakes/${claimed1.id}/ack`, {
      token: pPair.deviceToken,
      body: { ok: false, error: 'session_busy', defer: true },
    })
    assert.equal(deferResp.status, 200)
    assert.equal(deferResp.body.deferred, true)
    const afterDefer = (await env.db.query<{ status: string; attempts: number; payload: Record<string, unknown> }>(
      `SELECT status, attempts, payload FROM chief_wakes WHERE id=$1`,
      [claimed1.id],
    )).rows[0]!
    assert.equal(afterDefer.status, 'pending')
    assert.equal(afterDefer.attempts, 0, 'defer: true must not consume an attempt')
    assert.equal(afterDefer.payload.sessionBusyDeferred, true)
  } finally {
    await env.close()
    await stopShared()
  }
})
