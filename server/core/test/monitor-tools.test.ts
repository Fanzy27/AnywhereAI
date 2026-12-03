/**
 * Monitor "full information" read tools (worker-session contract §C). Own work.
 * Covers: source_query multi-source search + event-id cursor paging, source_window_get back-reading processed
 * windows (done/skipped/failed), and the new source_windows_list filters/pagination/sessionId. Read-only: a
 * monitor token only ever sees its granted policy tools.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, stopShared, ADMIN, type Env } from './helpers.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows, claimWindow, completeWindow } from '../src/extract/windows.ts'
import { MONITOR_BOT_TOOLS } from '../src/extract/worker.ts'
import { buildMonitorSessionContext } from '../src/chief/board.ts'

let env: Env
let svc: SourcesService
let temp = ''
const T0 = Date.parse('2026-11-20T10:00:00+08:00')

/** The monitor's read surface after the contract change: `source_windows_list` is grantable next to the old tools. */
const BOT_TOOLS = ['source_window_get', 'source_query', 'source_windows_list', 'candidate_write', 'window_skip', 'notify_anywhere']

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'aa-monitor-tools-'))
  env = await makeEnv({ AA_DATA_DIR: join(temp, 'data') })
  svc = new SourcesService(env.db)
})
after(async () => {
  if (env) await env.close()
  await stopShared()
  if (temp !== '') await rm(temp, { recursive: true, force: true })
})

const iso = (ms: number): string => new Date(ms).toISOString()

interface TestSource { id: string; targets: string[] }

/** One source with `subjectCount` monitored subjects — each subject becomes its own window on the next build. */
const makeSource = async (name: string, subjectCount = 1): Promise<TestSource> => {
  const slug = name.replace(/[^A-Za-z0-9]/g, '')
  const targets = Array.from({ length: subjectCount }, (_, i) => `wechat:group:${slug}-${String(i + 1)}`)
  const created = await svc.create({
    kind: 'wechat', name, cloudAnalysis: true,
    monitoring: { mode: 'selected', targets: targets.map((id, i) => ({ id, kind: 'group' as const, label: `${name} 群 ${String(i + 1)}`, enabled: true, note: i === 0 ? '关注交付时间' : '' })) },
  })
  return { id: created.source.id, targets }
}

const ingest = async (src: TestSource, rows: { externalId: string; at: number; text: string; subject?: number }[]): Promise<void> => {
  const r = await svc.ingest(src.id, {
    events: rows.map((e) => {
      const subject = src.targets[e.subject ?? 0] as string
      return { externalId: e.externalId, occurredAt: iso(e.at), kind: 'message', actor: '张三', conversation: '项目群', text: e.text, subject: { id: subject, kind: 'group', label: '项目群' } }
    }),
  })
  assert.equal(r.filtered, 0, 'test events must pass the monitoring filter')
  assert.equal(r.accepted, rows.length)
}

