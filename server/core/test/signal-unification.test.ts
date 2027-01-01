/**
 * Unified Signal Waist, TZ-Aware Cron (`util/cron.ts`), `docs.committed -> Rules.fireDocChange`,
 * `host.events.emit` / `host.bots.wake`, `botTemplates[].triggers`, and Generic `session.beforeOpen` Suite.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { validateSessionBeforeOpenResult, type PluginManifest } from '@anywhereai/protocol'
import { matchesCronInTimezone, minCronIntervalMinutes, parseCronExpression } from '../src/util/cron.ts'
import { commit } from '../src/docs/commit.ts'
import { makeEnv, stopShared, TestDevice, waitFor } from './helpers.ts'

after(async () => { await stopShared() })

test('Shared util/cron.ts enforces IANA timezone evaluation, Vixie dom/dow OR semantics, dow=7, and min interval floor', () => {
  const spec = parseCronExpression('30 9 * * 1-5')!
  assert.ok(spec)
  // 2026-12-10 is Thursday: 01:30 UTC == 09:30 Asia/Shanghai, 20:30-1d America/New_York
  const ts = Date.parse('2026-12-10T01:30:00Z')
  assert.equal(matchesCronInTimezone(spec, ts, 'Asia/Shanghai'), true)
  assert.equal(matchesCronInTimezone(spec, ts, 'UTC'), false)
  assert.equal(matchesCronInTimezone(spec, ts, 'America/New_York'), false)

  // dow=7 normalized to Sunday (0)
  const sunSpec = parseCronExpression('0 10 * * 7')!
  assert.equal(matchesCronInTimezone(sunSpec, Date.parse('2026-12-13T10:00:00Z'), 'UTC'), true)

  // Vixie OR semantics when BOTH dom and dow are restricted
  const vixie = parseCronExpression('0 12 15 * 1')! // 15th of month OR Monday
  assert.equal(matchesCronInTimezone(vixie, Date.parse('2026-12-14T12:00:00Z'), 'UTC'), true, 'Monday matches')
  assert.equal(matchesCronInTimezone(vixie, Date.parse('2026-12-15T12:00:00Z'), 'UTC'), true, '15th matches')
  assert.equal(matchesCronInTimezone(vixie, Date.parse('2026-12-16T12:00:00Z'), 'UTC'), false)

  // Frequency floor checks
  assert.equal(minCronIntervalMinutes(parseCronExpression('* * * * *')!), 1)
  assert.equal(minCronIntervalMinutes(parseCronExpression('*/3 * * * *')!), 3)
  assert.equal(minCronIntervalMinutes(parseCronExpression('*/5 * * * *')!), 5)
  assert.equal(minCronIntervalMinutes(parseCronExpression('0 */2 * * *')!), 120)

  // R3 P2-14: Reject trailing garbage in cron numeric fields
  assert.equal(parseCronExpression('1abc * * * *'), null)
  assert.equal(parseCronExpression('*/5foo * * * *'), null)
  assert.equal(parseCronExpression('1-5bar * * * *'), null)
})

test('validateSessionBeforeOpenResult rejects raw cwd, unknown keys, oversized pluginMeta, and deep nesting', () => {
  const ok = validateSessionBeforeOpenResult({
    workspaceAllocationId: 'alloc_1',
    pluginMeta: { branch: 'feat/x', count: 2 },
    elevateTaint: 'external_untrusted',
  })
  assert.equal(ok.ok, true)

  const rawCwdRejected = validateSessionBeforeOpenResult({ cwd: '/etc' })
  assert.equal(rawCwdRejected.ok, false, 'raw cwd mutation MUST be rejected (plugins must use workspaceAllocationId)')

  const unknownKey = validateSessionBeforeOpenResult({ workspaceAllocationId: 'alloc_1', evilField: true })
  assert.equal(unknownKey.ok, false)

  const huge = validateSessionBeforeOpenResult({ pluginMeta: { blob: 'x'.repeat(5_000) } })
  assert.equal(huge.ok, false)

  const tooDeep = validateSessionBeforeOpenResult({ pluginMeta: { a: { b: { c: { d: 1 } } } } })
  assert.equal(tooDeep.ok, false)
})

