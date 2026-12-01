import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import { purgeExpiredAttachments } from '../src/attachments/store.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows, claimWindow, windowEvents } from '../src/extract/windows.ts'
import { getCandidate, insertCandidates, markCandidate } from '../src/extract/candidates.ts'
import { loadStructure } from '../src/extract/structure.ts'
import { createProposal } from '../src/proposals/service.ts'
import { commit } from '../src/docs/commit.ts'
import { markGuideRead } from '../src/docs/guides.ts'
import { parseTodos, requiredGuides } from '@anywhereai/docs'

let tmpDir: string
let env: Env
let devId: string
let dev: TestDevice
let clientReadToken: string
let clientWriteToken: string
let chiefAgentToken: string

const handlers: Record<string, (p: any) => any> = {}

async function mcpCall(name: string, args: Record<string, unknown>, token = chiefAgentToken) {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.result.structuredContent as Record<string, any>
}

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-iter3-tools-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir, AA_CHIEF_DEFAULT_TIER: 'read', AA_PROACTIVE_ENABLED: 'true' })
  const pRead = await env.pairDevice('c-read', 'client', 'read')
  const pWrite = await env.pairDevice('c-write', 'client', 'write')
  clientReadToken = pRead.token
  clientWriteToken = pWrite.token

  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'read', agent: true })
  const pairedChief = await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: code.pairingCode,
    device: { id: 'chief-host', name: 'chief-host', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  chiefAgentToken = pairedChief.deviceToken

  const devPair = await env.pairDevice('iter3-dev', 'device')
  devId = devPair.deviceId
  dev = new TestDevice(env, devPair.token, 'iter3-dev')
  dev.agents = [
    { id: 'agent-a', name: 'Agent A', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'agent-b', name: 'Agent B', kind: 'cli', engine: { runtime: 'codex' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'agent-c', name: 'Agent C', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot-s', name: 'Server Bot', kind: 'server-bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false } },
  ]
  for (const m of ['node.lease.acquire', 'node.lease.release', 'node.session.open', 'node.session.send', 'node.session.stop', 'node.session.archive']) {
    dev.handlers.set(m, (p) => (handlers[m] ? handlers[m](p) : {}))
  }
  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('Contract A1/A3: GET /api/v1/autonomy/summary returns honest null calibration when empty, real calibration after decisions, and agent×device matrix', async () => {
  // 1. Empty calibration => approvalRate === null
  const emptySum = await env.http('GET', '/api/v1/autonomy/summary?days=7', { token: clientReadToken })
  assert.equal(emptySum.status, 200)
  assert.equal(emptySum.body.windowDays, 7)
  assert.equal(emptySum.body.calibration.reviewedTotal, 0)
  assert.equal(emptySum.body.calibration.approvalRate, null)

  // 2. Source policy & calibration events
  const srcSvc = new SourcesService(env.db)
  const { source } = await srcSvc.create({
    kind: 'wechat',
    name: 'Autonomy Group',
    cloudAnalysis: true,
    monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: 'G1', enabled: true, note: '' }] },
  })
  const polPut = await env.http('PUT', `/api/v1/sources/${source.id}/policy`, {
    token: clientWriteToken,
    body: { preset: 'daily', dailyCap: 15 },
  })
  assert.equal(polPut.status, 200)

  // Seed vault doc for doc_patch candidate + auto-apply + revert
  await env.http('POST', '/api/v1/docs/commit', {
    body: { session: 'ui', lang: 'zh', description: 'seed note', writes: [{ path: 'inbox/tasks', body: '---\ntype: tasks\ncreated: 2026-11-18\n---\n# 待办\n\n## 待办\n', base_revision: 0 }] },
  })

  const t0 = Date.now() - 10_000
  await srcSvc.ingest(source.id, {
    events: [
      { externalId: 'ae1', occurredAt: new Date(t0).toISOString(), kind: 'message', actor: 'A', conversation: 'G1', text: 'Buy milk', subject: { id: 'g1', kind: 'group', label: 'G1' } },
      { externalId: 'ae2', occurredAt: new Date(t0 + 1000).toISOString(), kind: 'message', actor: 'A', conversation: 'G1', text: 'Check logs', subject: { id: 'g1', kind: 'group', label: 'G1' } },
      { externalId: 'ae3', occurredAt: new Date(t0 + 2000).toISOString(), kind: 'message', actor: 'A', conversation: 'G1', text: 'Auto note', subject: { id: 'g1', kind: 'group', label: 'G1' } },
    ],
  })
  await buildWindows(env.db, { idleMinutes: 10 }, t0 + 3600_000)
  const win = await claimWindow(env.db, t0 + 3600_000)
  assert.ok(win)
  const events = await windowEvents(env.db, win!)
  const structure = await loadStructure(env.db, {})
  const ins = await insertCandidates({ db: env.db, sourceId: source.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [
    { kind: 'todo', title: 'Buy milk', confidence: 0.9, evidence: [{ sourceId: source.id, externalId: 'ae1', quote: 'Buy milk' }], target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 }, line: { text: 'Buy milk' }, why: '' },
    { kind: 'todo', title: 'Check logs', confidence: 0.9, evidence: [{ sourceId: source.id, externalId: 'ae2', quote: 'Check logs' }], target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 }, line: { text: 'Check logs' }, why: '' },
    { kind: 'task', title: 'Auto note', confidence: 0.9, evidence: [{ sourceId: source.id, externalId: 'ae3', quote: 'Auto note' }], goal: 'g', doneWhen: ['d'], why: '' },
  ])
  assert.equal(ins.inserted.length, 3)
  const [cApprove, cReject, cTask] = ins.inserted

  // User approves cApprove, rejects cReject
  assert.equal((await env.http('POST', `/api/v1/candidates/${cApprove!.id}/decide`, { token: clientWriteToken, body: { action: 'approve' } })).status, 200)
  assert.equal((await env.http('POST', `/api/v1/candidates/${cReject!.id}/decide`, { token: clientWriteToken, body: { action: 'reject', reason: 'no' } })).status, 200)

  // System auto-applies another candidate and user reverts it
  const csAuto = await env.http('POST', '/api/v1/docs/commit', {
    body: { session: 'system', lang: 'zh', description: 'auto test', writes: [{ path: 'knowledge/auto-note', body: '---\ntype: note\ncreated: 2026-11-18\n---\n# Auto\n', base_revision: 0 }] },
  })
  assert.equal(csAuto.status, 200)
  await markCandidate(env.db, cTask!.id, { status: 'applied', by: 'system', changesetId: csAuto.body.changeset_id, reason: 'auto' }, Date.now())
  const revRes = await env.http('POST', `/api/v1/docs/revert/${csAuto.body.changeset_id}`, { body: { session: 'ui' } })
  assert.equal(revRes.status, 200)

  // Proposal + acceptance rejection
  const candRow = (await getCandidate(env.db, cTask!.id))!
  const prop = await createProposal(env.db, {
    candidate: candRow,
    assessment: { candidateId: candRow.id, feasible: true, reason: 'ok', target: { mode: 'new' }, message: 'go', goal: 'g', doneWhen: ['d'], sideEffects: [], risk: 'low' },
    evidence: [],
  })
  assert.ok(prop)
  await env.db.query(`UPDATE proposals SET status='rejected', updated_at=$2 WHERE id=$1`, [prop!.id, Date.now()])

  // Per-agent×device tier overrides (non-full rejected, admin/full succeeds)
  const deniedPut = await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-a/chief-tier`, {
    token: clientWriteToken,
    body: { tier: 'act' },
  })
  assert.equal(deniedPut.status, 403)

  assert.equal((await env.http('PUT', `/api/v1/devices/${devId}/chief-tier`, { body: { tier: 'read' } })).status, 200)
  const putA = await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-a/chief-tier`, { body: { tier: 'act' } })
  assert.equal(putA.status, 200)
  assert.equal(putA.body.tier, 'act')
  assert.equal(putA.body.inherited, false)

  const putB = await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-b/chief-tier`, { body: { tier: 'none' } })
  assert.equal(putB.status, 200)

  const getTiers = await env.http('GET', `/api/v1/devices/${devId}/agent-tiers`, { token: clientReadToken })
  assert.equal(getTiers.status, 200)
  assert.equal(getTiers.body.defaultTier, 'read')
  assert.equal(getTiers.body.agentTiers.length, 2)

  // Check agent_list respects per-agent tiers (agent-b hidden, agent-a/agent-c visible)
  const listRes = await mcpCall('agent_list', { device: devId, include_models: false })
  const listedIds = listRes.agents.map((x: any) => x.id)
  assert.ok(listedIds.includes('agent-a'))
  assert.ok(listedIds.includes('agent-c'))
  assert.ok(!listedIds.includes('agent-b'))

  // agent_send on agent-c (inherited 'read') is forbidden, while agent-a ('act') succeeds
  const sendC = await mcpCall('agent_send', { agent: 'agent-c', device: devId, session: 'new', message: 'hi', request_id: 'req-c-1' })
  assert.equal(sendC.ok, false)
  assert.equal(sendC.code, 'E_FORBIDDEN')

  // Summary reflects everything truthfully
  const sum = await env.http('GET', '/api/v1/autonomy/summary?days=7', { token: clientReadToken })
  assert.equal(sum.status, 200)
  // Reviewed: cApprove (approved) + cReject (rejected) + prop (rejected) = 3; approved = 1 => 33%
  assert.equal(sum.body.calibration.reviewedTotal, 3)
  assert.equal(sum.body.calibration.approvedCount, 1)
  assert.equal(sum.body.calibration.approvalRate, 33)
  assert.equal(sum.body.calibration.autoAppliedCount, 1)
  assert.equal(sum.body.calibration.autoUndoneCount, 1)

  const srcSummary = sum.body.sources.find((s: any) => s.sourceId === source.id)
  assert.equal(srcSummary.policy.defaultLevel, 'approve')
  assert.equal(srcSummary.policy.dailyCap, 15)
  assert.deepEqual(
    srcSummary.policy.rules.map((r: any) => r.zone),
    ['journal', 'knowledge', 'inbox', 'calendar', 'areas'],
  )

  const devSummary = sum.body.devices.find((d: any) => d.deviceId === devId)
  assert.equal(devSummary.chiefTier, 'read')
  const agA = devSummary.agents.find((a: any) => a.agentId === 'agent-a')
  const agB = devSummary.agents.find((a: any) => a.agentId === 'agent-b')
  const agC = devSummary.agents.find((a: any) => a.agentId === 'agent-c')
  assert.deepEqual({ tier: agA.tier, inherited: agA.inherited }, { tier: 'act', inherited: false })
  assert.deepEqual({ tier: agB.tier, inherited: agB.inherited }, { tier: 'none', inherited: false })
  assert.deepEqual({ tier: agC.tier, inherited: agC.inherited }, { tier: 'read', inherited: true })

  // Clear override with tier: null -> inherits 'read' again
  const clearA = await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-a/chief-tier`, { body: { tier: null } })
  assert.equal(clearA.status, 200)
  assert.equal(clearA.body.tier, 'read')
  assert.equal(clearA.body.inherited, true)
})