const agentToken = async (agentId: string): Promise<string> => {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true, agentId })
  const r = await env.auth.pair({
    protocolVersions: ['1.0'], pairingCode: code.pairingCode,
    device: { id: 'local-bot', name: 'bot', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  return r.deviceToken
}

const mcp = async (token: string, body: unknown): Promise<{ status: number; body: any }> => env.http('POST', '/api/v1/mcp', { token, body: { jsonrpc: '2.0', id: 1, ...(body as object) } })

const callTool = async (token: string, name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
  const r = await mcp(token, { method: 'tools/call', params: { name, arguments: args } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.result.structuredContent as Record<string, any>
}

/** Push windows left by earlier tests out of the claim queue, so claimWindow() only returns this test's windows. */
const isolateWindows = async (sourceId: string): Promise<void> => {
  await env.db.query(`UPDATE source_windows SET state='done' WHERE source_id <> $1 AND state IN ('closed','processing')`, [sourceId])
}

const hasWindowSessionColumn = async (): Promise<boolean> =>
  ((await env.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='source_windows' AND column_name='session_id'`)).rows[0]?.n ?? 0) > 0

let monitorToken = ''

test('monitor policy surface: source_windows_list is grantable as a read tool; ungranted tools stay hidden', async () => {
  monitorToken = await agentToken('bot_monitor_tools')
  for (const tool of BOT_TOOLS) {
    await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('bot_monitor_tools',$1,true,$2)`, [tool, Date.now()])
  }
  const list = await mcp(monitorToken, { method: 'tools/list' })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const tools = list.body.result.tools as { name: string; description: string }[]
  assert.deepEqual(tools.map((t) => t.name).sort(), [...BOT_TOOLS].sort())
  const windowsTool = tools.find((t) => t.name === 'source_windows_list')
  assert.ok(windowsTool !== undefined, 'source_windows_list must be visible to the monitor')
  assert.match(windowsTool!.description, /\[permission: read\]/)
  // fail closed: a tool that is not granted is neither listed nor callable
  const query = tools.find((t) => t.name === 'source_query')
  assert.match(query?.description ?? '', /\[permission: read\]/)
  const denied = await callTool(monitorToken, 'device_call', { tool: 'fs.read', args: {} })
  assert.equal(denied['ok'], false)
  assert.equal(denied['code'], 'E_TOOL_NOT_DECLARED')
})

test('source_query: cross-source search, filters, and event-id cursor paging', async () => {
  const a = await makeSource('多源A')
  const b = await makeSource('多源B')
  await ingest(a, [
    { externalId: 'a1', at: T0, text: 'alpha 第一条' },
    { externalId: 'a2', at: T0 + 60_000, text: 'alpha 第二条' },
    { externalId: 'a3', at: T0 + 120_000, text: 'alpha 第三条' },
  ])
  await ingest(b, [
    { externalId: 'b1', at: T0 + 180_000, text: 'beta 来自另一个来源' },
    { externalId: 'b2', at: T0 + 240_000, text: 'beta 第二条' },
  ])

  // single source keeps the old shape: newest first, no per-event `source` field, no nextCursor on a full page
  const one = await callTool(monitorToken, 'source_query', { source: a.id, limit: 10 })
  assert.equal(one['ok'], true, JSON.stringify(one))
  assert.deepEqual((one['events'] as { id: string }[]).map((e) => e.id), ['a3', 'a2', 'a1'])
  assert.equal((one['events'] as { source?: string }[])[0]?.source, undefined)
  assert.equal(one['nextCursor'], undefined)

  // cross-source: both sources in one result, every event says which source it came from
  const both = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], limit: 10 })
  assert.equal(both['ok'], true, JSON.stringify(both))
  const bothEvents = both['events'] as { id: string; source?: string; text: string }[]
  assert.deepEqual(bothEvents.map((e) => e.id), ['b2', 'b1', 'a3', 'a2', 'a1'])
  assert.deepEqual([...new Set(bothEvents.map((e) => e.source))].sort(), [a.id, b.id].sort())

  // existing filters keep working across sources
  const q = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], q: 'beta' })
  assert.deepEqual((q['events'] as { id: string }[]).map((e) => e.id), ['b2', 'b1'])
  const since = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], since: iso(T0 + 150_000) })
  assert.deepEqual((since['events'] as { id: string }[]).map((e) => e.id), ['b2', 'b1'])
  const bySubject = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], subject: b.targets[0] })
  assert.deepEqual((bySubject['events'] as { id: string }[]).map((e) => e.id), ['b2', 'b1'])

  // cursor paging: page 1 newest, then strictly older pages using nextCursor; pages are disjoint and complete
  const p1 = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], limit: 2 })
  assert.deepEqual((p1['events'] as { id: string }[]).map((e) => e.id), ['b2', 'b1'])
  assert.equal(typeof p1['nextCursor'], 'number')
  const p2 = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], limit: 2, cursor: p1['nextCursor'] })
  assert.deepEqual((p2['events'] as { id: string }[]).map((e) => e.id), ['a3', 'a2'])
  assert.equal(typeof p2['nextCursor'], 'number')
  const p3 = await callTool(monitorToken, 'source_query', { sources: [a.id, b.id], limit: 2, cursor: p2['nextCursor'] })
  assert.deepEqual((p3['events'] as { id: string }[]).map((e) => e.id), ['a1'])
  assert.equal(p3['nextCursor'], undefined)
  const seen = [...(p1['events'] as { id: string }[]), ...(p2['events'] as { id: string }[]), ...(p3['events'] as { id: string }[])].map((e) => e.id)
  assert.equal(new Set(seen).size, seen.length, 'pages must not overlap')
  assert.deepEqual(seen, ['b2', 'b1', 'a3', 'a2', 'a1'])

  // result-cap safety: a page of long event bodies is trimmed to stay under the tool-result cap, but the cursor
  // still walks every event exactly once (paging must not silently skip text that capResult trimmed away)
  const big = await makeSource('长文本源')
  await ingest(big, Array.from({ length: 12 }, (_, i) => ({ externalId: `big${String(i)}`, at: T0 + i * 1_000, text: `#${String(i)} ` + 'x'.repeat(1_200) })))
  const walked: string[] = []
  let cursor: number | undefined
  for (let i = 0; i < 30; i++) {
    const page = await callTool(monitorToken, 'source_query', { source: big.id, limit: 20, ...(cursor !== undefined ? { cursor } : {}) })
    assert.equal(page['ok'], true, JSON.stringify(page))
    walked.push(...(page['events'] as { id: string }[]).map((e) => e.id))
    cursor = page['nextCursor'] as number | undefined
    if (cursor === undefined) break
  }
  assert.deepEqual([...walked].sort(), Array.from({ length: 12 }, (_, i) => `big${String(i)}`).sort(), `cursor paging must return every event once, got ${String(walked.length)}`)

  // bounded + validated: exactly one of source/sources, ≤20 sources, limit ≤200
  const bothArgs = await callTool(monitorToken, 'source_query', { source: a.id, sources: [b.id] })
  assert.equal(bothArgs['ok'], false)
  assert.equal(bothArgs['code'], 'E_VALIDATION')
  const neither = await callTool(monitorToken, 'source_query', {})
  assert.equal(neither['code'], 'E_VALIDATION')
  const tooManySources = await callTool(monitorToken, 'source_query', { sources: Array.from({ length: 21 }, (_, i) => `src_${String(i)}`) })
  assert.equal(tooManySources['code'], 'E_VALIDATION')
  const tooManyRows = await callTool(monitorToken, 'source_query', { source: a.id, limit: 201 })
  assert.equal(tooManyRows['code'], 'E_VALIDATION')
})

