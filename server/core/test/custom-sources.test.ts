/**
 * End-to-end tests for custom information source ergonomics, `/api/v1/ingest/push`,
 * `/api/v1/sources/:id/test-push`, and the Chief-only `custom_source` MCP tool.
 */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import { buildWindows, windowEvents, type WindowRow } from '../src/extract/windows.ts'

let env: Env
let temp: string
let readToken: string
let chiefToken: string

async function pairAgentToken(agentId?: string): Promise<string> {
  const code = await env.auth.createPairingCode(
    { kind: 'admin' },
    { role: 'client', agent: true, ...(agentId ? { agentId } : {}) },
  )
  const paired = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: {
        id: 'tok-custom-' + (agentId ?? 'chief') + '-' + Math.random().toString(36).slice(2, 6),
        name: agentId ?? 'chief',
        platform: 'linux',
        os: { name: 'linux' },
        app: { name: 'test', version: '0' },
      },
      client: { kind: 'mcp', version: '0' },
    },
    '127.0.0.1',
  )
  return paired.deviceToken
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>, headers?: Record<string, string>) {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    ...(headers ? { headers } : {}),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.result.structuredContent as Record<string, any>
}

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'aa-custom-sources-test-'))
  env = await makeEnv({ AA_DATA_DIR: join(temp, 'data') })
  readToken = (await env.pairDevice('custom-read', 'client', 'read')).token
  chiefToken = await pairAgentToken()
})

after(async () => {
  await env.close()
  await stopShared()
  if (temp) await rm(temp, { recursive: true, force: true })
})