test('Contract A3: agent_stop and session_archive on user-started sessions create confirmation cards, mask private titles, and execute on approve', async () => {
  assert.equal((await env.http('PUT', `/api/v1/devices/${devId}/chief-tier`, { body: { tier: 'act' } })).status, 200)
  let stops = 0
  let archives = 0
  handlers['node.session.stop'] = () => { stops++; return { stopped: true, droppedInputs: 1 } }
  handlers['node.session.archive'] = () => { archives++; return { archived: true } }

  await dev.upsertSession('ses_user_norm', { agentId: 'agent-a', title: 'User Task', state: 'running', startedBy: 'you', privacy: 'normal' })
  await dev.upsertSession('ses_user_priv', { agentId: 'agent-a', title: 'Secret Diary', state: 'idle', startedBy: 'you', privacy: 'private' })

  // Request stop on normal session -> pending confirmation, not stopped yet
  const r1 = await mcpCall('agent_stop', { session: 'ses_user_norm', reason: 'stuck loop', drop_queue: true })
  assert.equal(r1.ok, true)
  assert.equal(r1.confirmation_required, true)
  assert.equal(r1.status, 'pending')
  assert.equal(r1.action, 'agent_stop')
  assert.equal(stops, 0)

  // Idempotent upsert on repeated call
  const r1b = await mcpCall('agent_stop', { session: 'ses_user_norm', reason: 'updated reason', drop_queue: false })
  assert.equal(r1b.confirmation_id, r1.confirmation_id)

  // Request archive on private session
  const rPriv = await mcpCall('session_archive', { session: 'ses_user_priv' })
  assert.equal(rPriv.confirmation_required, true)

  // Appears in GET /api/v1/extraction/inbox & /api/v1/session-confirmations with privacy-masked title
  const inbox = await env.http('GET', '/api/v1/extraction/inbox', { token: clientReadToken })
  assert.equal(inbox.status, 200)
  const normCard = inbox.body.confirmations.find((c: any) => c.id === r1.confirmation_id)
  const privCard = inbox.body.confirmations.find((c: any) => c.id === rPriv.confirmation_id)
  assert.equal(normCard.sessionTitle, 'User Task')
  assert.equal(normCard.reason, 'updated reason')
  assert.equal(privCard.sessionTitle, '')

  // Reject stop confirmation -> does not stop
  const rej = await env.http('POST', `/api/v1/session-confirmations/${r1.confirmation_id}/decide`, {
    token: clientWriteToken,
    body: { action: 'reject', reason: 'let it finish' },
  })
  assert.equal(rej.status, 200)
  assert.equal(rej.body.confirmation.status, 'rejected')
  assert.equal(stops, 0)

  // Re-request stop & approve -> executes node.session.stop FIRST
  const r2 = await mcpCall('agent_stop', { session: 'ses_user_norm', reason: 'really stuck', drop_queue: true })
  const appStop = await env.http('POST', `/api/v1/session-confirmations/${r2.confirmation_id}/decide`, {
    token: clientWriteToken,
    body: { action: 'approve' },
  })
  assert.equal(appStop.status, 200)
  assert.equal(appStop.body.confirmation.status, 'approved')
  assert.equal(appStop.body.result.stopped, true)
  assert.equal(stops, 1)

  // Approve archive on private session -> archives session
  const appArch = await env.http('POST', `/api/v1/session-confirmations/${rPriv.confirmation_id}/decide`, {
    token: clientWriteToken,
    body: { action: 'approve' },
  })
  assert.equal(appArch.status, 200)
  assert.equal(appArch.body.result.archived, true)
  assert.equal(archives, 1)
  assert.equal((await env.db.query(`SELECT state FROM sessions WHERE id='ses_user_priv'`)).rows[0]!.state, 'archived')

  // Verify confirmation_decided Chief event was recorded
  const evs = env.core.chief.events.since(0)
  assert.ok(evs.events.some((e) => e.kind === 'confirmation_decided' && e.sessionId === 'ses_user_norm'))
})

