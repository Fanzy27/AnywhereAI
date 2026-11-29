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
    const passive = await mcp('agent_digest', { session: worker, detail: 'entries' })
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
    const digest = await mcp('agent_digest', { session: worker, detail: 'entries' })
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
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'todo_launch', arguments: { todo_id: 'td_sealed_secret', doc_path: 'sealed/private-todos' } } },
    })
    assert.equal(launchExplicit.body.result.structuredContent.ok, false)
    assert.equal(launchExplicit.body.result.structuredContent.code, 'E_FORBIDDEN')

    const launchScan = await env.http('POST', '/api/v1/mcp', {
      body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'todo_launch', arguments: { todo_id: 'td_sealed_secret' } } },
    })
    assert.equal(launchScan.body.result.structuredContent.ok, false)
    assert.equal(launchScan.body.result.structuredContent.code, 'E_TODO_NOT_FOUND')
  } finally {
    await env.close()
    await stopShared()
  }
})
