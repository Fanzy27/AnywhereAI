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
