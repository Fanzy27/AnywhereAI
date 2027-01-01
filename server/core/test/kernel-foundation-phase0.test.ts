/**
 * Phase 0 Plugin Kernel Foundation tests:
 * - Migration 0100 schema & idempotency (`work_links`, `bot_handoffs`, `bot_kv_memory`,
 *   `project_bot_bindings`, `kernel_events`, `plugin_event_cursors`)
 * - Kernel services: WorkLinkService, KernelOutboxService (retention + expired cursor),
 *   BotHandoffService, BotKvMemoryService, ProjectBotBindingService (`per_project` vs `multi`)
 * - Decoupled `GET /api/v1/permissions/matrix` kernel route
 * - HITL `work_links` unlock & `dispatch.created` Outbox -> `markCardReworkingForDispatch`
 * - `@anywhereai/protocol` vs `@anywhereai/docs` Bot/Project identity constant parity
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import * as proto from '@anywhereai/protocol'
import * as docs from '@anywhereai/docs'
import { makeEnv, stopShared, ADMIN } from './helpers.ts'

after(async () => { await stopShared() })

describe('Phase 0 Plugin Kernel Foundation', () => {
  test('@anywhereai/protocol and @anywhereai/docs bot/project identity constants stay in 100% parity', () => {
    assert.equal(proto.CHIEF_BOT_ID, docs.CHIEF_BOT_ID)
    assert.equal(proto.CHIEF_BOT_NAME, docs.CHIEF_BOT_NAME)
    assert.equal(proto.BOTS_DIR, docs.BOTS_DIR)
    assert.equal(proto.BOT_ORG_PATH, docs.BOT_ORG_PATH)
    assert.equal(proto.BOT_GUIDE_PATH, docs.BOT_GUIDE_PATH)
    assert.equal(proto.CHIEF_MEMORY_PATH, docs.CHIEF_MEMORY_PATH)

    for (const id of ['chief', 'bot_alpha', 'org', 'AGENTS.md', '../weird name/bot']) {
      assert.equal(proto.botDirSegment(id), docs.botDirSegment(id), `botDirSegment(${id})`)
      assert.equal(proto.botProfilePath(id), docs.botProfilePath(id), `botProfilePath(${id})`)
      assert.equal(proto.botMemoryPath(id), docs.botMemoryPath(id), `botMemoryPath(${id})`)
    }
    for (const [docPath, slug] of [
      ['projects/alpha/index', 'alpha'],
      ['projects/alpha', 'alpha'],
      ['projects/alpha/sub/index', 'sub'],
      ['projects/alpha/config', 'alpha'],
      [null, 'fallback-slug'],
    ] as const) {
      assert.equal(proto.projectDirOf(docPath ?? ''), docs.projectDirOf(docPath ?? ''))
      assert.equal(proto.projectConfigDocPath(docPath, slug), docs.projectConfigDocPath(docPath, slug))
    }
  })

  test('0100 kernel tables + WorkLinkService, BotHandoffService, BotKvMemoryService, ProjectBotBindingService', async () => {
    const env = await makeEnv()
    try {
      // 1) All 6 foundation tables exist
      const tables = (await env.db.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename = ANY($1::text[]) ORDER BY tablename`,
        [['work_links', 'bot_handoffs', 'bot_kv_memory', 'project_bot_bindings', 'kernel_events', 'plugin_event_cursors']],
      )).rows.map((r) => r.tablename)
      assert.deepEqual(tables, [
        'bot_handoffs',
        'bot_kv_memory',
        'kernel_events',
        'plugin_event_cursors',
        'project_bot_bindings',
        'work_links',
      ])

      // 2) WorkLinkService: idempotent upsert + human unlock tracking
      const wl1 = await env.core.workLinks.upsert({
        sessionId: 'ses_wl_1',
        taskId: 'tk_wl_1',
        dispatchReceiptId: 'req_wl_1',
        entityKind: 'daily.todo',
        entityId: 'td_wl_1',
        entityMeta: { title: 'Test Todo' },
        now: 1000,
      })
      const wl2 = await env.core.workLinks.upsert({
        sessionId: 'ses_wl_1',
        taskId: 'tk_wl_1',
        dispatchReceiptId: 'req_wl_1',
        entityKind: 'daily.todo',
        entityId: 'td_wl_1',
        entityMeta: { extra: true },
        now: 1500,
      })
      assert.equal(wl1.id, wl2.id, 'same tuple must upsert in place')
      assert.equal(wl2.entityMeta['title'], 'Test Todo')
      assert.equal(wl2.entityMeta['extra'], true)
      assert.equal(await env.core.workLinks.latestHumanUnlockAt('daily.todo', 'td_wl_1'), null)

      await env.core.workLinks.markHumanUnlocked({
        entityKind: 'daily.todo',
        entityIds: ['td_wl_1'],
        sessionId: 'ses_wl_1',
        taskId: 'tk_wl_1',
        unlockedAt: 5000,
      })
      assert.equal(await env.core.workLinks.latestHumanUnlockAt('daily.todo', 'td_wl_1'), 5000)

      // 3) BotHandoffService
      const ho = await env.core.botHandoffs.record({
        botId: 'bot_ho_1',
        projectId: 'prj_ho_1',
        fromExecutor: 'dsh-builtin',
        toExecutor: 'local-cli:claude',
        fromSessionId: 'ses_old',
        toSessionId: 'ses_new',
        summaryMarkdown: '# Handoff\nResume integration tests.',
        extraContext: { pendingCards: 1 },
        now: 2000,
      })
      assert.equal((await env.core.botHandoffs.latestForBot('bot_ho_1', 'prj_ho_1'))?.id, ho.id)
      assert.equal(await env.core.botHandoffs.markMirrored(ho.id, 'bots/bot_ho_1/handoffs/ho.md'), true)
      assert.equal((await env.core.botHandoffs.latestForBot('bot_ho_1'))?.mirroredDocPath, 'bots/bot_ho_1/handoffs/ho.md')

      // 4) BotKvMemoryService
      await env.core.botKvMemory.set('bot_kv_1', 'prefs/style', 'Prefer concise answers', { updatedBy: 'user', now: 3000 })
      await env.core.botKvMemory.set('bot_kv_1', 'notes/arch', 'Microkernel outbox pattern', { updatedBy: 'bot', now: 3100 })
      assert.equal((await env.core.botKvMemory.get('bot_kv_1', 'prefs/style'))?.content, 'Prefer concise answers')
      assert.equal((await env.core.botKvMemory.list('bot_kv_1', { prefix: 'prefs/' })).length, 1)
      assert.equal((await env.core.botKvMemory.search('bot_kv_1', 'outbox')).length, 1)
      assert.equal(await env.core.botKvMemory.delete('bot_kv_1', 'prefs/style'), true)
      assert.equal(await env.core.botKvMemory.get('bot_kv_1', 'prefs/style'), null)

      // 5) ProjectBotBindingService: enforces per_project uniqueness while permitting multi cardinality
      await env.core.projectBotBindings.bind({
        projectId: 'prj_bind_1',
        botId: 'bot_rev_1',
        templateId: 'community.git-worktree:reviewer',
        cardinality: 'per_project',
        now: 4000,
      })
      await assert.rejects(
        () => env.core.projectBotBindings.bind({
          projectId: 'prj_bind_1',
          botId: 'bot_rev_2',
          templateId: 'community.git-worktree:reviewer',
          cardinality: 'per_project',
          now: 4100,
        }),
        'per_project partial unique constraint must reject a second bot for the same (project_id, template_id)',
      )
      // `multi` cardinality allows multiple bots per (project_id, template_id)
      await env.core.projectBotBindings.bind({
        projectId: 'prj_bind_1',
        botId: 'bot_multi_1',
        templateId: 'community.custom:worker',
        cardinality: 'multi',
        now: 4200,
      })
      await env.core.projectBotBindings.bind({
        projectId: 'prj_bind_1',
        botId: 'bot_multi_2',
        templateId: 'community.custom:worker',
        cardinality: 'multi',
        now: 4300,
      })
      assert.equal((await env.core.projectBotBindings.listByProject('prj_bind_1')).length, 3)
      assert.equal((await env.core.projectBotBindings.listByTemplate('community.custom:worker')).length, 2)
    } finally {
      await env.close()
    }
  })

  test('KernelOutboxService delivers dispatch.created to proposals consumer, prunes bounded window, and marks lagged cursors expired', async () => {
    const env = await makeEnv()
    try {
      // 1) `dispatch.created` outbox event drives `markCardReworkingForDispatch` without direct Hub -> Proposals import
      const now = 10_000
      await env.db.query(
        `INSERT INTO acceptances (id, task_id, session_id, card_kind, status, turn_state, title, summary, created_at, updated_at)
         VALUES ('acc_outbox_1', 'tk_outbox_1', 'ses_outbox_1', 'acceptance', 'pending', 'waiting_agent', 'Outbox Card', 'Summary', $1, $1)`,
        [now - 1000],
      )
      await env.core.outbox.emit(
        'dispatch.created',
        { sessionId: 'ses_outbox_1', taskId: 'tk_outbox_1', now },
        { aggregateKind: 'session', aggregateId: 'ses_outbox_1', now },
      )
      const accRow = (await env.db.query<{ turn_state: string }>(
        `SELECT turn_state FROM acceptances WHERE id = 'acc_outbox_1'`,
      )).rows[0]
      assert.equal(accRow?.turn_state, 'reworking', 'dispatch.created outbox consumer must lock waiting_agent card in reworking')

      // 2) Bounded pruning (age + maxRows) marks lagged disabled/paused cursors as `expired`
      const baseTs = 1_000_000
      await env.core.outbox.ensureCursor('plugin.lagged', 0, baseTs)
      await env.core.outbox.setCursorStatus('plugin.lagged', 'paused', baseTs)

      const e1 = await env.core.outbox.emit('project.created', { id: 'p1' }, { now: baseTs })
      const e2 = await env.core.outbox.emit('project.updated', { id: 'p1' }, { now: baseTs + 1000 })
      const e3 = await env.core.outbox.emit('project.archived', { id: 'p1' }, { now: baseTs + 10 * 86_400_000 })
      assert.ok(e1.id < e2.id && e2.id < e3.id)

      const pruned = await env.core.outbox.prune({
        maxAgeMs: 7 * 86_400_000,
        maxRows: 100_000,
        now: baseTs + 10 * 86_400_000 + 1000,
      })
      assert.ok(pruned.deleted >= 2, `expected old events pruned, got ${pruned.deleted}`)
      assert.ok(pruned.expiredCursors >= 1)

      const lagged = await env.core.outbox.getCursor('plugin.lagged')
      assert.equal(lagged?.status, 'expired')
      assert.ok(lagged?.expiredAt !== null)

      // After fullResync(), resetExpiredCursor brings cursor back to active at head
      const recovered = await env.core.outbox.resetExpiredCursor('plugin.lagged', baseTs + 10 * 86_400_000 + 2000)
      assert.equal(recovered.status, 'active')
      assert.equal(recovered.expiredAt, null)
      assert.ok(recovered.lastEventId >= e3.id)

      // 3) Regression: pruning unrelated event types MUST NOT expire active filtered consumers (`inbox.proposals`)!
      const propsCurAfterPrune = await env.core.outbox.getCursor('inbox.proposals')
      assert.equal(propsCurAfterPrune?.status, 'active', 'active filtered consumer must survive pruning of unrelated events')

      await env.db.query(
        `INSERT INTO acceptances (id, task_id, session_id, card_kind, status, turn_state, title, summary, created_at, updated_at)
         VALUES ('acc_outbox_after_prune', 'tk_outbox_2', 'ses_outbox_2', 'acceptance', 'pending', 'waiting_agent', 'Post-Prune Card', 'Summary', $1, $1)`,
        [now],
      )
      await env.core.outbox.emit(
        'dispatch.created',
        { sessionId: 'ses_outbox_2', taskId: 'tk_outbox_2', now: now + 100 },
        { aggregateKind: 'session', aggregateId: 'ses_outbox_2', now: now + 100 },
      )
      const acc2 = (await env.db.query<{ turn_state: string }>(
        `SELECT turn_state FROM acceptances WHERE id = 'acc_outbox_after_prune'`,
      )).rows[0]
      assert.equal(acc2?.turn_state, 'reworking', 'inbox.proposals must continue processing dispatch.created after unrelated prune')

      // 4) Regression: concurrent emit() while consumer is in-flight must rescan and deliver BOTH events + failed delivery retries on drain
      const seenPayloads: string[] = []
      let releaseFirst!: () => void
      const firstStarted = new Promise<void>((r) => { releaseFirst = r })
      let unblockFirst!: () => void
      const firstGate = new Promise<void>((r) => { unblockFirst = r })
      let failOnce = true
      const unsub = env.core.outbox.registerConsumer('test.concurrent', ['bot.switched'], async (evt) => {
        const tag = String(evt.payload['tag'] ?? '')
        if (tag === 'first') {
          releaseFirst()
          await firstGate
        }
        if (tag === 'flaky' && failOnce) {
          failOnce = false
          throw new Error('transient db blip')
        }
        seenPayloads.push(tag)
      })
      try {
        const p1 = env.core.outbox.emit('bot.switched', { tag: 'first' })
        await firstStarted
        const p2 = env.core.outbox.emit('bot.switched', { tag: 'second' })
        unblockFirst()
        await Promise.all([p1, p2])
        assert.deepEqual(seenPayloads, ['first', 'second'], 'concurrent emit must not strand second event')

        await env.core.outbox.emit('bot.switched', { tag: 'flaky' })
        assert.deepEqual(seenPayloads, ['first', 'second'], 'failed handler must not advance cursor')
        const retried = await env.core.outbox.drainMatchingConsumers('bot.switched')
        assert.equal(retried, 1)
        assert.deepEqual(seenPayloads, ['first', 'second', 'flaky'], 'next drain must retry failed event')
      } finally {
        unsub()
      }
    } finally {
      await env.close()
    }
  })

  test('Human-Stop decoupling: work_links backfill, direct session unlock (task_id IS NULL), and atomic retryAcceptanceRework', async () => {
    const env = await makeEnv()
    try {
      const { retryAcceptanceRework } = await import('../src/proposals/service.ts')
      const stopTs = 10_000

      // Seed two sessions + stopped dispatch receipts (with task_id IS NULL!) linked to todos `td_hs_1` / `td_hs_2`
      await env.db.query(
        `INSERT INTO sessions (id, agent_id, title, state, created_at, last_at)
         VALUES ('ses_hs_1', 'claude', 'HS1', 'idle', $1, $1),
                ('ses_hs_2', 'claude', 'HS2', 'idle', $1, $1)`,
        [stopTs - 500],
      )
      const l1 = (await env.db.query<{ id: number }>(
        `INSERT INTO message_ledger (at, actor, tool, kind, session_id, summary, details)
         VALUES ($1, 'chief', 'todo_launch', 'intent', 'ses_hs_1', 'launch', '{"todo_id":"td_hs_1"}'::jsonb)
         RETURNING id`,
        [stopTs - 500],
      )).rows[0]!
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, agent_id, intent_id, stopped_by, completed_at, created_at)
         VALUES ('chief', 'req_hs_1', 'ses_hs_1', 'inp_hs_1', 'chief', 'claude', $1, 'human', $2, $3)`,
        [l1.id, stopTs, stopTs - 500],
      )

      // Autonomous dispatch for `td_hs_1` MUST be blocked with E_HUMAN_STOPPED
      await assert.rejects(
        () => env.core.hub.assertNotHumanStopped({ todoIds: ['td_hs_1'], now: stopTs + 100 }),
        (err: unknown) => err instanceof proto.ProtocolError && err.code === 'E_HUMAN_STOPPED',
      )

      // Direct human message in `ses_hs_1` (userInitiated=true, todoIds omitted!) must unlock `td_hs_1` in work_links
      await env.core.hub.assertNotHumanStopped({ sessionId: 'ses_hs_1', userInitiated: true, now: stopTs + 200 })
      assert.equal(await env.core.workLinks.latestHumanUnlockAt('daily.todo', 'td_hs_1'), stopTs + 200)
      await env.core.hub.assertNotHumanStopped({ todoIds: ['td_hs_1'], now: stopTs + 300 })

      // retryAcceptanceRework atomically unlocks `work_links` for linked todos
      const l2 = (await env.db.query<{ id: number }>(
        `INSERT INTO message_ledger (at, actor, tool, kind, session_id, summary, details)
         VALUES ($1, 'chief', 'todo_launch', 'intent', 'ses_hs_2', 'launch', '{"todo_id":"td_hs_2"}'::jsonb)
         RETURNING id`,
        [stopTs - 500],
      )).rows[0]!
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, agent_id, intent_id, stopped_by, completed_at, created_at)
         VALUES ('chief', 'req_hs_2', 'ses_hs_2', 'inp_hs_2', 'chief', 'claude', $1, 'human', $2, $3)`,
        [l2.id, stopTs, stopTs - 500],
      )
      await env.db.query(
        `INSERT INTO acceptances (id, session_id, card_kind, status, turn_state, title, summary, linked_todos, created_at, updated_at)
         VALUES ('acc_hs_2', 'ses_hs_2', 'acceptance', 'pending', 'waiting_agent', 'Retry Card', 'Sum', $1::jsonb, $2, $2)`,
        [JSON.stringify([{ todoId: 'td_hs_2', docPath: 'inbox/tasks', text: 'Fix bug' }]), stopTs],
      )
      await assert.rejects(
        () => env.core.hub.assertNotHumanStopped({ todoIds: ['td_hs_2'], now: stopTs + 100 }),
        (err: unknown) => err instanceof proto.ProtocolError && err.code === 'E_HUMAN_STOPPED',
      )
      await retryAcceptanceRework(
        { db: env.db, hub: env.core.hub, tasks: env.core.chief.tasks, log: env.core.hub.log },
        'acc_hs_2',
        { note: 'retry now', now: stopTs + 500 },
      )
      assert.equal(await env.core.workLinks.latestHumanUnlockAt('daily.todo', 'td_hs_2'), stopTs + 500)
      await env.core.hub.assertNotHumanStopped({ todoIds: ['td_hs_2'], now: stopTs + 600 })

      // Migration 0100 idempotent SQL replay backfills pre-existing acceptances.user_replied_at into work_links
      const { readFileSync } = await import('node:fs')
      const { join } = await import('node:path')
      const { MIGRATIONS_DIR } = await import('../src/db/pool.ts')
      const migSql = readFileSync(join(MIGRATIONS_DIR, '0100_plugin_kernel_foundation.sql'), 'utf8')
      await env.db.query(
        `INSERT INTO acceptances (id, session_id, card_kind, status, turn_state, title, summary, linked_todos, user_replied_at, created_at, updated_at)
         VALUES ('acc_mig_1', 'ses_mig_1', 'acceptance', 'pending', 'waiting_agent', 'Legacy Replied', 'Sum', $1::jsonb, $2, $3, $2)`,
        [JSON.stringify([{ todoId: 'td_mig_legacy', docPath: 'inbox/tasks', text: 'Legacy' }]), stopTs + 900, stopTs],
      )
      await env.db.query(migSql)
      await env.db.query(migSql) // second replay proves full idempotency
      assert.equal(await env.core.workLinks.latestHumanUnlockAt('daily.todo', 'td_mig_legacy'), stopTs + 900)
    } finally {
      await env.close()
    }
  })

  test('GET /api/v1/permissions/matrix serves kernel Agent x Device tiers independently of sources routes', async () => {
    const env = await makeEnv()
    try {
      const unauth = await env.app.inject({ method: 'GET', url: '/api/v1/permissions/matrix' })
      assert.equal(unauth.statusCode, 401)

      const pair = await env.pairDevice('matrix-mac')
      await env.db.query(
        `UPDATE devices SET node_hello = $2::jsonb WHERE id = $1`,
        [
          pair.deviceId,
          JSON.stringify({
            deviceId: pair.deviceId,
            agents: [
              { id: 'claude', name: 'Claude Code', kind: 'cli' },
              { id: 'codex', name: 'Codex', kind: 'cli' },
            ],
          }),
        ],
      )
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'read', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'read'`,
        [pair.deviceId, Date.now()],
      )
      await env.db.query(
        `INSERT INTO agent_device_tiers (device_id, agent_id, tier, updated_at, updated_by) VALUES ($1, 'claude', 'act', $2, 'test')`,
        [pair.deviceId, Date.now()],
      )

      const res = await env.app.inject({
        method: 'GET',
        url: '/api/v1/permissions/matrix',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(res.statusCode, 200, res.body)
      const body = res.json() as {
        defaultTier: string
        devices: Array<{
          deviceId: string
          chiefTier: string
          agents: Array<{ agentId: string; tier: string; inherited: boolean }>
        }>
      }
      assert.ok(['none', 'read', 'act'].includes(body.defaultTier))
      const dev = body.devices.find((d) => d.deviceId === pair.deviceId)
      assert.ok(dev, 'paired device must appear in /api/v1/permissions/matrix')
      assert.equal(dev.chiefTier, 'read')
      const claude = dev.agents.find((a) => a.agentId === 'claude')
      const codex = dev.agents.find((a) => a.agentId === 'codex')
      assert.deepEqual(
        { tier: claude?.tier, inherited: claude?.inherited },
        { tier: 'act', inherited: false },
      )
      assert.deepEqual(
        { tier: codex?.tier, inherited: codex?.inherited },
        { tier: 'read', inherited: true },
      )
    } finally {
      await env.close()
    }
  })
})