test('Contract B1: calendar_soon enriches wake payload & text with linked projects/ and people/ docs and maps push ref', async () => {
  const now = Date.now()
  const soon = new Date(now + 10 * 60_000)
  // Format YYYY-MM-DD HH:MM in Asia/Shanghai (mdEvents expects space, not T)
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
  const parts = fmt.format(soon)
  const ym = parts.slice(0, 7)

  const commitRes = await env.http('POST', '/api/v1/docs/commit', {
    body: {
      session: 'ui',
      lang: 'zh',
      description: 'seed calendar context',
      writes: [
        {
          path: 'projects/alpha',
          body: '---\ntype: project\ncreated: 2026-11-18\nsummary: 核心架构升级与性能验证\n---\n# Alpha 项目\n\n## 目标\n完成 Q4 上线。\n\n## 下一步\n1. 对齐接口延迟目标\n\n## 待办\n- [ ] 准备压测基线数据\n\n## 近期日志\n- [[projects/alpha/log]]\n',
          base_revision: 0,
        },
        {
          path: 'people/alice',
          body: '---\ntype: person\ncreated: 2026-11-18\nsummary: 基础设施负责人\n---\n# Alice\n\n## 基本信息\n- 角色：基础设施负责人\n\n## 最近互动\n- 2026-11-27 讨论了压测环境\n',
          base_revision: 0,
        },
        {
          path: `calendar/${ym}`,
          body: `---\ntype: calendar\ncreated: 2026-11-18\nmonth: ${ym}\n---\n# ${ym} 日程\n\n## 日程\n- ${parts} Alpha 架构评审 @project(alpha) @with(Alice) @loc(Room 301)\n`,
          base_revision: 0,
        },
      ],
    },
  })
  assert.equal(commitRes.status, 200, JSON.stringify(commitRes.body))

  await env.hub.proactive!.tick()
  const nextWake = await env.http('GET', '/api/v1/chief/wakes/next', { token: chiefAgentToken })
  assert.equal(nextWake.status, 200)
  const wake = nextWake.body.wake
  assert.ok(wake, 'expected calendar_soon wake')
  assert.equal(wake.kind, 'calendar_soon')
  assert.equal(wake.payload.project, 'alpha')
  assert.deepEqual(wake.payload.people, ['Alice'])
  assert.equal(wake.payload.linkedDocs.length, 2)
  assert.equal(wake.payload.linkedDocs[0].path, 'projects/alpha')
  assert.equal(wake.payload.linkedDocs[0].nextStep, '对齐接口延迟目标')
  assert.deepEqual(wake.payload.linkedDocs[0].openTodos, ['准备压测基线数据'])
  assert.match(wake.text, /\[\[projects\/alpha\|Alpha 项目\]\]/)
  assert.match(wake.text, /\[\[people\/alice\|Alice\]\]/)

  const ack = await env.http('POST', `/api/v1/chief/wakes/${wake.id}/ack`, { token: chiefAgentToken, body: { ok: true } })
  assert.equal(ack.status, 200)

  const notifs = await env.hub.notifications!.list({ limit: 20 })
  const calNotif = notifs.notifications.find((n) => n.kind === 'calendar_soon')
  assert.ok(calNotif)
  assert.equal(calNotif!.ref, 'doc:projects/alpha')
  assert.ok(!calNotif!.body.includes('projects/alpha'), 'notification body must not leak raw file path')
})