test('source_window_get: processed windows (done / skipped / failed) stay readable, read-only', async () => {
  const c = await makeSource('窗口回看', 3)
  for (let i = 0; i < 3; i++) {
    await ingest(c, [{ externalId: `cw${String(i + 1)}`, at: T0 + i * 60_000, text: `回看窗口 ${String(i + 1)} 的原文`, subject: i }])
  }
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3_600_000)
  await isolateWindows(c.id)
  const claimed: string[] = []
  for (let i = 0; i < 3; i++) {
    const w = await claimWindow(env.db, T0 + 3_600_000)
    assert.ok(w !== undefined, 'expected a window to claim')
    claimed.push(w!.id)
  }

  // processing windows remain readable (existing behaviour)
  const processing = await callTool(monitorToken, 'source_window_get', { window: claimed[0] })
  assert.equal(processing['ok'], true, JSON.stringify(processing))
  assert.equal((processing['window'] as { state: string }).state, 'processing')
  assert.equal((processing['events'] as unknown[]).length, 1)

  await completeWindow(env.db, claimed[0] as string, 'done')
  await completeWindow(env.db, claimed[1] as string, 'skipped')
  await completeWindow(env.db, claimed[2] as string, 'failed', { error: '模型调用超时' })

  const done = await callTool(monitorToken, 'source_window_get', { window: claimed[0] })
  assert.equal(done['ok'], true, JSON.stringify(done))
  assert.equal((done['window'] as { state: string }).state, 'done')
  assert.equal((done['events'] as { text: string }[]).length, 1)
  assert.match((done['events'] as { text: string }[])[0]!.text, /回看窗口/)

  const skipped = await callTool(monitorToken, 'source_window_get', { window: claimed[1] })
  assert.equal(skipped['ok'], true, JSON.stringify(skipped))
  assert.equal((skipped['window'] as { state: string }).state, 'skipped')

  const failed = await callTool(monitorToken, 'source_window_get', { window: claimed[2] })
  assert.equal(failed['ok'], true, JSON.stringify(failed))
  assert.equal((failed['window'] as { state: string }).state, 'failed')
  assert.match(String((failed['window'] as { last_error: string | null }).last_error), /超时/)

  // strictly read-only: state / processed_at unchanged by the back-read
  const row = (await env.db.query<{ state: string; processed_at: number | null }>(`SELECT state, processed_at FROM source_windows WHERE id=$1`, [claimed[0]])).rows[0]
  assert.equal(row?.state, 'done')
  assert.equal(typeof row?.processed_at, 'number')

  const missing = await callTool(monitorToken, 'source_window_get', { window: 'win_missing' })
  assert.equal(missing['code'], 'E_NOT_FOUND')
})