test('End-to-end Signal Waist: docs.committed -> Rules.fireDocChange, host.events.emit -> template trigger, host.bots.wake ACL, PluginScheduler TZ cron, and session.beforeOpen pluginMeta', async () => {
  const fixedNow = Date.parse('2026-12-10T01:30:00Z') // 09:30 Asia/Shanghai
  const env = await makeEnv({}, { chiefNow: () => fixedNow, docNow: () => fixedNow })
  const pair = await env.pairDevice('sig-host')
  const dev = new TestDevice(env, pair.token, 'sig-host')
  dev.agents = [
    { id: 'chief', kind: 'super', name: 'Anywhere', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false } },
    { id: 'cli-1', kind: 'cli', name: 'Claude', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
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
  dev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))

  try {
    await dev.connect()
    await env.core.chief.wakeDispatcher.stop()
    await env.core.chief.proactivity.update({ enabled: true, timezone: 'Asia/Shanghai' })

    // 1. docs.committed -> core:rules-doc-change -> Rules.fireDocChange() -> durable Chief wake!
    await env.core.chief.rules.create({
      name: 'Watch Architecture Doc',
      triggerKind: 'doc_change',
      condition: { pathGlob: 'notes/arch*' },
      action: { kind: 'wake', text: '架构文档已变更，请核查' },
      priority: 75,
    })
    const commitHttp = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        description: 'update arch note',
        writes: [{ path: 'notes/arch-v2', body: '---\ntype: note\ncreated: 2026-12-10\n---\n# Arch\nUpdated.\n' }],
      },
    })
    assert.equal(commitHttp.status, 200, JSON.stringify(commitHttp.body))
    assert.equal(commitHttp.body.ok, true)
    await waitFor(async () => {
      const r = await env.db.query<{ kind: string; text: string }>(`SELECT kind, text FROM chief_wakes WHERE kind = 'custom_rule' AND text LIKE '%架构文档已变更%'`)
      return r.rows.length > 0
    }, 5_000)

    // 2. Register a third-party plugin with:
    //    - `session.beforeOpen` hook
    //    - `scheduledJobs` (in-proc handler)
    //    - `botTemplates` with BOTH an `event` trigger (`sigdemo:pr.opened`) AND a `schedule` trigger (`30 9 * * *`)
    const manifest: PluginManifest = {
      id: 'community.sig-demo',
      slug: 'sigdemo',
      version: '1.0.0',
      pluginApiVersion: '1.0',
      displayName: { zh: '信号测试插件', en: 'Signal Demo' },
      description: { zh: '测试信号', en: 'Test signals' },
      author: { name: 'Tester' },
      license: 'Apache-2.0',
      engines: { anywhereai: '>=0.2.0-0' },
      runtime: { core: { kind: 'none' } },
      permissions: ['storage:kv', 'session:lifecycle', 'bot:register', 'events:emit', 'bots:wake', 'scheduler:jobs'],
      contributes: {
        ui: {
          draftSessionOptions: [
            {
              id: 'demo-opts',
              label: { zh: '演示选项', en: 'Demo Options' },
              fields: {
                enableDemo: {
                  type: 'boolean',
                  title: { zh: '启用演示', en: 'Enable Demo' },
                  default: false,
                },
              },
            },
          ],
        },
        scheduledJobs: [{ id: 'ping', method: 'onPingJob', cron: '30 9 * * *', respectQuietHours: false }],
        botTemplates: [
          {
            key: 'reviewer',
            defaultName: { zh: 'PR 审查工兵', en: 'PR Reviewer' },
            defaultRole: { zh: '审查员', en: 'Reviewer' },
            baseSystemPrompt: { zh: '审查 PR 变更。', en: 'Review PR changes.' },
            executionStance: 'scoped_mcp_only',
            nativeToolPolicy: 'deny_all',
            headless: true,
            allowExternalMcpRelay: false,
            cardinality: 'singleton',
            sessionMode: 'ephemeral_worker',
            defaultReportsTo: 'none',
            defaultToolGrants: { coreTools: ['session_list'] },
            triggers: [
              { kind: 'event', eventName: 'sigdemo:pr.opened' },
              { kind: 'schedule', defaultCron: '30 9 * * *', configurable: false },
              { kind: 'schedule', defaultCron: '* * * * *', configurable: false }, // < 5 min floor -> MUST be skipped!
            ],
          },
        ],
      },
    }
    let scheduledJobRan = 0
    await env.hub.plugins.installPlugin({
      manifest,
      trustTier: 'community_local',
      enabled: true,
      scheduledJobHandlers: {
        onPingJob: async () => {
          scheduledJobRan++
          return { ok: true }
        },
      },
      onSessionBeforeOpen: async (req) => {
        if (req.options['enableDemo'] === true) {
          return {
            pluginMeta: { tag: 'from-before-open', mode: 'strict' },
            elevateTaint: 'external_untrusted',
          }
        }
        return undefined
      },
    })

    const botRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        kind: 'custom',
        name: 'PR Reviewer Instance',
        templateId: 'community.sig-demo:reviewer',
        executionMode: 'server',
        executorKind: 'dsh-builtin',
        hostDeviceId: pair.deviceId,
        hostAgentId: 'chief',
      },
    })
    assert.equal(botRes.status, 201, JSON.stringify(botRes.body))
    const reviewerBotId = botRes.body.bot.id as string

    // 3. `host.events.emit` rejects forged kernel topics (`session.turnEnded`) and other plugin namespaces!
    await assert.rejects(
      () => env.hub.sidecars.hostBridge!.emitEvent!('community.sig-demo', { eventName: 'session.turnEnded', payload: {} }),
      (e: any) => e?.code === 'E_FORBIDDEN',
    )
    await assert.rejects(
      () => env.hub.sidecars.hostBridge!.emitEvent!('community.sig-demo', { eventName: 'plugin:community.other:foo', payload: {} }),
      (e: any) => e?.code === 'E_FORBIDDEN',
    )

    // Own-slug event succeeds and fires `core:bot-template-triggers` -> tainted wake to reviewerBotId!
    const emitted = await env.hub.sidecars.hostBridge!.emitEvent!('community.sig-demo', {
      eventName: 'sigdemo:pr.opened',
      payload: { prNumber: 42 },
    })
    assert.equal(emitted.ok, true)
    assert.equal(emitted.eventType, 'sigdemo:pr.opened')
    await waitFor(async () => {
      const r = await env.db.query<{ text: string; taint_level: string; source_plugin_id: string }>(
        `SELECT text, taint_level, source_plugin_id FROM chief_wakes WHERE target_agent_id = $1 AND kind = 'plugin_signal'`,
        [reviewerBotId],
      )
      return r.rows.length > 0
    }, 5_000)
    const trigWake = (await env.db.query<{ text: string; taint_level: string; source_plugin_id: string }>(
      `SELECT text, taint_level, source_plugin_id FROM chief_wakes WHERE target_agent_id = $1 AND kind = 'plugin_signal' LIMIT 1`,
      [reviewerBotId],
    )).rows[0]!
    assert.equal(trigWake.taint_level, 'external_untrusted')
    assert.equal(trigWake.source_plugin_id, 'community.sig-demo')
    assert.match(trigWake.text, /<untrusted_data source="event:community\.sig-demo"/)

    // 4. `host.bots.wake`: third-party plugin CANNOT wake Chief, CAN wake own template Bot!
    await assert.rejects(
      () => env.hub.sidecars.hostBridge!.wakeBot!('community.sig-demo', {
        botId: 'chief',
        dedupeKey: 'evil-wake-chief',
        text: 'wake chief',
      }),
      (e: any) => e?.code === 'E_FORBIDDEN',
    )
    const ownWake = await env.hub.sidecars.hostBridge!.wakeBot!('community.sig-demo', {
      botId: reviewerBotId,
      dedupeKey: 'own-wake-1',
      title: 'Manual PR Check',
      text: 'Check PR #99',
    })
    assert.equal(ownWake.ok, true)
    assert.ok(ownWake.wakeId)

    // 5. PluginSchedulerService TZ-aware cron + template schedule trigger + >= 5m floor
    env.core.pluginScheduler.sync()
    const schedRes = await env.core.pluginScheduler.tickCronJobs(fixedNow)
    assert.equal(schedRes.jobsTriggered, 1)
    assert.equal(schedRes.templateTriggersFired, 1, 'only 30 9 * * * fires; * * * * * skipped by >= 5m third-party floor')
    await waitFor(() => scheduledJobRan === 1, 3_000)

    // 6. Generic `session.beforeOpen` persists `sessions.plugin_meta` and raises `session_taint_state`!
    const openRes = await env.http('POST', '/api/v1/sessions', {
      body: {
        deviceId: pair.deviceId,
        agentId: 'cli-1',
        mode: 'new',
        pluginOptions: { 'community.sig-demo': { enableDemo: true } },
      },
    })
    assert.equal(openRes.status, 201, JSON.stringify(openRes.body))
    const sid = openRes.body.session.id as string
    const sessRow = (await env.db.query<{ plugin_meta: any }>(`SELECT plugin_meta FROM sessions WHERE id = $1`, [sid])).rows[0]
    assert.deepEqual(sessRow?.plugin_meta?.['community.sig-demo'], { tag: 'from-before-open', mode: 'strict' })
    assert.equal(await env.hub.sessionTaint.getEffectiveTaint(sid), 'external_untrusted')

    // 7. R2 P1-5: uninstall(purge) cleans up orphaned template Bots & revokes tokens!
    await env.hub.plugins.uninstall('community.sig-demo', { mode: 'purge' })
    const botAfterPurge = (await env.db.query<{ status: string }>(`SELECT status FROM bots WHERE id = $1`, [reviewerBotId])).rows[0]
    assert.equal(botAfterPurge?.status, 'deleted', 'uninstall(purge) MUST mark orphaned template Bots deleted')
  } finally {
    dev.close()
    await env.close()
  }
})