test('external_bridge supports mode="all", enriched /ingest/config, ergonomic /ingest/push, dryRun, Idempotency-Key, and auto-catalog', async () => {
  // 1) Create external_bridge source in accept-all mode with zero pre-configured targets
  const created = await env.http('POST', '/api/v1/sources', {
    body: {
      kind: 'webhook',
      name: 'My Custom Webhook',
      connectionMode: 'bridge',
      placement: 'bridge',
      provider: 'external_bridge',
      cloudAnalysis: true,
      monitoring: { mode: 'all', targets: [] },
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const sourceId = created.body.source.id as string
  const token = created.body.token as string

  // 2) Enriched GET /api/v1/ingest/config exposes endpoints & limits without leaking secrets
  const cfg = await env.http('GET', '/api/v1/ingest/config', { token })
  assert.equal(cfg.status, 200)
  assert.equal(cfg.body.protocolVersion, '1')
  assert.equal(cfg.body.sourceName, 'My Custom Webhook')
  assert.equal(cfg.body.endpoints.push, '/api/v1/ingest/push')
  assert.equal(cfg.body.limits.maxEventsPerBatch, 500)
  assert.ok(!JSON.stringify(cfg.body).includes(token))

  // 3) Dry-run push validates without storing anything
  const dry = await env.http('POST', '/api/v1/ingest/push?dryRun=true', {
    token,
    body: { text: 'dry run message only', actor: 'Tester', conversation: 'Ops Group' },
  })
  assert.equal(dry.status, 200, JSON.stringify(dry.body))
  assert.equal(dry.body.ok, true)
  assert.equal(dry.body.dryRun, true)
  assert.equal(dry.body.wouldAccept, 1)
  assert.equal(dry.body.wouldFilter, 0)
  assert.equal(dry.body.resolvedSubjects[0].id, 'feed:Ops Group')
  assert.equal((await env.http('GET', `/api/v1/sources/${sourceId}/events`)).body.events.length, 0)

  // 4) Minimal 1-field push works and deduplicates via Idempotency-Key
  const secretMarker = 'custom-push-sensitive-body-never-logged'
  const first = await env.http('POST', '/api/v1/ingest/push', {
    token,
    headers: { 'idempotency-key': 'idem-key-001' },
    body: { content: secretMarker, sender: 'Alice', channel: 'Release Room', occurredAt: 1764720000 },
  })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.accepted, 1)
  assert.equal(first.body.duplicates, 0)
  assert.equal(first.body.eventIds[0], 'idem-key-001')
  assert.equal(first.body.discoveredSubjects, 1)

  const replay = await env.http('POST', '/api/v1/ingest/push', {
    token,
    headers: { 'idempotency-key': 'idem-key-001' },
    body: { content: secretMarker, sender: 'Alice', channel: 'Release Room', occurredAt: 1764720000 },
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.accepted, 0)
  assert.equal(replay.body.duplicates, 1)

  // Auto-discovered subject is immediately visible in catalog
  const cat = await env.http('GET', `/api/v1/sources/${sourceId}/catalog`)
  assert.equal(cat.status, 200)
  assert.ok(cat.body.subjects.some((s: { id: string }) => s.id === 'feed:Release Room'))

  // 5) Batch push works with mixed defaults (including `timestamp` alias for `occurredAt`)
  const batch = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: {
      events: [
        { text: 'Batch item 1', conversation: 'Team A', timestamp: 1764720600 },
        { text: 'Batch item 2', kind: 'note', title: 'Daily Digest', occurredAt: '2026-12-03T10:00:00+08:00' },
      ],
    },
  })
  assert.equal(batch.status, 200)
  assert.equal(batch.body.accepted, 2)
  const storedEvents = await env.http('GET', `/api/v1/sources/${sourceId}/events`)
  const batchItem1 = storedEvents.body.events.find((e: { text: string }) => e.text === 'Batch item 1')
  assert.ok(batchItem1)
  assert.equal(batchItem1.occurredAt, new Date(1764720600 * 1000).toISOString())

  // 6) Client test-push endpoint works for write clients, forbidden for read clients
  assert.equal((await env.http('POST', `/api/v1/sources/${sourceId}/test-push`, { token: readToken, body: {} })).status, 403)
  const tp = await env.http('POST', `/api/v1/sources/${sourceId}/test-push`, { body: {} })
  assert.equal(tp.status, 200, JSON.stringify(tp.body))
  assert.equal(tp.body.ok, true)
  assert.equal(tp.body.accepted, 1)

  // 7) Narrowing to selected mode enforces scope strictly while still discovering new subjects in catalog
  const t1 = { id: 'feed:Release Room', kind: 'feed', label: 'Release Room', enabled: true, note: 'Watch release blockers' }
  const t2 = { id: 'feed:Team A', kind: 'feed', label: 'Team A', enabled: true, note: '' }
  await env.http('PATCH', `/api/v1/sources/${sourceId}`, { body: { monitoring: { mode: 'selected', targets: [t1] } } })

  // Single enabled target auto-binds when subject omitted
  const autoBind = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: { text: 'Auto-bound to the single active target' },
  })
  assert.equal(autoBind.status, 200)
  assert.equal(autoBind.body.accepted, 1)

  // Unselected explicit subject is filtered (not stored) AND added to catalog for 1-click enablement
  const filtered = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: { text: 'unselected body', subject: { id: 'feed:New Channel', kind: 'feed', label: 'New Channel' } },
  })
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.accepted, 0)
  assert.equal(filtered.body.filtered, 1)
  assert.ok(typeof filtered.body.hint === 'string' && filtered.body.hint.length > 0)
  const cat2 = await env.http('GET', `/api/v1/sources/${sourceId}/catalog`)
  assert.ok(cat2.body.subjects.some((s: { id: string }) => s.id === 'feed:New Channel'))

  // Multiple active targets require explicit subject/targetId with actionable validTargets list
  await env.http('PATCH', `/api/v1/sources/${sourceId}`, { body: { monitoring: { mode: 'selected', targets: [t1, t2] } } })
  const ambiguous = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: { text: 'Missing target among two' },
  })
  assert.equal(ambiguous.status, 400)
  assert.equal(ambiguous.body.error.code, 'E_VALIDATION')
  assert.equal(ambiguous.body.error.details.validTargets.length, 2)

  // Paused source rejects /ingest/push with 403
  await env.http('PATCH', `/api/v1/sources/${sourceId}`, { body: { paused: true } })
  assert.equal((await env.http('POST', '/api/v1/ingest/push', { token, body: { text: 'blocked' } })).status, 403)

  // Logs never leak token or message content
  assert.ok(!env.logs.join('').includes(token))
  assert.ok(!env.logs.join('').includes(secretMarker))

  await env.http('DELETE', `/api/v1/sources/${sourceId}`)
})