test('source_windows_list: lists processed + pending windows, filters by state/since and pages by cursor', async () => {
  const d = await makeSource('窗口列表', 3)
  for (let i = 0; i < 3; i++) {
    await ingest(d, [{ externalId: `dw${String(i + 1)}`, at: T0 + i * 60_000, text: `列表窗口 ${String(i + 1)}`, subject: i }])
  }
  await buildWindows(env.db, { idleMinutes: 10 }, T0 + 3_600_000)
  const ids = (await env.db.query<{ id: string }>(`SELECT id FROM source_windows WHERE source_id=$1 ORDER BY id`, [d.id])).rows.map((r) => r.id)
  assert.equal(ids.length, 3)
  await completeWindow(env.db, ids[0] as string, 'done')
  await completeWindow(env.db, ids[1] as string, 'skipped')
  await completeWindow(env.db, ids[2] as string, 'failed', { error: '处理失败示例' })

  const all = await callTool(monitorToken, 'source_windows_list', { source: d.id })
  assert.equal(all['ok'], true, JSON.stringify(all))
  const windows = all['windows'] as Record<string, unknown>[]
  assert.equal(windows.length, 3)
  for (const w of windows) {
    assert.equal(typeof w['id'], 'string')
    assert.equal(w['source'], d.id)
    assert.equal(typeof w['events'], 'number')
    assert.equal(typeof w['state'], 'string')
    assert.equal(typeof w['closedReason'], 'string')
    assert.equal(typeof w['closedAt'], 'string')
    assert.ok(w['first'] === null || typeof w['first'] === 'string')
    assert.ok(w['last'] === null || typeof w['last'] === 'string')
    assert.ok(w['sessionId'] === undefined || typeof w['sessionId'] === 'string')
  }
  assert.deepEqual(windows.map((w) => w['state']).sort(), ['done', 'failed', 'skipped'])

  // state / since filters
  const doneOnly = await callTool(monitorToken, 'source_windows_list', { source: d.id, state: 'done' })
  assert.deepEqual((doneOnly['windows'] as { id: string }[]).map((w) => w.id), [ids[0]])
  const sinceFuture = await callTool(monitorToken, 'source_windows_list', { source: d.id, since: iso(T0 + 9_999_999_999) })
  assert.equal((sinceFuture['windows'] as unknown[]).length, 0)
  const sincePast = await callTool(monitorToken, 'source_windows_list', { source: d.id, since: iso(T0) })
  assert.equal((sincePast['windows'] as unknown[]).length, 3)

  // cursor = offset from the previous page; pages are disjoint and cover every window once
  const page1 = await callTool(monitorToken, 'source_windows_list', { source: d.id, limit: 2 })
  assert.equal((page1['windows'] as unknown[]).length, 2)
  assert.equal(typeof page1['nextCursor'], 'number')
  const page2 = await callTool(monitorToken, 'source_windows_list', { source: d.id, limit: 2, cursor: page1['nextCursor'] })
  assert.equal((page2['windows'] as unknown[]).length, 1)
  assert.equal(page2['nextCursor'], undefined)
  const pageIds = [...(page1['windows'] as { id: string }[]), ...(page2['windows'] as { id: string }[])].map((w) => w.id)
  assert.equal(new Set(pageIds).size, 3, 'pages must not overlap')
  assert.deepEqual([...pageIds].sort(), [...ids].sort())

  // bounded + validated filters are structured errors, never crashes
  const badState = await callTool(monitorToken, 'source_windows_list', { source: d.id, state: 'bogus' })
  assert.equal(badState['ok'], false)
  assert.equal(badState['code'], 'E_VALIDATION')
  const badLimit = await callTool(monitorToken, 'source_windows_list', { source: d.id, limit: 51 })
  assert.equal(badLimit['code'], 'E_VALIDATION')

  // sessionId surfaces once the worker-session column exists (migration by teammate B); on an older DB it is absent
  if (await hasWindowSessionColumn()) {
    await env.db.query(`UPDATE source_windows SET session_id=$2 WHERE id=$1`, [ids[0], 'ses_window_done'])
    const withSession = await callTool(monitorToken, 'source_windows_list', { source: d.id, state: 'done' })
    assert.equal((withSession['windows'] as { sessionId?: string }[])[0]?.sessionId, 'ses_window_done')
    await env.db.query(`UPDATE source_windows SET session_id=NULL WHERE id=$1`, [ids[0]])
  } else {
    assert.ok(windows.every((w) => w['sessionId'] === undefined))
  }
})