test('Contract B2 & B3: pack(list|diff|reset) + undo, agent_send(todo_id), slimmed MCP surface & commit() agent-todo-done guard', async () => {
  // 0. Slimmed MCP surface: keep consolidated pack & agent_send; remove redundant pack_*, todo_launch, todo_list/mark/unbind
  const listRes = await env.http('POST', '/api/v1/mcp', {
    token: chiefAgentToken,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(listRes.status, 200)
  const toolNames = new Set((listRes.body.result.tools as Array<{ name: string }>).map((x) => x.name))
  for (const keep of ['pack', 'agent_send', 'reminder', 'session_list']) {
    assert.ok(toolNames.has(keep), `expected MCP tool ${keep}`)
  }
  for (const dropped of ['pack_list', 'pack_diff', 'pack_reset', 'todo_launch', 'todo_list', 'todo_mark', 'todo_unbind', 'browser_open', 'candidate_write']) {
    assert.ok(!toolNames.has(dropped), `removed/worker-only MCP tool ${dropped} should not be exposed to Chief`)
  }

  // 1. Starter pack tools (consolidated `pack`)
  const plist = await mcpCall('pack', { action: 'list', lang: 'zh' })
  assert.equal(plist.ok, true)
  assert.equal(plist.packs.length, 4)

  const badPack = await mcpCall('pack', { action: 'diff', pack: 'nonexistent', lang: 'zh' })
  assert.equal(badPack.ok, false)
  assert.equal(badPack.code, 'E_PACK_UNKNOWN')

  const badScope = await mcpCall('pack', { action: 'reset', scope: 'home', pack: 'developer', confirm: false, lang: 'zh' })
  assert.equal(badScope.ok, false)
  assert.equal(badScope.code, 'E_PACK_SCOPE')

  const dry = await mcpCall('pack', { action: 'reset', scope: 'all-pack-docs', pack: 'researcher', confirm: false, lang: 'zh' })
  assert.equal(dry.ok, true)
  assert.equal(dry.dry_run, true)
  assert.ok(dry.writes.length > 0)

  const applied = await mcpCall('pack', { action: 'reset', scope: 'all-pack-docs', pack: 'researcher', confirm: true, lang: 'zh', request_id: 'pack-res-1' })
  assert.equal(applied.ok, true)
  assert.ok(applied.undo_id)
  assert.ok(applied.written.includes('system/home'))
  assert.ok(applied.written.includes('life/AGENTS.md'))
  assert.ok(applied.written.includes('life/overview'))
  assert.ok(applied.written.includes('life/health'))
  assert.ok(applied.written.includes('life/routines'))

  const diffAfter = await mcpCall('pack', { action: 'diff', pack: 'researcher', lang: 'zh' })
  assert.ok(diffAfter.entries.every((e: any) => e.status === 'same'))
  const plistAfter = await mcpCall('pack', { action: 'list', lang: 'zh' })
  assert.equal(plistAfter.current, 'researcher')

  // Undo pack reset via changeset revert
  const rev = await env.http('POST', `/api/v1/docs/revert/${applied.undo_id}`, { body: { session: 'ui' } })
  assert.equal(rev.status, 200)

  // Verify scope="missing" on an existing pre-life library with customized system/home + system/nav
  const applied2 = await mcpCall('pack', { action: 'reset', scope: 'all-pack-docs', pack: 'researcher', confirm: true, lang: 'zh', request_id: 'pack-res-2' })
  assert.equal(applied2.ok, true)
  await env.core.db.query(`DELETE FROM documents WHERE path LIKE 'life/%'`)
  const navBefore = (await env.http('GET', '/api/v1/docs/system/nav')).body.doc
  const navWithoutLife = String(navBefore.body).split('\n').filter((l: string) => !l.startsWith('- life ')).join('\n')
  await env.core.db.query(`UPDATE documents SET body=$1 WHERE path='system/nav'`, [navWithoutLife])
  const homeBefore = (await env.http('GET', '/api/v1/docs/system/home')).body.doc
  const customHome = String(homeBefore.body).trimEnd() + '\n\n<!-- custom home marker -->\n'
  await env.core.db.query(`UPDATE documents SET body=$1 WHERE path='system/home'`, [customHome])

  const missingFill = await mcpCall('pack', { action: 'reset', scope: 'missing', confirm: true, lang: 'zh', request_id: 'pack-fill-missing-1' })
  assert.equal(missingFill.ok, true)
  assert.deepEqual(
    [...missingFill.written].sort(),
    ['life/AGENTS.md', 'life/health', 'life/overview', 'life/routines', 'system/nav'],
  )
  const homeAfterFill = (await env.http('GET', '/api/v1/docs/system/home')).body.doc
  assert.ok(String(homeAfterFill.body).includes('<!-- custom home marker -->'), 'scope=missing must preserve customized system/home')
  const navAfterFill = (await env.http('GET', '/api/v1/docs/system/nav')).body.doc
  assert.ok(String(navAfterFill.body).includes('- life {'), 'scope=missing must safely mount life in system/nav')
  const revMissing = await env.http('POST', `/api/v1/docs/revert/${missingFill.undo_id}`, { body: { session: 'ui' } })
  assert.equal(revMissing.status, 200)

  // 2. Todo launch + native file edit guard in commit()
  const tasksDoc = (await env.http('GET', '/api/v1/docs/inbox/tasks')).body.doc
  const appendBody = tasksDoc.body.trimEnd() + '\n- [x] Pre-existing done item <!-- todo:td_old_done -->\n- [ ] Write integration spec <!-- todo:td_int1 state=open -->\n- [ ] Secret credential check <!-- todo:td_sec1 state=open sensitive=1 -->\n'
  const cRes = await env.http('POST', '/api/v1/docs/commit', {
    body: { session: 'ui', lang: 'zh', description: 'add todos', writes: [{ path: 'inbox/tasks', body: appendBody, base_revision: tasksDoc.revision }] },
  })
  assert.equal(cRes.status, 200)

  // Prepare guide receipts for an agent session so Stage G passes and Stage C todo guard is exercised directly
  const agentSid = 'ses_agent_todo_guard'
  for (const gp of requiredGuides('inbox/tasks')) {
    await markGuideRead(agentSid, agentSid, gp, env.db)
  }

  // Agents cannot check off an existing open todo as `- [x]` via native Vault edit
  const curTasks1 = (await env.http('GET', '/api/v1/docs/inbox/tasks')).body.doc
  const agentCheckedOff = curTasks1.body.replace(
    '- [ ] Write integration spec <!-- todo:td_int1 state=open -->',
    '- [x] Write integration spec <!-- todo:td_int1 -->',
  )
  const blockCheck = await commit({
    session: agentSid,
    lang: 'zh',
    source: 'agent',
    description: 'agent tries to mark done',
    writes: [{ path: 'inbox/tasks', body: agentCheckedOff, base_revision: curTasks1.revision }],
  }, { db: env.db })
  assert.equal(blockCheck.ok, false)
  if (!blockCheck.ok) {
    assert.equal(blockCheck.code, 'E_CORE_LOCKED')
    assert.ok(blockCheck.issues[0]!.issues.some((i) => i.code === 'E_AGENT_TODO_DONE'))
  }

  // Agents also cannot set `state=done` on an unchecked todo line
  const agentStateDone = curTasks1.body.replace(
    '<!-- todo:td_int1 state=open -->',
    '<!-- todo:td_int1 state=done -->',
  )
  const blockStateDone = await commit({
    session: agentSid,
    lang: 'zh',
    source: 'agent',
    description: 'agent tries state=done',
    writes: [{ path: 'inbox/tasks', body: agentStateDone, base_revision: curTasks1.revision }],
  }, { db: env.db })
  assert.equal(blockStateDone.ok, false)
  if (!blockStateDone.ok) {
    assert.equal(blockStateDone.code, 'E_CORE_LOCKED')
    assert.ok(blockStateDone.issues[0]!.issues.some((i) => i.code === 'E_AGENT_TODO_DONE'))
  }

  // Agents CAN mark ready/review via native document edit (while pre-existing `- [x]` items stay untouched)
  const agentReady = curTasks1.body.replace(
    '<!-- todo:td_int1 state=open -->',
    '<!-- todo:td_int1 state=ready -->',
  )
  const allowReady = await commit({
    session: agentSid,
    lang: 'zh',
    source: 'agent',
    description: 'agent marks ready via native edit',
    writes: [{ path: 'inbox/tasks', body: agentReady, base_revision: curTasks1.revision }],
  }, { db: env.db })
  assert.equal(allowReady.ok, true, JSON.stringify(allowReady))

  // Sensitive todo cannot launch on server-bot
  const sensLaunch = await mcpCall('agent_send', { todo_id: 'td_sec1', agent: 'bot-s', device: devId })
  assert.equal(sensLaunch.ok, false)
  assert.equal(sensLaunch.code, 'E_FORBIDDEN')

  // Launch normal todo on local CLI agent-a
  let openedTodoSess = ''
  handlers['node.lease.acquire'] = (p) => ({ lease: { leaseId: 'ls1', deviceId: devId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() } })
  handlers['node.lease.release'] = () => ({ released: true })
  handlers['node.session.open'] = (p) => {
    openedTodoSess = p.sessionId
    return { session: { id: p.sessionId, agentId: p.agentId, title: p.title, state: 'idle', startedBy: 'chief', writes: p.writes, cwd: p.cwd } }
  }
  handlers['node.session.send'] = (p) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false })

  const launched = await mcpCall('agent_send', { todo_id: 'td_int1', agent: 'agent-a', device: devId, cwd: '/w/todo', request_id: 'tl-1' })
  assert.equal(launched.ok, true, JSON.stringify(launched))
  assert.equal(launched.session_id, openedTodoSess)
  assert.ok(launched.task_id)

  // Double launch refused with E_ALREADY_LAUNCHED
  const relaunch = await mcpCall('agent_send', { todo_id: 'td_int1', agent: 'agent-a', device: devId, cwd: '/w/todo', request_id: 'tl-2' })
  assert.equal(relaunch.ok, false)
  assert.equal(relaunch.code, 'E_ALREADY_LAUNCHED')

  // Agent marks review with result via native document edit (and unbinds active session)
  const afterLaunchDoc = (await env.http('GET', '/api/v1/docs/inbox/tasks')).body.doc
  const parsedRunning = parseTodos('inbox/tasks', afterLaunchDoc.body).find((t) => t.id === 'td_int1')
  assert.equal(parsedRunning?.state, 'running')
  assert.equal(parsedRunning?.activeSessionId, openedTodoSess)

  const reviewBody = afterLaunchDoc.body.replace(
    /^- \[ \] Write integration spec.*$/m,
    '- [ ] Write integration spec <!-- todo:td_int1 state=review result="Spec drafted and tested." -->',
  )
  const allowReview = await commit({
    session: agentSid,
    lang: 'zh',
    source: 'agent',
    description: 'agent marks review via native edit',
    writes: [{ path: 'inbox/tasks', body: reviewBody, base_revision: afterLaunchDoc.revision }],
  }, { db: env.db })
  assert.equal(allowReview.ok, true, JSON.stringify(allowReview))

  const afterReviewDoc = (await env.http('GET', '/api/v1/docs/inbox/tasks')).body.doc
  const parsedReview = parseTodos('inbox/tasks', afterReviewDoc.body).find((t) => t.id === 'td_int1')
  assert.equal(parsedReview?.state, 'review')
  assert.equal(parsedReview?.activeSessionId, undefined)
  assert.equal(parsedReview?.resultSummary, 'Spec drafted and tested.')

  // Human CAN mark the todo done via `- [x]`
  const humanDoneBody = afterReviewDoc.body.replace(
    '- [ ] Write integration spec <!-- todo:td_int1 state=review result="Spec drafted and tested." -->',
    '- [x] Write integration spec <!-- todo:td_int1 result="Spec drafted and tested." -->',
  )
  const allowHumanDone = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    description: 'human checks off todo',
    writes: [{ path: 'inbox/tasks', body: humanDoneBody, base_revision: afterReviewDoc.revision }],
  }, { db: env.db })
  assert.equal(allowHumanDone.ok, true, JSON.stringify(allowHumanDone))
})

