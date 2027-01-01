import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, ev } from './helpers.ts'
import { normalizeUsagePayload, recordSystemTokenUsage } from '../src/analytics/token-usage.ts'

after(async () => { await stopShared() })

function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'aa-token-usage-test-'))
}

test('normalizeUsagePayload handles disjoint DSH, inclusive Claude/Codex, legacy cached, and context-only payloads', () => {
  // 1) DSH runtime: input is uncached only; total input = input + cacheRead + cacheWrite
  const dsh = normalizeUsagePayload(
    { usage: { tokens: { input: 1000, output: 250, cacheRead: 4000, cacheWrite: 500 } } },
    { isDshRuntime: true },
  )
  assert.ok(dsh)
  assert.equal(dsh.tokens.uncachedInput, 1000)
  assert.equal(dsh.tokens.input, 5500)
  assert.equal(dsh.tokens.output, 250)
  assert.equal(dsh.tokens.total, 5750)

  // 2) Claude / Codex inclusive: input already includes cacheRead + cacheWrite
  const claude = normalizeUsagePayload(
    { usage: { tokens: { input: 5500, output: 250, cacheRead: 4000, cacheWrite: 500, reasoning: 80 } } },
    { isDshRuntime: false },
  )
  assert.ok(claude)
  assert.equal(claude.tokens.input, 5500)
  assert.equal(claude.tokens.uncachedInput, 1000)
  assert.equal(claude.tokens.output, 250)
  assert.equal(claude.tokens.reasoning, 80)
  assert.equal(claude.tokens.total, 5750)

  // 3) Legacy claude-sdk `cached` key (disjoint)
  const legacy = normalizeUsagePayload(
    { usage: { tokens: { input: 800, output: 120, cached: 2000 } } },
    { isDshRuntime: false },
  )
  assert.ok(legacy)
  assert.equal(legacy.tokens.input, 2800)
  assert.equal(legacy.tokens.uncachedInput, 800)
  assert.equal(legacy.tokens.cacheRead, 2000)
  assert.equal(legacy.tokens.total, 2920)

  // 4) Context-only snapshot (no `tokens`) must be ignored
  assert.equal(normalizeUsagePayload({ usage: { context: { used: 12000, limit: 200000 } } }), null)
  assert.equal(normalizeUsagePayload({ usage: { tokens: { input: 0, output: 0 } } }), null)
})

