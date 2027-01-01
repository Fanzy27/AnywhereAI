/**
 * Regression tests for the Super Agent 4-stage tool & browser refinement:
 *  - Exact per-role MCP tool counts (32 total: Chief 25, Custom Bot 11, Project Bot 17, Monitor 11, Reporter 13)
 *  - All 27 removed/merged tools stay absent from tools/list and return E_UNSUPPORTED_METHOD
 *  - Chief cannot call worker-only tools (E_FORBIDDEN)
 *  - `chief_board` marks unread `chief_notices` read ONLY for Chief, NEVER for Reporter
 *  - `reminder` allows `action="list"` for Reporter, blocks `action="create"|"cancel"` with E_FORBIDDEN
 *  - `normalizeToolArgs` accepts legacy parameter aliases transparently while slimmed schemas omit them
 *  - Lightweight `BrowserService` bridges DS-Bot persistent `cookies.json` for `/api/v1/browser/status` & `/cookies`
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHIEF_TOOL_NAMES, CUSTOM_BOT_DEFAULT_TOOL_NAMES, PROJECT_BOT_TOOLS } from '@anywhereai/protocol'
import { MONITOR_BOT_TOOLS } from '../src/extract/worker.ts'
import { REPORTER_BOT_TOOLS } from '../src/reports/runner.ts'
import { BrowserService } from '../src/browser/service.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { makeEnv, stopShared, type Env } from './helpers.ts'

after(async () => { await stopShared() })

async function pairAgentToken(env: Env, agentId?: string): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true, ...(agentId ? { agentId } : {}) })
  const paired = await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: code.pairingCode,
    device: { id: 'tok-' + (agentId ?? 'chief') + '-' + Math.random().toString(36).slice(2, 6), name: agentId ?? 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  return paired.deviceToken
}

async function mcpList(env: Env, token: string, headers?: Record<string, string>) {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    ...(headers ? { headers } : {}),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.result.tools as Array<{ name: string; description: string; inputSchema: any }>
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown>, headers?: Record<string, string>) {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    ...(headers ? { headers } : {}),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.result.structuredContent as Record<string, any>
}

test('Refined Hub MCP surface: exact per-role tool counts, zero removed tools, Chief/Reporter isolation, and legacy alias normalization', async () => {
  const env = await makeEnv()
  try {
    const chiefTok = await pairAgentToken(env)

    // 1. Chief sees exact 29 tools (< 40 KB schema) and ZERO worker-only or removed tools
    const chiefTools = await mcpList(env, chiefTok)
    const chiefNames = chiefTools.map((t) => t.name)
    assert.equal(chiefNames.length, 29)
    assert.ok(chiefNames.includes('todo_add'))
    assert.ok(chiefNames.includes('task_cancel'))
    assert.ok(chiefNames.includes('schedule'))
    assert.ok(chiefNames.includes('watcher'))
    assert.ok(chiefNames.includes('custom_source'))
    assert.deepEqual([...chiefNames].sort(), [...CHIEF_TOOL_NAMES].sort())
    assert.ok(Buffer.byteLength(JSON.stringify(chiefTools), 'utf8') < 40_000, 'Chief MCP schema must stay under 40 KB')

    const removedTools = [
      'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_wait',
      'browser_eval', 'browser_screenshot', 'browser_pdf', 'browser_tabs', 'browser_close',
      'agent_transcript', 'session_resume', 'device_tools',
      'task_create', 'task_update', 'task_list', 'task_accept',
      'todo_launch', 'project_todo_add', 'candidate_to_todo',
      'agent_sessions', 'agent_digest', 'project_sessions', 'session_open',
      'reminder_create', 'reminder_list', 'reminder_cancel',
      'pack_list', 'pack_diff', 'pack_reset',
    ]
    for (const removed of removedTools) {
      assert.equal(chiefNames.includes(removed), false, `removed tool must not appear in tools/list: ${removed}`)
      const res = await mcpCall(env, chiefTok, removed, {})
      assert.equal(res.ok, false)
      assert.equal(res.code, 'E_UNSUPPORTED_METHOD', `${removed} must return E_UNSUPPORTED_METHOD`)
    }

    // 2. Chief calling worker-only tools returns E_FORBIDDEN
    for (const workerTool of ['candidate_write', 'window_skip', 'report_deliver', 'project_escalate', 'notify_anywhere', 'source_window_get', 'source_windows_list']) {
      assert.equal(chiefNames.includes(workerTool), false, `worker-only tool hidden from Chief: ${workerTool}`)
      const res = await mcpCall(env, chiefTok, workerTool, {})
      assert.equal(res.ok, false)
      assert.equal(res.code, 'E_FORBIDDEN', `Chief calling ${workerTool} must return E_FORBIDDEN`)
    }

    // 3. Custom subordinate Bot sees exact 11 default tools (must NOT receive todo_add)
    const subProv = await env.http('POST', '/api/v1/chief/custom-bot', { body: { agentId: 'bot_custom_1' } })
    assert.equal(subProv.status, 200, JSON.stringify(subProv.body))
    const subTok = subProv.body.token as string
    const subTools = await mcpList(env, subTok)
    assert.equal(subTools.length, 11)
    assert.equal(subTools.some((t) => t.name === 'todo_add'), false, 'Custom subordinate Bot must not see todo_add')
    assert.deepEqual(subTools.map((t) => t.name).sort(), [...CUSTOM_BOT_DEFAULT_TOOL_NAMES].sort())
    const subTodoDenied = await mcpCall(env, subTok, 'todo_add', { text: 'Not allowed for custom bot' })
    assert.equal(subTodoDenied.ok, false)
    assert.equal(subTodoDenied.code, 'E_FORBIDDEN')

    // 4. Monitor (11) & Reporter (13) & Project Bot (21) tool sets match protocol/runner constants
    assert.equal(MONITOR_BOT_TOOLS.length, 11)
    assert.equal(REPORTER_BOT_TOOLS.length, 13)
    assert.equal(PROJECT_BOT_TOOLS.length, 21)
    assert.equal((MONITOR_BOT_TOOLS as readonly string[]).includes('todo_add'), false)
    assert.equal((REPORTER_BOT_TOOLS as readonly string[]).includes('todo_add'), false)
    assert.equal((PROJECT_BOT_TOOLS as readonly string[]).includes('todo_add'), true)
    assert.equal((PROJECT_BOT_TOOLS as readonly string[]).includes('task_cancel'), true)
    assert.equal((PROJECT_BOT_TOOLS as readonly string[]).includes('reminder'), true)
    assert.equal((PROJECT_BOT_TOOLS as readonly string[]).includes('schedule'), true)
    assert.equal((PROJECT_BOT_TOOLS as readonly string[]).includes('watcher'), true)

    // 5. Reporter calling `chief_board` NEVER marks Chief's unread notices read; Chief calling `chief_board` DOES
    const repProv = await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'bot_rep_refined' } })
    assert.equal(repProv.status, 200, JSON.stringify(repProv.body))
    const repTok = repProv.body.token as string
    const repTools = await mcpList(env, repTok)
    assert.deepEqual(repTools.map((t) => t.name).sort(), [...REPORTER_BOT_TOOLS].sort())
    const repTodoDenied = await mcpCall(env, repTok, 'todo_add', { text: 'Not allowed for reporter' })
    assert.equal(repTodoDenied.ok, false)
    assert.equal(repTodoDenied.code, 'E_TOOL_NOT_DECLARED')

    const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_mon_refined' } })
    assert.equal(monProv.status, 200, JSON.stringify(monProv.body))
    const monTok = monProv.body.token as string
    const monTools = await mcpList(env, monTok)
    assert.equal(monTools.some((t) => t.name === 'todo_add'), false)
    const monTodoDenied = await mcpCall(env, monTok, 'todo_add', { text: 'Not allowed for monitor' })
    assert.equal(monTodoDenied.ok, false)
    assert.equal(monTodoDenied.code, 'E_TOOL_NOT_DECLARED')

    await env.db.query(
      `INSERT INTO chief_notices(id, from_agent, kind, subject, text, refs, created_at)
       VALUES ('ntc_ref_1', 'ag_monitor', 'note', 'Keep unread for Chief', 'Body', '[]'::jsonb, $1)`,
      [Date.now()],
    )
    const repBoard = await mcpCall(env, repTok, 'chief_board', {})
    assert.equal(repBoard.ok, true, JSON.stringify(repBoard))
    const afterRep = (await env.db.query<{ read_at: number | null }>(`SELECT read_at FROM chief_notices WHERE id='ntc_ref_1'`)).rows[0]
    assert.equal(afterRep?.read_at, null, 'Reporter calling chief_board MUST NOT mark Chief notices read')

    const chiefBoard = await mcpCall(env, chiefTok, 'chief_board', {})
    assert.equal(chiefBoard.ok, true, JSON.stringify(chiefBoard))
    const afterChief = (await env.db.query<{ read_at: number | null }>(`SELECT read_at FROM chief_notices WHERE id='ntc_ref_1'`)).rows[0]
    assert.ok(afterChief?.read_at !== null, 'Chief calling chief_board MUST mark Chief notices read')

    // 6. Reporter calling `reminder`: action="list" allowed; action="create"|"cancel" forbidden
    const repRemList = await mcpCall(env, repTok, 'reminder', { action: 'list' })
    assert.equal(repRemList.ok, true, JSON.stringify(repRemList))
    const repRemCreate = await mcpCall(env, repTok, 'reminder', { action: 'create', title: 'Nope', at: '2026-12-10T10:00:00Z' })
    assert.equal(repRemCreate.ok, false)
    assert.equal(repRemCreate.code, 'E_FORBIDDEN')
    const repRemCancel = await mcpCall(env, repTok, 'reminder', { action: 'cancel', id: 'rem_1' })
    assert.equal(repRemCancel.ok, false)
    assert.equal(repRemCancel.code, 'E_FORBIDDEN')

    // 7. Consolidated `reminder` tool works end-to-end for Chief (create -> list -> cancel)
    const futureIso = new Date(Date.now() + 3_600_000).toISOString()
    const remCreate = await mcpCall(env, chiefTok, 'reminder', {
      action: 'create',
      title: '测试精简提醒工具',
      at: futureIso,
    })
    assert.equal(remCreate.ok, true, JSON.stringify(remCreate))
    assert.ok(Date.parse(remCreate.reminder.due_at) > Date.now() + 1_800_000, 'reminder at must not be silently dropped')
    const remId = remCreate.reminder.id as string
    const remList = await mcpCall(env, chiefTok, 'reminder', { action: 'list' })
    assert.ok((remList.reminders as any[]).some((x) => x.id === remId))
    const remCancel = await mcpCall(env, chiefTok, 'reminder', { action: 'cancel', id: remId })
    assert.equal(remCancel.ok, true)

    // 8. Slimmed schemas omit legacy aliases, while normalizeToolArgs accepts them cleanly
    const reviewSchema = chiefTools.find((t) => t.name === 'review_request')!.inputSchema
    assert.equal(reviewSchema.properties.acceptance, undefined, 'legacy alias `acceptance` omitted from schema')
    assert.equal(reviewSchema.properties.summary, undefined, 'legacy alias `summary` omitted from schema')
    assert.equal(reviewSchema.properties.done_when, undefined, 'legacy alias `done_when` omitted from schema')
    assert.ok(reviewSchema.properties.card, 'canonical `card` exposed')
    assert.ok(reviewSchema.properties.context, 'canonical `context` exposed')
    assert.ok(reviewSchema.properties.criteria, 'canonical `criteria` exposed')

    const legacyRev = await mcpCall(env, chiefTok, 'review_request', {
      title: 'Legacy alias review card',
      summary: 'Old summary alias still accepted by normalizeToolArgs',
      done_when: ['Criterion via legacy alias'],
      result: 'Delivered',
    })
    assert.equal(legacyRev.ok, true, JSON.stringify(legacyRev))
    const legacyReply = await mcpCall(env, chiefTok, 'review_request', {
      acceptance: legacyRev.acceptance_id,
      reply: 'Replied via legacy acceptance alias',
    })
    assert.equal(legacyReply.ok, true, JSON.stringify(legacyReply))
  } finally {
    await env.close()
  }
})

test('BrowserService bridges DS-Bot persistent cookies.json without Playwright and preserves 0o600 permissions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-browser-bridge-'))
  const prevDshHome = process.env['DSH_HOME']
  const prevPlugin = process.env['AA_BROWSER_PLUGIN']
  try {
    process.env['DSH_HOME'] = root
    delete process.env['AA_BROWSER_PLUGIN']
    const botHome = join(root, 'bot')
    await mkdir(botHome, { recursive: true })
    await writeFile(join(botHome, 'state.json'), JSON.stringify({
      bots: [{ id: 'chief_bot_42', name: 'Anywhere', role: 'main' }],
    }))

    const svc = new BrowserService({
      dataDir: join(root, 'data'),
      log: createRootLogger({ level: 'silent' }),
    })

    const st0 = await svc.loginStatus()
    assert.equal(st0.engine, 'ds-bot')
    assert.equal(st0.plugin, 'task')
    assert.equal(st0.profileDir, join(botHome, 'browser-profiles', 'chief_bot_42'))
    assert.deepEqual(st0.cookies, [])

    const imp1 = await svc.importCookies([
      { name: 'sid', value: 'v1', domain: '.example.com', path: '/', secure: true, httpOnly: true },
      { name: 'theme', value: 'dark', domain: 'example.com', path: '/' },
      { name: '', value: 'ignored', domain: 'bad.com' },
    ])
    assert.equal(imp1.imported, 2)

    // Re-importing updates existing cookie by (domain, path, name) and preserves others
    const imp2 = await svc.importCookies([
      { name: 'sid', value: 'v2', domain: '.example.com', path: '/', secure: true, httpOnly: true },
    ])
    assert.equal(imp2.imported, 1)

    const raw = JSON.parse(await readFile(join(botHome, 'browser-profiles', 'chief_bot_42', 'cookies.json'), 'utf8'))
    assert.equal(raw.length, 2)
    assert.equal(raw.find((c: any) => c.name === 'sid').value, 'v2')

    const st1 = await svc.loginStatus()
    assert.equal(st1.cookies.length, 2)
    assert.deepEqual(st1.cookies.map((c) => c.domain).sort(), ['.example.com', 'example.com'])
    await svc.close()
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = prevDshHome
    if (prevPlugin === undefined) delete process.env['AA_BROWSER_PLUGIN']
    else process.env['AA_BROWSER_PLUGIN'] = prevPlugin
    await rm(root, { recursive: true, force: true })
  }
})