test('Contract B5.1: concurrent attachment save() and purgeExpiredAttachments() never lose a live blob', async () => {
  const store = env.hub.attachments!
  const bytes = Buffer.from('concurrent-attachment-blob-payload-' + Date.now(), 'utf8')

  // Seed an expired row sharing the exact same sha256 so purge runs concurrently with new saves
  const expired = await store.save({ data: bytes, name: 'exp.txt', kind: 'file', mediaType: 'text/plain' })
  await env.db.query(`UPDATE attachments SET expires_at = 1 WHERE id = $1`, [expired.id])

  const saves = Array.from({ length: 5 }, (_, i) =>
    store.save({ data: bytes, name: `live-${i}.txt`, kind: 'file', mediaType: 'text/plain' }),
  )
  const [purged, ...saved] = await Promise.all([
    purgeExpiredAttachments(env.db, tmpDir, Date.now()),
    ...saves,
  ])
  assert.ok(purged >= 1)
  assert.equal(saved.length, 5)
  for (const s of saved) {
    assert.equal(store.blobExists(s.sha256), true, `blob for ${s.id} must exist on disk`)
  }
})

test('Regression: PUT /sources/:id/policy dailyCap=0 and dailyCap=1 genuinely cap candidate_write auto-apply', async () => {
  const srcSvc = new SourcesService(env.db)
  const { source } = await srcSvc.create({
    kind: 'wechat',
    name: 'Daily Cap Source',
    cloudAnalysis: true,
    monitoring: { mode: 'selected', targets: [{ id: 'g_cap', kind: 'group', label: 'CapGroup', enabled: true, note: '' }] },
  })

  const docRes = await env.http('POST', '/api/v1/docs/commit', {
    body: {
      session: 'ui',
      lang: 'zh',
      description: 'seed cap doc',
      writes: [{ path: 'knowledge/cap-test', body: '---\ntype: note\ncreated: 2026-11-28\n---\n# Cap Test\n\n## 记录\n', base_revision: 0 }],
    },
  })
  assert.equal(docRes.status, 200, JSON.stringify(docRes.body))

  // 1) Set preset='daily' with dailyCap=0 => must block all auto-apply
  const putZero = await env.http('PUT', `/api/v1/sources/${source.id}/policy`, {
    token: clientWriteToken,
    body: { preset: 'daily', dailyCap: 0 },
  })
  assert.equal(putZero.status, 200)
  assert.equal(putZero.body.policy.dailyCap, 0)

  const t0 = Date.now() - 20_000
  await srcSvc.ingest(source.id, {
    events: [
      { externalId: 'cap-e1', occurredAt: new Date(t0).toISOString(), kind: 'message', actor: 'A', conversation: 'CapGroup', text: 'Note one about cache TTL', subject: { id: 'g_cap', kind: 'group', label: 'CapGroup' } },
    ],
  })
  await buildWindows(env.db, { idleMinutes: 10 }, t0 + 3600_000)
  const win1 = await claimWindow(env.db, t0 + 3600_000)
  assert.ok(win1)

  const cw1 = await mcpCall('candidate_write', {
    window: win1!.id,
    candidates: [{
      kind: 'doc_patch',
      title: 'Cap note 0',
      confidence: 0.95,
      evidence: [{ sourceId: source.id, externalId: 'cap-e1', quote: 'Note one about cache TTL' }],
      target: { path: 'knowledge/cap-test', section: '## 记录', base_revision: 1 },
      patch: { op: 'append', text: '- Cap note 0' },
      why: 'test cap=0',
    }],
  }, env.cfg.AA_ADMIN_TOKEN as string)
  assert.equal(cw1.accepted, 1)
  assert.equal(cw1.auto_applied, 0, 'dailyCap=0 must block auto-apply')
  const candZero = await getCandidate(env.db, cw1.candidates[0].id)
  assert.equal(candZero?.status, 'pending')

  // 2) Set dailyCap=1 while keeping rules with stale rule.dailyCap=20 (mirrors Settings > Autonomy commitDailyCap)
  const putOne = await env.http('PUT', `/api/v1/sources/${source.id}/policy`, {
    token: clientWriteToken,
    body: {
      defaultLevel: 'approve',
      rules: [{ zone: 'knowledge', level: 'auto_append', threshold: 0.85, dailyCap: 20 }],
      dailyCap: 1,
    },
  })
  assert.equal(putOne.status, 200)
  assert.equal(putOne.body.policy.dailyCap, 1)

  const t1 = Date.now() - 5_000
  await srcSvc.ingest(source.id, {
    events: [
      { externalId: 'cap-e2', occurredAt: new Date(t1).toISOString(), kind: 'message', actor: 'A', conversation: 'CapGroup', text: 'Second note about SQLite WAL', subject: { id: 'g_cap', kind: 'group', label: 'CapGroup' } },
      { externalId: 'cap-e3', occurredAt: new Date(t1 + 500).toISOString(), kind: 'message', actor: 'A', conversation: 'CapGroup', text: 'Third note about index tuning', subject: { id: 'g_cap', kind: 'group', label: 'CapGroup' } },
    ],
  })
  await buildWindows(env.db, { idleMinutes: 10 }, t1 + 3600_000)
  const win2 = await claimWindow(env.db, t1 + 3600_000)
  assert.ok(win2)

  const cw2 = await mcpCall('candidate_write', {
    window: win2!.id,
    candidates: [
      {
        kind: 'doc_patch',
        title: 'Cap note 1A',
        confidence: 0.95,
        evidence: [{ sourceId: source.id, externalId: 'cap-e2', quote: 'Second note about SQLite WAL' }],
        target: { path: 'knowledge/cap-test', section: '## 记录', base_revision: 1 },
        patch: { op: 'append', text: '- Cap note 1A' },
        why: 'first under cap=1',
      },
      {
        kind: 'doc_patch',
        title: 'Cap note 1B',
        confidence: 0.95,
        evidence: [{ sourceId: source.id, externalId: 'cap-e3', quote: 'Third note about index tuning' }],
        target: { path: 'knowledge/cap-test', section: '## 记录', base_revision: 1 },
        patch: { op: 'append', text: '- Cap note 1B' },
        why: 'second blocked by cap=1',
      },
    ],
  }, env.cfg.AA_ADMIN_TOKEN as string)
  assert.equal(cw2.accepted, 2)
  assert.equal(cw2.auto_applied, 1, 'dailyCap=1 must allow only 1 auto-apply per day')
  const c1A = await getCandidate(env.db, cw2.candidates[0].id)
  const c1B = await getCandidate(env.db, cw2.candidates[1].id)
  assert.equal(c1A?.status, 'applied')
  assert.equal(c1B?.status, 'pending')
})