test('GET /api/v1/analytics/tokens splits system vs work_agent accurately across days, deduplicates Claude preludes, and folds Core LLM runs', async () => {
  const dataDir = tmpDataDir()
  // Fixed clock: 2026-12-04 15:00:00 Asia/Shanghai (UTC+8) = 2026-12-04T07:00:00Z
  const nowMs = Date.parse('2026-12-04T07:00:00.000Z')
  const todayMs = Date.parse('2026-12-04T03:00:00.000Z') // 2026-12-04 11:00 CST
  const yesterdayMs = Date.parse('2026-12-03T06:00:00.000Z') // 2026-12-03 14:00 CST
  const env = await makeEnv({ AA_DATA_DIR: dataDir }, { chiefNow: () => nowMs })
  try {
    const devPair = await env.pairDevice('mac-workstation')
    const dev = new TestDevice(env, devPair.token, 'mac-workstation')
    dev.agents = [
      { id: 'chief', name: 'Anywhere', kind: 'super', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'ag_monitor', name: '信息源Bot', kind: 'server-bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'ag_reporter', name: '简报Bot', kind: 'server-bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'ag_custom', name: '财务助手', kind: 'server-bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'claude', name: 'Claude Code', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'codex', name: 'Codex', kind: 'cli', engine: { runtime: 'codex' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    ]
    await dev.connect()

    // Create sessions for each agent
    await dev.upsertSession('ses_chief', { agentId: 'chief', title: 'Anywhere' })
    await dev.upsertSession('ses_monitor', { agentId: 'ag_monitor', title: '信息源分析' })
    await dev.upsertSession('ses_reporter', { agentId: 'ag_reporter', title: '每日简报' })
    await dev.upsertSession('ses_custom', { agentId: 'ag_custom', title: '报销核对' })
    await dev.upsertSession('ses_claude', { agentId: 'claude', title: 'Refactor API' })
    await dev.upsertSession('ses_codex', { agentId: 'codex', title: 'Fix tests' })

    // Append events:
    // 1) Chief (system, DSH disjoint): 1000 uncached + 2000 cacheRead + 300 output = 3300 today
    await dev.append('ses_chief', [
      ev('ses_chief', 'usage', 1, { usage: { tokens: { input: 1000, cacheRead: 2000, output: 300 } } }),
    ])
    // 2) Reporter bot (system, DSH disjoint): 500 uncached + 1000 cacheRead + 200 output = 1700 today
    await dev.append('ses_reporter', [
      ev('ses_reporter', 'usage', 1, { usage: { tokens: { input: 500, cacheRead: 1000, output: 200 } } }),
    ])
    // 3) Custom server bot (system, DSH disjoint): 400 uncached + 100 output = 500 yesterday
    await dev.append('ses_custom', [
      ev('ses_custom', 'usage', 1, { usage: { tokens: { input: 400, output: 100 } } }),
    ])
    // 4) Claude work agent (inclusive): includes a historical duplicate output=0 prelude right before the real output event, plus a context-only event
    await dev.append('ses_claude', [
      ev('ses_claude', 'usage', 1, { usage: { tokens: { input: 6000, cacheRead: 4000, output: 0 } } }),
      ev('ses_claude', 'usage', 2, { usage: { tokens: { input: 6000, cacheRead: 4000, output: 800 } } }),
      ev('ses_claude', 'usage', 3, { usage: { context: { tokens: 6800, contextWindow: 200000, percent: 3.4 } } }),
    ])
    // 5) Codex work agent (inclusive): 3000 input (2000 cacheRead) + 400 output = 3400 yesterday
    await dev.append('ses_codex', [
      ev('ses_codex', 'usage', 1, { usage: { tokens: { input: 3000, cacheRead: 2000, output: 400, reasoning: 150 } } }),
    ])

    // Pin exact received_at timestamps so yesterday vs today buckets are deterministic
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id IN ('ses_chief', 'ses_reporter', 'ses_claude')`, [todayMs])
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id IN ('ses_custom', 'ses_codex')`, [yesterdayMs])

    // 6) Core-side extraction_runs (monitor worker LLM): 900 in + 100 out = 1000 today
    await env.db.query(
      `INSERT INTO extraction_runs(id, stage, model, tokens_in, tokens_out, outcome, started_at, ended_at)
       VALUES ($1, 'extract', 'claude-sonnet', 900, 100, 'candidates', $2, $2)`,
      ['ex_run_1', todayMs],
    )

    // 7) Core-side system_token_usage (digest memory AI): 700 in + 150 out = 850 yesterday
    await recordSystemTokenUsage(env.db, {
      occurredAt: yesterdayMs,
      source: 'digest',
      model: 'gpt-4.1-mini',
      tokensIn: 700,
      tokensOut: 150,
    })

    // Query HTTP endpoint
    const res = await env.http('GET', '/api/v1/analytics/tokens', {
      query: { days: 7, tz: 'Asia/Shanghai' },
    })
    assert.equal(res.status, 200)
    const report = res.body
    assert.equal(report.timezone, 'Asia/Shanghai')
    assert.equal(report.days, 7)
    assert.equal(report.fromDate, '2026-11-28')
    assert.equal(report.toDate, '2026-12-04')
    assert.equal(report.daily.length, 7)

    const todayRow = report.daily.find((d: any) => d.date === '2026-12-04')
    const yestRow = report.daily.find((d: any) => d.date === '2026-12-03')
    assert.ok(todayRow)
    assert.ok(yestRow)

    // Today system: Chief (3300) + Reporter (1700) + Core monitor extraction_run (1000) = 6000
    assert.equal(todayRow.system.total, 6000)
    // Today workAgents: Claude (6800, prelude output=0 deduped, context-only ignored!)
    assert.equal(todayRow.workAgents.total, 6800)
    assert.equal(todayRow.workAgents.calls, 1)
    assert.equal(todayRow.total.total, 12800)
    assert.equal(report.today.total.total, 12800)

    // Yesterday system: Custom bot (500) + Digest AI (850) = 1350
    assert.equal(yestRow.system.total, 1350)
    // Yesterday workAgents: Codex (3400)
    assert.equal(yestRow.workAgents.total, 3400)
    assert.equal(yestRow.workAgents.reasoning, 150)
    assert.equal(yestRow.total.total, 4750)

    // Combined 7-day totals
    assert.equal(report.totals.system.total, 7350)
    assert.equal(report.totals.workAgents.total, 10200)
    assert.equal(report.totals.total.total, 17550)

    // Breakdown checks
    const byKey = new Map<string, any>(report.byAgent.map((a: any) => [a.key, a]))
    assert.equal(byKey.get('system:chief')?.category, 'system')
    assert.equal(byKey.get('system:chief')?.role, 'chief')
    assert.equal(byKey.get('system:chief')?.tokens.total, 3300)
    assert.equal(byKey.get('system:reporter')?.role, 'reporter')
    assert.equal(byKey.get('system:monitor')?.role, 'monitor')
    assert.equal(byKey.get('system:monitor')?.tokens.total, 1000)
    assert.equal(byKey.get('system:llm:digest')?.role, 'digest')
    assert.equal(byKey.get('system:llm:digest')?.tokens.total, 850)

    const workEntries = report.byAgent.filter((a: any) => a.category === 'work_agent')
    assert.equal(workEntries.length, 2)
    assert.ok(workEntries.some((a: any) => a.agentId === 'claude' && a.tokens.total === 6800))
    assert.ok(workEntries.some((a: any) => a.agentId === 'codex' && a.tokens.total === 3400))

    // Validation & Auth checks
    const badDays = await env.http('GET', '/api/v1/analytics/tokens', { query: { days: 999 } })
    assert.equal(badDays.status, 400)
    const badTz = await env.http('GET', '/api/v1/analytics/tokens', { query: { tz: 'Not/A_Timezone' } })
    assert.equal(badTz.status, 400)
    const unauth = await env.http('GET', '/api/v1/analytics/tokens', { token: null })
    assert.equal(unauth.status, 401)

    dev.ws.close()
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('normalizeUsagePayload guards Codex output==cacheRead coincidence, skips fork copies, and accepts alias field names', () => {
  // Codex coincidence: input=5000 (inclusive of cacheRead=500), output=500, context.tokens=5500 (= input+output == input+cacheRead!)
  const codexCoincidence = normalizeUsagePayload(
    { usage: { tokens: { input: 5000, output: 500, cacheRead: 500 }, context: { tokens: 5500, contextWindow: 200000 } } },
    { isDshRuntime: false },
  )
  assert.ok(codexCoincidence)
  assert.equal(codexCoincidence.tokens.input, 5000, 'must NOT false-positive as disjoint on Codex when output == cacheRead')
  assert.equal(codexCoincidence.tokens.uncachedInput, 4500)
  assert.equal(codexCoincidence.tokens.total, 5500)

  // Claude inclusive event inside a session that later switched to DSH (`isDshRuntime: true`): context.tokens == rawInput overrides
  const claudeInDshSession = normalizeUsagePayload(
    { usage: { tokens: { input: 10000, output: 300, cacheRead: 8000 }, context: { tokens: 10000, contextWindow: 200000 } } },
    { isDshRuntime: true },
  )
  assert.ok(claudeInDshSession)
  assert.equal(claudeInDshSession.tokens.input, 10000)
  assert.equal(claudeInDshSession.tokens.uncachedInput, 2000)

  // Fork-inherited copies must be skipped
  assert.equal(
    normalizeUsagePayload({ usage: { inheritedFromFork: true, tokens: { input: 5000, output: 200 } } }),
    null,
  )

  // Snake/camel aliases (ACP / OpenAI / Anthropic style)
  const aliased = normalizeUsagePayload(
    { usage: { tokens: { input_tokens: 4000, output_tokens: 250, cache_read_input_tokens: 3000, thought_tokens: 80 }, messageId: 'msg_1' } },
    { isDshRuntime: false },
  )
  assert.ok(aliased)
  assert.equal(aliased.messageId, 'msg_1')
  assert.equal(aliased.tokens.input, 4000)
  assert.equal(aliased.tokens.cacheRead, 3000)
  assert.equal(aliased.tokens.reasoning, 80)
  assert.equal(aliased.tokens.output, 250)
})

test('Token usage tracks ALL Bot types across switched executors, DSH aliases, forks, deletions, timezone boundaries, and coverage', async () => {
  const dataDir = tmpDataDir()
  // Clock: 2026-12-04 15:00:00 Asia/Shanghai (UTC+8) = 2026-12-04T07:00:00Z
  const nowMs = Date.parse('2026-12-04T07:00:00.000Z')
  // Midnight boundary timestamp: 2026-12-03T17:00:00Z == 2026-12-04 01:00:00 Asia/Shanghai (today in CST, yesterday in UTC!)
  const cstTodayUtcYesterdayMs = Date.parse('2026-12-03T17:00:00.000Z')
  const todayNoonCstMs = Date.parse('2026-12-04T04:00:00.000Z')
  const switchAtMs = Date.parse('2026-12-04T02:00:00.000Z')
  const beforeSwitchMs = Date.parse('2026-12-04T01:00:00.000Z')
  const afterSwitchMs = Date.parse('2026-12-04T03:00:00.000Z')

  const env = await makeEnv({ AA_DATA_DIR: dataDir }, { chiefNow: () => nowMs })
  try {
    const devPair = await env.pairDevice('mac-studio')
    const dev = new TestDevice(env, devPair.token, 'mac-studio')
    dev.agents = [
      { id: 'claude', name: 'Claude Code', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'codex', name: 'Codex', kind: 'cli', engine: { runtime: 'codex' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'antigravity', name: 'Antigravity', kind: 'acp-cli', engine: { runtime: 'acp' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    ]
    await dev.connect()

    const devId = devPair.deviceId

    // Register projects & diverse Bots in `bots` table:
    // 1) Chief switched to Claude (`local-cli`)
    await env.db.query(
      `UPDATE bots SET executor_kind='local-cli', executor_engine='claude', host_device_id=$1, host_agent_id='claude', name='Anywhere' WHERE id='chief'`,
      [devId],
    )
    // 2) Project Alpha + its Keeper Bot switched mid-session from DSH -> Claude + legacy DSH binding alias
    await env.db.query(
      `INSERT INTO projects(id, slug, name, device_id, root_path, status, bot_agent_id, bot_device_id, created_at, updated_at)
       VALUES ('proj_alpha', 'opsd', 'OPSD', $1, '/tmp/opsd', 'active', 'bot_opsd', $1, $2, $2)`,
      [devId, beforeSwitchMs],
    )
    await env.db.query(
      `INSERT INTO bots(id, kind, name, status, memory_path, project_id, execution_mode, executor_kind, executor_engine, host_device_id, host_agent_id, created_at, updated_at)
       VALUES
         ('bot_opsd', 'project', 'OPSD 管家', 'active', 'bots/bot_opsd/memory', 'proj_alpha', 'local', 'local-cli', 'claude', $1, 'claude', $2, $2),
         ('bot_shift', 'project', 'Shift 管家', 'active', 'bots/bot_shift/memory', NULL, 'local', 'acp', 'antigravity', $1, 'antigravity', $2, $2),
         ('bot_lit', 'custom', '文献阅读 Bot', 'active', 'bots/bot_lit/memory', NULL, 'local', 'local-cli', 'codex', $1, 'codex', $2, $2),
         ('bot_ext', 'external', '外部研究 Bot', 'active', 'bots/bot_ext/memory', NULL, 'server', 'external-mcp', 'external', NULL, NULL, $2, $2),
         ('bot_idle', 'custom', '空闲助手', 'active', 'bots/bot_idle/memory', NULL, 'server', 'dsh-builtin', 'dsh', NULL, NULL, $2, $2),
         ('bot_gone', 'custom', '已删旧助手', 'deleted', 'bots/bot_gone/memory', NULL, 'server', 'dsh-builtin', 'dsh', NULL, NULL, $2, $2)`,
      [devId, beforeSwitchMs],
    )
    await env.db.query(`UPDATE bots SET template_id = 'community.literature:analyst' WHERE id = 'bot_lit'`)
    await env.db.query(
      `INSERT INTO bot_dsh_bindings(bot_id, device_id, agent_id) VALUES ('bot_opsd', $1, 'dsh_legacy_opsd_alias')`,
      [devId],
    )

    // Create sessions:
    // A) Chief switched to Claude: `agent_id = 'claude'`, `bot_id = 'chief'`, `executor_kind = 'local-cli'`
    await dev.upsertSession('ses_chief_cc', { agentId: 'claude', title: 'Anywhere' })
    await env.db.query(`UPDATE sessions SET bot_id='chief', executor_kind='local-cli', execution_mode='local' WHERE id='ses_chief_cc'`)
    // B) OPSD Keeper switched from DSH -> Claude on the SAME session (record switch history!)
    await dev.upsertSession('ses_opsd', { agentId: 'claude', title: 'OPSD 管家' })
    await env.db.query(`UPDATE sessions SET bot_id='bot_opsd', executor_kind='local-cli', execution_mode='local', project_id='proj_alpha' WHERE id='ses_opsd'`)
    await env.db.query(
      `INSERT INTO bot_execution_switches(id, bot_id, session_id, from_mode, to_mode, from_executor_kind, to_executor_kind, from_device_id, to_device_id, from_agent_id, to_agent_id, capability_status, switched_at)
       VALUES ('sw_1', 'bot_opsd', 'ses_opsd', 'server', 'local', 'dsh-builtin', 'local-cli', $1, $1, 'dsh_legacy_opsd_alias', 'claude', 'full', $2)`,
      [devId, switchAtMs],
    )
    // B2) Legacy OPSD session with `bot_id IS NULL` using DSH alias `dsh_legacy_opsd_alias` (must merge into `bot_opsd`!)
    await dev.upsertSession('ses_opsd_legacy', { agentId: 'dsh_legacy_opsd_alias', title: 'OPSD legacy' })
    // C) Shift Keeper running on Antigravity ACP: ran 2 turns & emitted context-only snapshots (no `usage.tokens`) -> must show in `registeredBots` as `executor_unreported`!
    await dev.upsertSession('ses_shift_acp', { agentId: 'antigravity', title: 'Shift 管家' })
    await env.db.query(`UPDATE sessions SET bot_id='bot_shift', executor_kind='acp', execution_mode='local' WHERE id='ses_shift_acp'`)
    // D) Plugin Bot (`community.literature:analyst`) running on Codex
    await dev.upsertSession('ses_lit', { agentId: 'codex', title: '文献阅读' })
    await env.db.query(`UPDATE sessions SET bot_id='bot_lit', executor_kind='local-cli', execution_mode='local' WHERE id='ses_lit'`)
    // E) External Bot
    await dev.upsertSession('ses_ext', { agentId: 'bot_ext', title: '外部研究' })
    await env.db.query(`UPDATE sessions SET bot_id='bot_ext', executor_kind='external-mcp', execution_mode='server' WHERE id='ses_ext'`)
    // F) Soft-deleted Bot (archived session)
    await dev.upsertSession('ses_gone', { agentId: 'bot_gone', title: '已删旧助手' })
    await env.db.query(`UPDATE sessions SET bot_id='bot_gone', state='archived', executor_kind='dsh-builtin' WHERE id='ses_gone'`)
    // G) Ordinary user Claude Code session (`bot_id IS NULL`) — will be forked AND another user session will be deleted!
    await dev.upsertSession('ses_user_cc', { agentId: 'claude', title: 'User Work' })
    await dev.upsertSession('ses_user_cc_fork', { agentId: 'claude', title: 'User Work Fork' })
    await dev.upsertSession('ses_user_deleted', { agentId: 'codex', title: 'Will Be Deleted' })

    // Append events:
    // A) Chief on Claude (inclusive): 6000 input (4000 cacheRead) + 500 output = 6500 (MUST NOT double-count cacheRead!)
    //    Also test duplicate `messageId` multi-block frames + interleaved context-only prelude!
    await dev.append('ses_chief_cc', [
      ev('ses_chief_cc', 'usage', 1, { usage: { tokens: { input: 6000, cacheRead: 4000, output: 0 } } }),
      ev('ses_chief_cc', 'usage', 2, { usage: { context: { tokens: 6000, contextWindow: 200000, percent: 3 } } }),
      ev('ses_chief_cc', 'usage', 3, { usage: { tokens: { input: 6000, cacheRead: 4000, output: 50 }, messageId: 'msg_chief_1' } }),
      ev('ses_chief_cc', 'usage', 4, { usage: { tokens: { input: 6000, cacheRead: 4000, output: 500 }, messageId: 'msg_chief_1' } }),
    ])
    // B) OPSD Keeper switched mid-session:
    //    seq 1 BEFORE switch (DSH disjoint, no context): 1000 uncached + 2000 cacheRead + 200 output = 3200
    //    seq 2 AFTER switch (Claude inclusive): 5000 input (3000 cacheRead) + 300 output = 5300
    await dev.append('ses_opsd', [
      ev('ses_opsd', 'usage', 1, { usage: { tokens: { input: 1000, cacheRead: 2000, output: 200 } } }),
      ev('ses_opsd', 'usage', 2, { usage: { tokens: { input: 5000, cacheRead: 3000, output: 300 } } }),
    ])
    // B2) Legacy OPSD DSH session (disjoint): 400 uncached + 600 cacheRead + 100 output = 1100
    await dev.append('ses_opsd_legacy', [
      ev('ses_opsd_legacy', 'usage', 1, { usage: { tokens: { input: 400, cacheRead: 600, output: 100 } } }),
    ])
    // C) Shift Keeper on Antigravity ACP: 2 completed turns + 1 context-only usage_update (no `tokens`)
    await dev.append('ses_shift_acp', [
      ev('ses_shift_acp', 'usage', 1, { usage: { context: { tokens: 12000, contextWindow: 1000000, percent: 1.2 } } }),
      ev('ses_shift_acp', 'turn_ended', 2, { outcome: { kind: 'completed' } }),
      ev('ses_shift_acp', 'turn_ended', 3, { outcome: { kind: 'completed' } }),
    ])
    // D) Plugin Bot on Codex (inclusive): 2000 input (1000 cacheRead) + 400 output (reasoning 100) = 2400
    await dev.append('ses_lit', [
      ev('ses_lit', 'usage', 1, { usage: { tokens: { input: 2000, cacheRead: 1000, output: 400, reasoning: 100 } } }),
    ])
    // E) External Bot: 1500 input + 300 output = 1800
    await dev.append('ses_ext', [
      ev('ses_ext', 'usage', 1, { usage: { tokens: { input: 1500, output: 300 } } }),
    ])
    // F) Soft-deleted archived Bot: 700 uncached + 300 cacheRead + 100 output = 1100
    await dev.append('ses_gone', [
      ev('ses_gone', 'usage', 1, { usage: { tokens: { input: 700, cacheRead: 300, output: 100 } } }),
    ])
    // G) User Claude session (at CST 01:00 = UTC previous day!): 4000 input + 500 output = 4500
    await dev.append('ses_user_cc', [
      ev('ses_user_cc', 'usage', 1, { usage: { tokens: { input: 4000, cacheRead: 2000, output: 500 } } }),
    ])
    // Pin timestamps BEFORE forking so fork copies the exact same received_at
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id = 'ses_opsd' AND seq = 1`, [beforeSwitchMs])
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id = 'ses_opsd' AND seq = 2`, [afterSwitchMs])
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id IN ('ses_chief_cc','ses_opsd_legacy','ses_shift_acp','ses_lit','ses_ext','ses_gone')`, [todayNoonCstMs])
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id = 'ses_user_cc'`, [cstTodayUtcYesterdayMs])

    // Fork `ses_user_cc` -> `ses_user_cc_fork`, then add a new 1000-token turn on the fork!
    await env.hub.store.copyForkTimeline('ses_user_cc', 'ses_user_cc_fork')
    await dev.append('ses_user_cc_fork', [
      ev('ses_user_cc_fork', 'usage', 10, { usage: { tokens: { input: 800, output: 200 } } }),
    ])
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id = 'ses_user_cc_fork' AND seq > 1`, [todayNoonCstMs])

    // Deleted user Codex session: 3000 input + 600 output = 3600 -> delete session -> MUST still be counted!
    await dev.append('ses_user_deleted', [
      ev('ses_user_deleted', 'usage', 1, { usage: { tokens: { input: 3000, cacheRead: 1500, output: 600 } } }),
    ])
    await env.db.query(`UPDATE session_events SET received_at = $1 WHERE session_id = 'ses_user_deleted'`, [todayNoonCstMs])
    const delRes = await env.hub.store.deleteSession('ses_user_deleted')
    assert.equal(delRes.deleted, true)

    // Query in Asia/Shanghai
    const resCst = await env.http('GET', '/api/v1/analytics/tokens', { query: { days: 7, tz: 'Asia/Shanghai' } })
    assert.equal(resCst.status, 200)
    const rep = resCst.body
    const byKey = new Map<string, any>(rep.byAgent.map((a: any) => [a.key, a]))

    // 1) Chief switched to Claude: 6500 (NOT 10500, NOT lumped into work_agent, prelude & multi-block deduped!)
    assert.equal(byKey.get('system:chief')?.category, 'system')
    assert.equal(byKey.get('system:chief')?.role, 'chief')
    assert.equal(byKey.get('system:chief')?.executorEngine, 'claude')
    assert.equal(byKey.get('system:chief')?.tokens.total, 6500)
    assert.equal(byKey.get('system:chief')?.tokens.calls, 1)

    // 2) OPSD Keeper: DSH pre-switch (3200) + Claude post-switch (5300) + legacy DSH alias (1100) = 9600 under ONE row!
    assert.equal(byKey.get('system:bot:bot_opsd')?.category, 'system')
    assert.equal(byKey.get('system:bot:bot_opsd')?.role, 'project_bot')
    assert.equal(byKey.get('system:bot:bot_opsd')?.agentName, 'OPSD 管家')
    assert.equal(byKey.get('system:bot:bot_opsd')?.tokens.total, 9600)
    assert.equal(byKey.get('system:bot:bot_opsd')?.tokens.calls, 3)

    // 3) Plugin Bot: 2400 under `plugin_bot`
    assert.equal(byKey.get('system:bot:bot_lit')?.category, 'system')
    assert.equal(byKey.get('system:bot:bot_lit')?.role, 'plugin_bot')
    assert.equal(byKey.get('system:bot:bot_lit')?.tokens.total, 2400)
    assert.equal(byKey.get('system:bot:bot_lit')?.tokens.reasoning, 100)

    // 4) External Bot: 1800 under `external_bot`
    assert.equal(byKey.get('system:bot:bot_ext')?.category, 'system')
    assert.equal(byKey.get('system:bot:bot_ext')?.role, 'external_bot')
    assert.equal(byKey.get('system:bot:bot_ext')?.tokens.total, 1800)

    // 5) Archived/soft-deleted Bot: historical 1100 STILL classified as system `custom_bot` with latest name!
    assert.equal(byKey.get('system:bot:bot_gone')?.category, 'system')
    assert.equal(byKey.get('system:bot:bot_gone')?.role, 'custom_bot')
    assert.equal(byKey.get('system:bot:bot_gone')?.agentName, '已删旧助手')
    assert.equal(byKey.get('system:bot:bot_gone')?.tokens.total, 1100)

    // 6) Work agents: User Claude (4500 original + 1000 new fork turn = 5500; forked copy NOT double-counted!)
    //    AND deleted Codex session (3600 preserved via `deleted_session_token_usage`!)
    const workClaude = byKey.get(`work:${devId}:claude`)
    const workCodex = byKey.get(`work:${devId}:codex`)
    assert.equal(workClaude?.category, 'work_agent')
    assert.equal(workClaude?.tokens.total, 5500, 'forked parent tokens must NOT be double-counted and switched Bots must NOT leak into work Claude')
    assert.equal(workCodex?.category, 'work_agent')
    assert.equal(workCodex?.tokens.total, 3600, 'deleted session historical tokens must be preserved')

    // 7) `registeredBots` coverage includes ALL non-deleted bots (including Shift ACP unreported & idle bot, excluding soft-deleted bot)
    const covByBot = new Map<string, any>(rep.registeredBots.map((b: any) => [b.botId, b]))
    assert.equal(covByBot.get('bot_opsd')?.usageStatus, 'reported')
    assert.equal(covByBot.get('bot_opsd')?.tokensInPeriod, 9600)
    assert.equal(covByBot.get('bot_shift')?.usageStatus, 'executor_unreported')
    assert.equal(covByBot.get('bot_shift')?.turnsInPeriod, 2)
    assert.equal(covByBot.get('bot_shift')?.contextOnlyEventsInPeriod, 1)
    assert.equal(covByBot.get('bot_idle')?.usageStatus, 'no_activity')
    assert.equal(covByBot.has('bot_gone'), false, 'soft-deleted bots must not clutter active registeredBots coverage')

    // 8) Timezone bucketing: 2026-12-03T17:00:00Z (4500 user Claude tokens) lands on 2026-12-04 in Asia/Shanghai, 2026-12-03 in UTC!
    const cstToday = rep.daily.find((d: any) => d.date === '2026-12-04')
    assert.equal(cstToday.workAgents.total, 9100) // 4500 + 1000 + 3600

    const resUtc = await env.http('GET', '/api/v1/analytics/tokens', { query: { days: 7, tz: 'UTC' } })
    assert.equal(resUtc.status, 200)
    const utcYest = resUtc.body.daily.find((d: any) => d.date === '2026-12-03')
    const utcToday = resUtc.body.daily.find((d: any) => d.date === '2026-12-04')
    assert.equal(utcYest.workAgents.total, 4500)
    assert.equal(utcToday.workAgents.total, 4600) // 1000 + 3600

    dev.ws.close()
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