test('Chief MCP custom_source tool manages bridge sources end-to-end and enforces strict isolation from non-bridge sources & other roles', async () => {
  // Create a non-bridge (manual file) source to prove Chief cannot touch it via custom_source
  const manualRes = await env.http('POST', '/api/v1/sources', {
    body: {
      kind: 'meeting',
      name: 'Manual Notes',
      connectionMode: 'file',
      placement: 'manual',
      provider: 'file_import',
      monitoring: {
        mode: 'selected',
        targets: [{ id: 'meeting:weekly', kind: 'meeting', label: 'Weekly', enabled: true, note: '' }],
      },
    },
  })
  assert.equal(manualRes.status, 201)
  const manualId = manualRes.body.source.id as string

  // 1) Chief creates a WeChat custom bridge source
  const created = await mcpCall(chiefToken, 'custom_source', {
    action: 'create',
    name: '微信外部推送桥',
    kind: 'wechat',
    mode: 'all',
    cloud_analysis: true,
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.ok(created.source.id.startsWith('src_'))
  assert.equal(created.source.placement, 'bridge')
  assert.ok(typeof created.ingest_token === 'string' && created.ingest_token.startsWith('aai_'))
  assert.equal(created.config_json.protocolVersion, '1')
  assert.equal(created.config_json.token, created.ingest_token)
  assert.equal(created.endpoints.push, '/api/v1/ingest/push')
  const bridgeId = created.source.id as string
  const tok1 = created.ingest_token as string

  // 2) List returns only custom bridge sources (hides non-bridge source details)
  const listed = await mcpCall(chiefToken, 'custom_source', { action: 'list' })
  assert.equal(listed.ok, true)
  assert.ok(listed.custom_sources.some((s: { id: string }) => s.id === bridgeId))
  assert.ok(!listed.custom_sources.some((s: { id: string }) => s.id === manualId))
  assert.ok(listed.other_sources_count >= 1)

  // 3) Test push (dry_run + live) works via Chief tool
  const dry = await mcpCall(chiefToken, 'custom_source', {
    action: 'test_push',
    id: bridgeId,
    dry_run: true,
    conversation: '核心产品群',
    text: 'dry run test',
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.wouldAccept, 1)

  const livePush = await mcpCall(chiefToken, 'custom_source', {
    action: 'test_push',
    id: bridgeId,
    conversation: '核心产品群',
    actor: '产品经理',
    text: '周五前完成自定义信息源验收',
  })
  assert.equal(livePush.ok, true)
  assert.equal(livePush.accepted, 1)

  // Flat `title` and `event_kind` args on custom_source test_push are hoisted cleanly into params
  const flatMeetingPush = await mcpCall(chiefToken, 'custom_source', {
    action: 'test_push',
    id: bridgeId,
    title: '扁平参数周会纪要',
    event_kind: 'meeting',
    text: '决议：通用接口测试通过。',
  })
  assert.equal(flatMeetingPush.ok, true)
  assert.equal(flatMeetingPush.accepted, 1)
  const flatEvs = await env.http('GET', `/api/v1/sources/${bridgeId}/events`)
  const storedMeeting = flatEvs.body.events.find((e: { title: string }) => e.title === '扁平参数周会纪要')
  assert.ok(storedMeeting, `expected flat title to be preserved, got ${JSON.stringify(flatEvs.body.events)}`)
  assert.equal(storedMeeting.kind, 'meeting')

  // 4) Get returns discovered catalog
  const detail = await mcpCall(chiefToken, 'custom_source', { action: 'get', id: bridgeId })
  assert.equal(detail.ok, true)
  assert.ok(detail.catalog.some((s: { id: string }) => s.id === 'feed:核心产品群'))

  // 5) Update narrows to selected whitelist with note, pause/resume, rotate_token
  const updated = await mcpCall(chiefToken, 'custom_source', {
    action: 'update',
    id: bridgeId,
    mode: 'selected',
    targets: [
      { id: 'feed:核心产品群', kind: 'feed', label: '核心产品群', enabled: true, note: '只关注交付节点' },
    ],
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.source.monitoring.mode, 'selected')
  assert.equal(updated.source.monitoring.targets[0].note, '只关注交付节点')

  const paused = await mcpCall(chiefToken, 'custom_source', { action: 'pause', id: bridgeId })
  assert.equal(paused.source.paused, true)
  const resumed = await mcpCall(chiefToken, 'custom_source', { action: 'resume', id: bridgeId })
  assert.equal(resumed.source.paused, false)

  const rotated = await mcpCall(chiefToken, 'custom_source', { action: 'rotate_token', id: bridgeId })
  assert.equal(rotated.ok, true)
  assert.notEqual(rotated.ingest_token, tok1)
  assert.equal((await env.http('GET', '/api/v1/ingest/config', { token: tok1 })).status, 401)
  assert.equal((await env.http('GET', '/api/v1/ingest/config', { token: rotated.ingest_token })).status, 200)

  // 6) Chief CANNOT inspect or mutate non-bridge sources via custom_source
  for (const action of ['get', 'update', 'pause', 'rotate_token', 'test_push']) {
    const denied = await mcpCall(chiefToken, 'custom_source', {
      action,
      id: manualId,
      ...(action === 'update' ? { name: 'Hacked' } : {}),
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'E_FORBIDDEN', `non-bridge ${action} must be forbidden`)
  }

  // 7) Custom subordinate Bot, Monitor, and Reporter cannot call custom_source
  const subProv = await env.http('POST', '/api/v1/chief/custom-bot', { body: { agentId: 'bot_sub_custom' } })
  assert.equal(subProv.status, 200, JSON.stringify(subProv.body))
  const subDenied = await mcpCall(subProv.body.token as string, 'custom_source', { action: 'list' })
  assert.equal(subDenied.ok, false)
  assert.equal(subDenied.code, 'E_FORBIDDEN')

  const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_mon_custom_src' } })
  const monDenied = await mcpCall(monProv.body.token as string, 'custom_source', { action: 'list' })
  assert.equal(monDenied.ok, false)
  assert.equal(monDenied.code, 'E_TOOL_NOT_DECLARED')

  const repProv = await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'bot_rep_custom_src' } })
  const repDenied = await mcpCall(repProv.body.token as string, 'custom_source', { action: 'list' })
  assert.equal(repDenied.ok, false)
  assert.equal(repDenied.code, 'E_TOOL_NOT_DECLARED')

  await env.http('DELETE', `/api/v1/sources/${bridgeId}`)
  await env.http('DELETE', `/api/v1/sources/${manualId}`)
})

test('universal meeting/note sources: semantic meeting subject, per-subject window isolation, fast meeting debounce, and long transcript + title in MCP drilldown', async () => {
  const T0 = Date.parse('2026-12-03T10:00:00Z')
  // Create a universal meeting source in mode="all" with cloudAnalysis enabled
  const created = await env.http('POST', '/api/v1/sources', {
    body: {
      kind: 'meeting',
      name: 'Local Meeting Notes',
      connectionMode: 'bridge',
      placement: 'bridge',
      provider: 'external_bridge',
      cloudAnalysis: true,
      monitoring: { mode: 'all', targets: [] },
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const sourceId = created.body.source.id as string
  const token = created.body.token as string

  // 1) Push a chat-style event on Subject A (T0), then a long meeting transcript on Subject B (T0 + 2m),
  //    then another event on Subject A (T0 + 3m). Subject B has an event ID strictly between/after Subject A.
  const longMarker = 'END_OF_LONG_MEETING_DECISION_Q4_ROADMAP'
  const longTranscript = `${'架构评审讨论记录与决策细则：'.repeat(380)}\n最终结论：${longMarker}`
  assert.ok(longTranscript.length > 5_000)

  const pushA1 = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: {
      externalId: 'chat-a-1',
      kind: 'message',
      actor: 'Alice',
      conversation: 'Design Channel',
      subject: { id: 'chat:design', kind: 'group', label: 'Design Channel' },
      occurredAt: new Date(T0).toISOString(),
      text: 'Subject A first message',
    },
  })
  assert.equal(pushA1.status, 200, JSON.stringify(pushA1.body))

  // Subject omitted on meeting source -> auto-creates semantic `meeting:<title>` subject
  const pushB = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: {
      externalId: 'mtg-b-1',
      kind: 'meeting',
      title: '2026-Q4 架构评审纪要',
      actor: '纪要整理',
      occurredAt: new Date(T0 + 2 * 60_000).toISOString(),
      text: longTranscript,
    },
  })
  assert.equal(pushB.status, 200, JSON.stringify(pushB.body))
  assert.equal(pushB.body.accepted, 1)

  const pushA2 = await env.http('POST', '/api/v1/ingest/push', {
    token,
    body: {
      externalId: 'chat-a-2',
      kind: 'message',
      actor: 'Bob',
      conversation: 'Design Channel',
      subject: { id: 'chat:design', kind: 'group', label: 'Design Channel' },
      occurredAt: new Date(T0 + 3 * 60_000).toISOString(),
      text: 'Subject A second message',
    },
  })
  assert.equal(pushA2.status, 200, JSON.stringify(pushA2.body))

  // Verify semantic meeting subject was auto-cataloged
  const cat = await env.http('GET', `/api/v1/sources/${sourceId}/catalog`)
  assert.ok(
    cat.body.subjects.some((s: { id: string; kind: string }) => s.id === 'meeting:2026-Q4 架构评审纪要' && s.kind === 'meeting'),
    `expected semantic meeting subject in catalog, got ${JSON.stringify(cat.body.subjects)}`,
  )

  // 2) At T0 + 5m: Subject B (meeting) closes via 1-minute fast debounce; Subject A (message, 10m idle) remains open.
  const b1 = await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, T0 + 5 * 60_000)
  assert.equal(b1.created, 1)
  const wins1 = (await env.db.query<WindowRow>(
    `SELECT * FROM source_windows WHERE source_id = $1 ORDER BY closed_at, from_event_id`,
    [sourceId],
  )).rows
  assert.equal(wins1.length, 1)
  assert.equal(wins1[0]!.subject_id, 'meeting:2026-Q4 架构评审纪要')
  assert.equal(wins1[0]!.closed_reason, 'meeting_end')
  const meetingWinId = wins1[0]!.id

  // 3) At T0 + 20m: Subject A must STILL be windowed even though Subject B's closed window has an event ID after chat-a-1.
  const b2 = await buildWindows(env.db, { idleMinutes: 10, maxEvents: 50 }, T0 + 20 * 60_000)
  assert.equal(b2.created, 1)
  const wins2 = (await env.db.query<WindowRow>(
    `SELECT * FROM source_windows WHERE source_id = $1 ORDER BY from_event_id`,
    [sourceId],
  )).rows
  assert.equal(wins2.length, 2)
  const chatWin = wins2.find((w) => w.subject_id === 'chat:design')
  assert.ok(chatWin, 'expected chat:design window to be created without being skipped by higher-ID meeting window')
  assert.equal(chatWin!.event_count, 2)

  // windowEvents for chat:design must NOT leak the interleaved meeting event even though its ID sits between chat-a-1 and chat-a-2!
  const chatEvents = await windowEvents(env.db, chatWin!)
  assert.deepEqual(chatEvents.map((e) => e.external_id), ['chat-a-1', 'chat-a-2'])

  // 4) MCP drilldown: Monitor Bot's source_window_get preserves title and full >5,000-char meeting transcript without 2,000-char cutoff
  const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_mon_meeting_drilldown' } })
  assert.equal(monProv.status, 200, JSON.stringify(monProv.body))
  const winDetail = await mcpCall(monProv.body.token as string, 'source_window_get', { window: meetingWinId })
  assert.equal(winDetail.events.length, 1, JSON.stringify(winDetail))
  assert.equal(winDetail.events[0].title, '2026-Q4 架构评审纪要')
  assert.ok(winDetail.events[0].text.includes(longMarker), 'expected long meeting transcript to keep tail content past 2,000 chars')

  // 5) MCP source_query searches by title and returns title field
  const queried = await mcpCall(chiefToken, 'source_query', { source: sourceId, q: '架构评审纪要' })
  assert.ok(Array.isArray(queried.events), JSON.stringify(queried))
  assert.ok(queried.events.some((e: { title?: string }) => e.title === '2026-Q4 架构评审纪要'))

  await env.http('DELETE', `/api/v1/sources/${sourceId}`)
})