test('Regression: declined node.session.archive leaves confirmation pending with E_CONFLICT, and cross-session session_grep enforces per-agent tiers', async () => {
  assert.equal((await env.http('PUT', `/api/v1/devices/${devId}/chief-tier`, { body: { tier: 'read' } })).status, 200)
  assert.equal((await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-a/chief-tier`, { body: { tier: null } })).status, 200)
  assert.equal((await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-b/chief-tier`, { body: { tier: 'none' } })).status, 200)

  // 1) Archive confirmation when device returns { archived: false }
  assert.equal((await env.http('PUT', `/api/v1/devices/${devId}/agents/agent-a/chief-tier`, { body: { tier: 'act' } })).status, 200)
  handlers['node.session.archive'] = () => ({ archived: false })
  await dev.upsertSession('ses_arch_decline', { agentId: 'agent-a', title: 'Decline Archive', state: 'idle', startedBy: 'you', privacy: 'normal' })
  const reqArch = await mcpCall('session_archive', { session: 'ses_arch_decline', reason: 'cleanup' })
  assert.equal(reqArch.confirmation_required, true)

  const decDecline = await env.http('POST', `/api/v1/session-confirmations/${reqArch.confirmation_id}/decide`, {
    token: clientWriteToken,
    body: { action: 'approve' },
  })
  assert.equal(decDecline.status, 409)
  assert.equal(decDecline.body.error.code, 'E_CONFLICT')

  const stillPending = await env.http('GET', '/api/v1/session-confirmations?status=pending', { token: clientReadToken })
  assert.ok(stillPending.body.confirmations.some((c: any) => c.id === reqArch.confirmation_id && c.status === 'pending'))

  // 2) Cross-session session_grep must exclude agent-b (tier='none') even though device default tier is 'read'
  await dev.upsertSession('ses_grep_a', { agentId: 'agent-a', title: 'Grep Allowed', state: 'idle', privacy: 'normal' })
  await dev.upsertSession('ses_grep_b', { agentId: 'agent-b', title: 'Grep Blocked', state: 'idle', privacy: 'normal' })
  let seq = 1
  const marker = 'PER_AGENT_GREP_TOKEN_9471'
  await dev.append('ses_grep_a', [
    ev('ses_grep_a', 'user_message', seq++, { input: `check ${marker} on agent-a`, evidence: 'acknowledged', receivedAt: Date.now() }, 0, 'se'),
    ev('ses_grep_a', 'turn_started', seq++, { receivedAt: Date.now() }, 0, 'se'),
    ev('ses_grep_a', 'text_delta', seq++, { text: `reply ${marker} from agent-a`, messageId: 'm_ga', receivedAt: Date.now() }, 0, 'se'),
    ev('ses_grep_a', 'turn_ended', seq++, { outcome: { kind: 'completed' }, turn: 0, receivedAt: Date.now() }, 0, 'se'),
  ])
  await dev.append('ses_grep_b', [
    ev('ses_grep_b', 'user_message', seq++, { input: `secret ${marker} on agent-b`, evidence: 'acknowledged', receivedAt: Date.now() }, 0, 'se'),
    ev('ses_grep_b', 'turn_started', seq++, { receivedAt: Date.now() }, 0, 'se'),
    ev('ses_grep_b', 'text_delta', seq++, { text: `reply ${marker} from agent-b`, messageId: 'm_gb', receivedAt: Date.now() }, 0, 'se'),
    ev('ses_grep_b', 'turn_ended', seq++, { outcome: { kind: 'completed' }, turn: 0, receivedAt: Date.now() }, 0, 'se'),
  ])

  const grepRes = await mcpCall('session_grep', { pattern: marker, scope: 'messages' })
  assert.equal(grepRes.ok, true, JSON.stringify(grepRes))
  const hitSessions = new Set((grepRes.matches as Array<{ session_id: string }>).map((m) => m.session_id))
  assert.ok(hitSessions.has('ses_grep_a'), 'agent-a session should be searchable')
  assert.ok(!hitSessions.has('ses_grep_b'), 'agent-b (tier=none override) must be excluded from cross-session session_grep')
})