test('chief session pickers ignore worker sessions, and Chief is strictly blocked from messaging/asking/listing built-in 信息源Bot & 简报Bot', async () => {
  const paired = await env.pairDevice('monitor-worker-scope')
  const customBot = 'bot_research_scoped'
  const monitorAgent = 'ag_monitor_scoped'
  const reporterAgent = 'ag_reporter_scoped'
  await env.hub.saveNodeHello(paired.deviceId, nodeHello('monitor-worker-scope', 1, [
    {
      id: customBot, name: '科研Bot', kind: 'server-bot', state: 'idle', engine: { runtime: 'dsh' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      id: monitorAgent, name: '信息源Bot', kind: 'server-bot', state: 'idle', engine: { runtime: 'dsh' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      id: reporterAgent, name: '简报Bot', kind: 'server-bot', state: 'idle', engine: { runtime: 'dsh' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
  ]) as never)
  await env.http('PUT', `/api/v1/devices/${paired.deviceId}/chief-tier`, { body: { tier: 'act' } })
  const now = Date.now()
  // 1) For a regular Bot, worker sessions are excluded from session pickers/counts while its main conversation remains askable.
  await env.db.query(
    `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, privacy, kind, created_at, last_at, worker)
     VALUES ($1,$2,$3,'科研Bot主会话','idle','device','normal','normal',$4,$5,false),
            ($6,$2,$3,'科研Worker会话','idle','chief','normal','normal',$4,$7,true),
            ($8,$9,$3,'信息源Bot主会话','idle','device','normal','normal',$4,$5,false),
            ($10,$9,$3,'监控窗口 abcd1234','idle','chief','normal','normal',$4,$7,true),
            ($11,$12,$3,'简报Bot主会话','idle','device','normal','normal',$4,$5,false)`,
    ['ses_res_main', customBot, paired.deviceId, now - 60_000, now - 30_000, 'ses_res_worker', now, 'ses_mon_main', monitorAgent, 'ses_mon_window', 'ses_rep_main', reporterAgent],
  )
  const asked = await callTool(ADMIN, 'agent_ask', { agent: customBot, mode: 'digest', question: '最近做了什么' })
  assert.equal(asked['ok'], true, JSON.stringify(asked))
  assert.equal(asked['session_id'], 'ses_res_main')
  const listed = await callTool(ADMIN, 'session_list', { agent: customBot })
  assert.equal(listed['ok'], true, JSON.stringify(listed))
  assert.deepEqual((listed['sessions'] as { id: string }[]).map((s) => s.id), ['ses_res_main'])
  const agents = await callTool(ADMIN, 'agent_list', { device: paired.deviceId, include_models: false, include_offline: true })
  assert.equal(agents['ok'], true, JSON.stringify(agents))
  const listedAgents = agents['agents'] as { id: string; sessions: number; active_sessions: number }[]
  const listedCustom = listedAgents.find((a) => a.id === customBot)
  assert.equal(listedCustom?.sessions, 1)
  assert.equal(listedCustom?.active_sessions, 0)
  // Built-in 信息源Bot & 简报Bot are strictly hidden from agent_list
  assert.equal(listedAgents.some((a) => a.id === monitorAgent || a.id === reporterAgent), false, 'built-in workers must not appear in agent_list')

  // Worker sessions remain blocked with E_VALIDATION / worker_session
  const sentWorker = await callTool(ADMIN, 'agent_send', { session: 'ses_mon_window', message: 'ping', request_id: 'req-worker-guard' })
  assert.equal(sentWorker['ok'], false)
  assert.equal(sentWorker['code'], 'E_VALIDATION')
  assert.equal((sentWorker['details'] as { reason?: string }).reason, 'worker_session')
  const askedWorker = await callTool(ADMIN, 'agent_ask', { session: 'ses_mon_window', question: '窗口原文', mode: 'digest' })
  assert.equal(askedWorker['ok'], false)
  assert.equal(askedWorker['code'], 'E_VALIDATION')
  assert.equal((askedWorker['details'] as { reason?: string }).reason, 'worker_session')

  // 2) Chief is strictly forbidden from conversing with built-in 信息源Bot & 简报Bot via ANY MCP channel
  for (const [targetAgent, mainSession] of [[monitorAgent, 'ses_mon_main'], [reporterAgent, 'ses_rep_main']] as const) {
    const askByAgent = await callTool(ADMIN, 'agent_ask', { agent: targetAgent, mode: 'digest', question: '接了哪些信息源' })
    assert.equal(askByAgent['ok'], false, `agent_ask(agent=${targetAgent}) must be forbidden`)
    assert.equal(askByAgent['code'], 'E_FORBIDDEN')
    assert.equal((askByAgent['details'] as { reason?: string }).reason, 'builtin_worker_forbidden')

    const askBySess = await callTool(ADMIN, 'agent_ask', { session: mainSession, mode: 'digest', question: '最近做了什么' })
    assert.equal(askBySess['ok'], false, `agent_ask(session=${mainSession}) must be forbidden`)
    assert.equal(askBySess['code'], 'E_FORBIDDEN')
    assert.equal((askBySess['details'] as { reason?: string }).reason, 'builtin_worker_forbidden')

    const sendByAgent = await callTool(ADMIN, 'agent_send', { agent: targetAgent, device: paired.deviceId, session: 'new', message: '报一下状态', request_id: `req-send-ag-${targetAgent}` })
    assert.equal(sendByAgent['ok'], false, `agent_send(agent=${targetAgent}) must be forbidden`)
    assert.equal(sendByAgent['code'], 'E_FORBIDDEN')
    assert.equal((sendByAgent['details'] as { reason?: string }).reason, 'builtin_worker_forbidden')

    const sendBySess = await callTool(ADMIN, 'agent_send', { session: mainSession, message: '报一下状态', request_id: `req-send-ses-${targetAgent}` })
    assert.equal(sendBySess['ok'], false, `agent_send(session=${mainSession}) must be forbidden`)
    assert.equal(sendBySess['code'], 'E_FORBIDDEN')
    assert.equal((sendBySess['details'] as { reason?: string }).reason, 'builtin_worker_forbidden')

    const openRes = await callTool(ADMIN, 'agent_send', { open_only: true, agent: targetAgent, device: paired.deviceId, request_id: `req-open-${targetAgent}` })
    assert.equal(openRes['ok'], false, `agent_send(open_only=true, agent=${targetAgent}) must be forbidden`)
    assert.equal(openRes['code'], 'E_FORBIDDEN')
    assert.equal((openRes['details'] as { reason?: string }).reason, 'builtin_worker_forbidden')

    const propRes = await callTool(ADMIN, 'proposal_create', {
      feasible: true,
      title: '给内置后台Bot派活',
      goal: '测试拦截',
      message: '请处理',
      done_when: ['完成'],
      target: { mode: 'new', agent: targetAgent, device: paired.deviceId },
    })
    assert.equal(propRes['ok'], false, `proposal_create(agent=${targetAgent}) must be forbidden`)
    assert.equal(propRes['code'], 'E_FORBIDDEN')
    assert.equal((propRes['details'] as { reason?: string }).reason, 'builtin_worker_forbidden')
  }

  // 3) Chief board omits built-in 信息源Bot & 简报Bot sessions from L0 view while keeping regular bots
  const board = await callTool(ADMIN, 'chief_board', {})
  assert.equal(board['ok'], true, JSON.stringify(board))
  const boardText = String(board['board'] ?? '')
  assert.ok(!boardText.includes('ses_mon_main'), `chief_board must exclude monitor main session: ${boardText}`)
  assert.ok(!boardText.includes('ses_rep_main'), `chief_board must exclude reporter main session: ${boardText}`)
  assert.ok(boardText.includes('ses_res_main'), `chief_board should keep normal custom bot session: ${boardText}`)
})

test('小毛刺 1: Monitor 11 read-only tools, buildMonitorSessionContext folding/privacy, and strict worker/system/private session guards', async () => {
  const paired = await env.pairDevice('monitor-drill-dev')
  await env.hub.saveNodeHello(paired.deviceId, nodeHello('monitor-drill-dev', 1, [
    {
      id: 'claude', name: 'Claude Code', kind: 'cli', state: 'idle', engine: { runtime: 'claude' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
    {
      id: 'chief', name: 'Anywhere', kind: 'super', state: 'idle', engine: { runtime: 'dsh' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    },
  ]) as never)
  await env.http('PUT', `/api/v1/devices/${paired.deviceId}/chief-tier`, { body: { tier: 'read' } })

  // Grant full 11 MONITOR_BOT_TOOLS to a fresh Monitor Bot token
  const monAgentId = 'bot_monitor_v2_11'
  const monTok = await agentToken(monAgentId)
  assert.equal(MONITOR_BOT_TOOLS.length, 11)
  for (const tool of MONITOR_BOT_TOOLS) {
    await env.db.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,true,$3) ON CONFLICT DO NOTHING`, [monAgentId, tool, Date.now()])
  }

  // Hard exclusions stay denied
  for (const forbidden of ['chief_board', 'agent_list', 'agent_ask', 'agent_send', 'project_dispatch']) {
    const res = await callTool(monTok, forbidden, {})
    assert.equal(res['ok'], false, `${forbidden} must be denied for Monitor`)
    assert.equal(res['code'], 'E_TOOL_NOT_DECLARED')
  }

  const now = Date.now()
  // Seed a Managed Project, a normal child session, a private child session, an unowned session, a chief session, and a worker session
  const prjId = 'prj_mon_ctx_1'
  await env.db.query(
    `INSERT INTO projects(id, name, slug, status, device_id, root_path, doc_path, bot_agent_id, bot_session_id, status_summary, created_at, updated_at)
     VALUES ($1,'MonitorCtxProj','mon-ctx','active',$2,'/work/mon-ctx','projects/mon-ctx','bot_prj_mon','ses_mon_pbot','All green on CI',$3,$3)`,
    [prjId, paired.deviceId, now],
  )
  await env.db.query(
    `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, privacy, kind, project_id, created_at, last_at, worker) VALUES
     ('ses_mon_pbot','bot_prj_mon',$1,'Proj Bot','idle','chief','normal','normal',$2,$3,$3,false),
     ('ses_mon_child','claude',$1,'Fix webhook retry','idle','you','normal','normal',$2,$3,$3,false),
     ('ses_mon_priv','claude',$1,'SECRET_PRIV_TITLE','idle','you','private','normal',$2,$3,$3,false),
     ('ses_mon_sens','claude',$1,'SECRET_SENS_TITLE','idle','you','sensitive','normal',$2,$3,$3,false),
     ('ses_mon_loose','claude',$1,'Standalone note','idle','you','normal','normal',NULL,$3,$3,false),
     ('ses_mon_chief','chief',$1,'Chief Main','idle','you','normal','normal',NULL,$3,$3,false),
     ('ses_mon_wrk','claude',$1,'Worker Scratch','idle','chief','normal','normal',NULL,$3,$3,true)`,
    [paired.deviceId, prjId, now],
  )
  await env.db.query(
    `INSERT INTO session_digest_head(session_id, agent_id, device_id, title, started_by, project_id, privacy, state, turn_count, last_turn_at, rolling_summary) VALUES
     ('ses_mon_child','claude',$1,'Fix webhook retry','you',$2,'normal','idle',1,$3,'Webhook retry already fixed in PR #99'),
     ('ses_mon_loose','claude',$1,'Standalone note','you',NULL,'normal','idle',1,$3,'Investigated standalone build issue'),
     ('ses_mon_chief','chief',$1,'Chief Main','you',NULL,'normal','idle',1,$3,'CHIEF_INTERNAL_SECRET_TEXT')`,
    [paired.deviceId, prjId, now],
  )
  await env.db.query(
    `INSERT INTO session_digest_entry(session_id, turn, query_summary, reply_summary, query_text, reply_text, outcome, ended_at) VALUES
     ('ses_mon_child',0,'Check retry','Fixed retry in PR #99','Check retry','Fixed retry in PR #99 MON_FINDME','done',$1),
     ('ses_mon_chief',0,'Chief prompt','CHIEF_INTERNAL_SECRET_TEXT','Chief prompt','CHIEF_INTERNAL_SECRET_TEXT MON_FINDME','done',$1)`,
    [now],
  )
  // Seed an unread chief_notice and confirm buildMonitorSessionContext NEVER marks it read
  await env.db.query(`INSERT INTO chief_notices(id, from_agent, kind, subject, text, refs, created_at) VALUES ('ntc_mon_unread','ag_monitor','note','Unread notice','Body','[]'::jsonb,$1)`, [now])

  const ctx = await buildMonitorSessionContext(env.db, { maxChars: 1200, now })
  assert.ok(ctx.includes('MonitorCtxProj'), ctx)
  assert.ok(ctx.includes('All green on CI'), ctx)
  assert.ok(ctx.includes('ses_mon_child'), ctx)
  assert.ok(ctx.includes('ses_mon_loose'), ctx)
  assert.ok(!ctx.includes('SECRET_PRIV_TITLE'), 'private title must be masked')
  assert.ok(!ctx.includes('SECRET_SENS_TITLE'), 'sensitive title must be masked')
  assert.ok(!ctx.includes('CHIEF_INTERNAL_SECRET_TEXT'), 'chief session must be excluded')
  assert.ok(!ctx.includes('ses_mon_wrk'), 'worker session must be excluded')
  const noticeRow = (await env.db.query<{ read_at: number | null }>(`SELECT read_at FROM chief_notices WHERE id='ntc_mon_unread'`)).rows[0]
  assert.equal(noticeRow?.read_at, null, 'buildMonitorSessionContext must NEVER mark chief_notices read')

  // Monitor progressive drilldown tools work on normal sessions & projects (by slug!)
  assert.equal((await callTool(monTok, 'project_board', { project: 'mon-ctx' }))['ok'], true)
  assert.equal((await callTool(monTok, 'session_list', { project: 'mon-ctx' }))['ok'], true)
  assert.equal((await callTool(monTok, 'session_outline', { session: 'ses_mon_child' }))['ok'], true)
  assert.equal((await callTool(monTok, 'session_read', { session: 'ses_mon_child' }))['ok'], true)

  // Multi-session session_grep finds normal child session and excludes chief & worker sessions
  const grepRes = await callTool(monTok, 'session_grep', { pattern: 'MON_FINDME' })
  assert.equal(grepRes['ok'], true, JSON.stringify(grepRes))
  const matchSids = (grepRes['matches'] as { session_id: string }[]).map((m) => m.session_id)
  assert.ok(matchSids.includes('ses_mon_child'))
  assert.ok(!matchSids.includes('ses_mon_chief'), 'Monitor multi-session grep must exclude chief')

  // assertMonitorCanInspectSession blocks worker=true and chief across outline/read/grep(session)/session_list(session)
  for (const blockedSid of ['ses_mon_chief', 'ses_mon_wrk']) {
    for (const tool of ['session_outline', 'session_read', 'session_grep', 'session_list']) {
      const r = await callTool(monTok, tool, tool === 'session_grep' ? { session: blockedSid, pattern: 'MON_FINDME' } : { session: blockedSid })
      assert.equal(r['ok'], false, `${tool}(${blockedSid}) must be blocked for Monitor`)
      assert.equal(r['code'], 'E_FORBIDDEN')
    }
  }
  // private & sensitive sessions remain E_PRIVATE
  for (const privSid of ['ses_mon_priv', 'ses_mon_sens']) {
    assert.equal((await callTool(monTok, 'session_outline', { session: privSid }))['code'], 'E_PRIVATE')
    assert.equal((await callTool(monTok, 'session_read', { session: privSid }))['code'], 'E_PRIVATE')
    assert.equal((await callTool(monTok, 'session_list', { session: privSid, detail: 'full' }))['code'], 'E_PRIVATE')
  }
})
