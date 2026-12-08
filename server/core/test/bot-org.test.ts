/**
 * End-to-end Bot identity, organization hierarchy (`bots/org.md`), self-maintained nameplates (`bots/<id>/profile.md`),
 * per-Bot long-term memory (`bots/<id>/memory.md`, including Chief's `bots/chief/memory.md`), and Chief vs. subordinate
 * routing & MCP tool isolation tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'
import { deliverReceipts } from '../src/chief/receipts.ts'

const decl = (id: string, kind: string, name?: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind,
  ...(name ? { name } : {}),
})

const botDecl = (id: string, name: string) => ({
  ...decl(id, 'server-bot', name),
  engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

async function setupBotHost(env: Env, opts: { deviceName?: string; extraAgents?: any[] } = {}) {
  const pair = await env.pairDevice(opts.deviceName ?? 'chief-host')
  const device = new TestDevice(env, pair.token, opts.deviceName ?? 'chief-host')
  device.agents = [decl('chief', 'super', 'Anywhere'), decl('cli-worker', 'cli', 'Claude CLI'), ...(opts.extraAgents ?? [])]
  let seq = 0
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: any[] = []
  device.handlers.set('node.bot.create', (p: any) => {
    seq += 1
    const id = `bot_${seq}`
    const a = botDecl(id, p.name)
    device.agents = [...(device.agents ?? []), a]
    return { agent: a }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    device.agents = (device.agents ?? []).filter((a: any) => a.id !== p.agentId)
    return { deleted: true }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  await device.connect()
  return { device, deviceId: pair.deviceId, sessions, sends }
}

async function mcpList(env: Env, opts: { token?: string; headers?: Record<string, string> } = {}): Promise<string[]> {
  const res = await env.http('POST', '/api/v1/mcp', {
    ...(opts.token !== undefined ? { token: opts.token } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return (res.body.result.tools as Array<{ name: string }>).map((t) => t.name)
}

async function mcpCall(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  opts: { token?: string; headers?: Record<string, string> } = {},
) {
  const res = await env.http('POST', '/api/v1/mcp', {
    ...(opts.token !== undefined ? { token: opts.token } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body.result.structuredContent as Record<string, any> & { ok: boolean; code?: string; message?: string }
}

test('BotOrgService seeds bots/org, bots/AGENTS.md, bots/chief/memory (NO chief nameplate), and per-bot profile + memory; vault overview includes team summary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-botorg-seed-'))
  const vaultDir = join(root, 'vault')
  await mkdir(vaultDir, { recursive: true })
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') })
  const host = await setupBotHost(env)
  try {
    // 1. On boot with a Vault: bots/AGENTS.md, bots/org.md, bots/chief/memory.md exist — Chief has NO profile.md!
    assert.equal(existsSync(join(vaultDir, 'bots', 'AGENTS.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', 'org.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', 'chief', 'memory.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', 'chief', 'profile.md')), false, 'Chief must NOT have a nameplate')

    // 2. Create two custom bots via REST -> both default to reporting to `chief`, each gets profile.md + memory.md
    const c1 = await env.http('POST', '/api/v1/bots', { body: { name: '科研组长', role: '统筹文献与实验分析' } })
    assert.equal(c1.status, 201, JSON.stringify(c1.body))
    const leadId = c1.body.agent.id as string
    const c2 = await env.http('POST', '/api/v1/bots', { body: { name: '论文精读助手', role: '精读论文并整理笔记' } })
    assert.equal(c2.status, 201, JSON.stringify(c2.body))
    const readerId = c2.body.agent.id as string

    assert.equal(existsSync(join(vaultDir, 'bots', leadId, 'profile.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', leadId, 'memory.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', readerId, 'profile.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', readerId, 'memory.md')), true)

    // 3. Provision built-in monitor & reporter bots -> both registered under `chief` with profile.md + memory.md
    const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_monitor' } })
    assert.equal(monProv.status, 200)
    const repProv = await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'bot_reporter' } })
    assert.equal(repProv.status, 200)

    assert.equal(existsSync(join(vaultDir, 'bots', 'bot_monitor', 'profile.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', 'bot_monitor', 'memory.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', 'bot_reporter', 'profile.md')), true)
    assert.equal(existsSync(join(vaultDir, 'bots', 'bot_reporter', 'memory.md')), true)

    // 4. GET /api/v1/chief/bot-org reflects all members reporting to chief by default
    const snapRes = await env.http('GET', '/api/v1/chief/bot-org')
    assert.equal(snapRes.status, 200, JSON.stringify(snapRes.body))
    assert.equal(snapRes.body.orgDocPath, 'bots/org')
    assert.equal(snapRes.body.chief.id, 'chief')
    assert.equal(snapRes.body.chief.memoryPath, 'bots/chief/memory')
    const leadMember = snapRes.body.members.find((m: any) => m.id === leadId)
    const readerMember = snapRes.body.members.find((m: any) => m.id === readerId)
    assert.equal(leadMember?.reportsTo, 'chief')
    assert.equal(readerMember?.reportsTo, 'chief')

    // 5. Self-maintained nameplate edit via native file tool (`core.vault.observe` with guide receipts) -> reflected in Chief's Vault Overview!
    const readerProfilePath = join(vaultDir, 'bots', readerId, 'profile.md')
    const origProfile = await readFile(readerProfilePath, 'utf8')
    const updatedProfile = origProfile.replace(/summary: .*/, 'summary: 专注 NeurIPS / ICML 论文精读与方法对比')
    const botsGuide = await readFile(join(vaultDir, 'bots', 'AGENTS.md'), 'utf8')
    const obsProf = await host.device.rpc('core.vault.observe', {
      sessionId: c2.body.session.id,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: `bots/${readerId}/profile`, body: updatedProfile }],
    })
    assert.equal(obsProf.accepted, 1, JSON.stringify(obsProf))

    const ovRes = await env.http('GET', '/api/v1/chief/vault-overview')
    assert.equal(ovRes.status, 200)
    assert.ok(ovRes.body.text.includes('Bot 团队与组织架构（配置：bots/org.md'), ovRes.body.text)
    assert.ok(ovRes.body.text.includes('专注 NeurIPS / ICML 论文精读与方法对比'), ovRes.body.text)
    assert.ok(!ovRes.body.text.includes('bots/chief/profile'), 'Chief nameplate must not appear in overview')
    assert.ok(!ovRes.body.text.includes('bot_monitor'), 'Built-in 信息源Bot must not appear in Chief interactive team overview')
    assert.ok(!ovRes.body.text.includes('bot_reporter'), 'Built-in 简报Bot must not appear in Chief interactive team overview')

    // 6. Native file edit to `bots/org.md` by a subordinate bot session MUST be rejected (E_CORE_LOCKED),
    //    while Chief / human commit updates readerId -> leadId cleanly!
    const orgFile = join(vaultDir, 'bots', 'org.md')
    const orgBefore = await readFile(orgFile, 'utf8')
    const orgEdited = orgBefore.replace(
      new RegExp(`(- \`${readerId}\`[^\\n]*reports_to=)chief`),
      `$1${leadId}`,
    )
    assert.notEqual(orgEdited, orgBefore, 'expected readerId row in bots/org.md')
    const deniedSubOrg = await host.device.rpc('core.vault.observe', {
      sessionId: c1.body.session.id,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: 'bots/org', body: orgEdited }],
    })
    assert.equal(deniedSubOrg.accepted, 0, JSON.stringify(deniedSubOrg))
    assert.equal(deniedSubOrg.results?.[0]?.code, 'E_CORE_LOCKED')

    const humanOrgCommit = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'bots/org', body: orgEdited }] },
    })
    assert.equal(humanOrgCommit.status, 200, JSON.stringify(humanOrgCommit.body))

    const snap2 = await env.http('GET', '/api/v1/chief/bot-org')
    assert.equal(snap2.body.members.find((m: any) => m.id === readerId)?.reportsTo, leadId)
    assert.deepEqual(snap2.body.members.find((m: any) => m.id === leadId)?.subordinates, [readerId])

    // 7. Re-running ensureBot / reconcile preserves the manual nameplate & reports_to edits (never overwrites!)
    await env.core.botOrg.reconcileFromRuntime({ createIfMissing: true })
    assert.equal(await env.core.botOrg.resolveSupervisor(readerId), leadId)
    const profileAfterReconcile = await env.http('GET', `/api/v1/docs/bots/${readerId}/profile`)
    assert.equal(profileAfterReconcile.status, 200)
    assert.ok(String(profileAfterReconcile.body.doc.body).includes('专注 NeurIPS / ICML 论文精读与方法对比'))

    // 8. Deleting supervisor leadId automatically falls readerId's reports_to back to `chief`
    const delRes = await env.http('DELETE', `/api/v1/bots/${leadId}`)
    assert.equal(delRes.status, 200, JSON.stringify(delRes.body))
    assert.equal(await env.core.botOrg.resolveSupervisor(readerId), 'chief')
  } finally {
    host.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Custom subordinate Bot MCP isolation, org-chart notify/escalation routing, and agent_send receipt ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-botorg-route-'))
  const vaultDir = join(root, 'vault')
  await mkdir(vaultDir, { recursive: true })
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data') })
  const host = await setupBotHost(env)
  try {
    // Mint a Chief agent token (the same bearer token host.mjs shares with `x-anywhere-bot-id` for custom bots)
    const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPaired = await env.auth.pair({
      protocolVersions: ['1.0'],
      pairingCode: chiefCode.pairingCode,
      device: { id: 'chief-host-tok', name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    }, '127.0.0.1')
    const chiefTok = chiefPaired.deviceToken

    // Create two custom bots: leadBot and subBot
    const rLead = await env.http('POST', '/api/v1/bots', { body: { name: '研发总监Bot', role: '研发统筹' } })
    assert.equal(rLead.status, 201)
    const leadId = rLead.body.agent.id as string
    const leadSessId = rLead.body.session.id as string

    const rSub = await env.http('POST', '/api/v1/bots', { body: { name: '后端助理Bot', role: '后端排查' } })
    assert.equal(rSub.status, 201)
    const subId = rSub.body.agent.id as string
    const subSessId = rSub.body.session.id as string

    // Create a Managed Project (its Project Bot defaults to reporting to Chief)
    const prjRes = await env.http('POST', '/api/v1/projects', {
      body: { name: 'Alpha', slug: 'alpha', deviceId: host.deviceId, rootPath: '/work/alpha' },
    })
    assert.equal(prjRes.status, 201, JSON.stringify(prjRes.body))
    const projectId = prjRes.body.project.id as string
    const enableRes = await env.http('POST', `/api/v1/projects/${projectId}/bot`, {
      body: { enabled: true, doc_mode: 'none' },
    })
    assert.equal(enableRes.status, 200, JSON.stringify(enableRes.body))
    const pbotId = enableRes.body.project.botAgentId as string
    assert.ok(pbotId)
    const pbotProv = await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: pbotId, projectId } })
    assert.equal(pbotProv.status, 200)
    const pbotTok = pbotProv.body.token as string

    // Provision dedicated per-bot tokens via POST /api/v1/chief/custom-bot (never reuse Chief token + spoofed header)
    const subProv = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: subId } })
    assert.equal(subProv.status, 200, JSON.stringify(subProv.body))
    const subTok = subProv.body.token as string
    const leadProv = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: leadId } })
    assert.equal(leadProv.status, 200, JSON.stringify(leadProv.body))
    const leadTok = leadProv.body.token as string

    // Spoofing x-anywhere-bot-id on Chief's token is rejected with 403 E_FORBIDDEN
    const spoofRes = await env.http('POST', '/api/v1/mcp', {
      token: chiefTok,
      headers: { 'x-anywhere-bot-id': subId },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    })
    assert.equal(spoofRes.status, 403, JSON.stringify(spoofRes.body))

    // 1. Custom subordinate Bot tools/list MUST hide Chief-only governance tools AND project_dispatch (not its supervisor yet)
    const subTools = await mcpList(env, { token: subTok })
    assert.equal(subTools.length, 11, `expected 11 default custom bot tools, got ${JSON.stringify(subTools)}`)
    for (const forbidden of ['chief_board', 'candidates_pending', 'candidate_resolve', 'pack', 'reminder', 'project_dispatch']) {
      assert.equal(subTools.includes(forbidden), false, `subordinate bot must not see ${forbidden}`)
    }
    assert.equal(subTools.includes('notify_anywhere'), true)
    assert.equal(subTools.includes('agent_send'), true)

    // Direct tools/call on Chief-only tool from custom subordinate bot MUST be rejected with E_FORBIDDEN
    const deniedBoard = await mcpCall(env, 'chief_board', {}, { token: subTok })
    assert.equal(deniedBoard.ok, false)
    assert.equal(deniedBoard.code, 'E_FORBIDDEN')

    // Meanwhile Chief itself still sees chief_board & project_dispatch
    const chiefTools = await mcpList(env, { token: chiefTok })
    assert.equal(chiefTools.includes('chief_board'), true)
    assert.equal(chiefTools.includes('project_dispatch'), true)

    // 2. Default routing: subBot notify_anywhere goes to built-in Chief (chief_notices, attributed to subId!)
    const n1 = await mcpCall(env, 'notify_anywhere', { kind: 'note', subject: '日常进展', text: '默认向总管汇报' }, {
      token: subTok,
    })
    assert.equal(n1.ok, true, JSON.stringify(n1))
    assert.equal(n1.routed_to, 'chief')
    const notices1 = await env.db.query<{ from_agent: string; text: string }>(`SELECT from_agent, text FROM chief_notices ORDER BY created_at DESC LIMIT 1`)
    assert.equal(notices1.rows[0]?.from_agent, subId, 'notify_anywhere must attribute custom bot id, not anywhere')

    // Default routing: Project Bot project_escalate wakes built-in Chief (target_agent_id IS NULL)
    const esc1 = await mcpCall(env, 'project_escalate', { subject: '跨项目支持', summary: '需要跨项目支持', kind: 'blocker' }, { token: pbotTok })
    assert.equal(esc1.ok, true, JSON.stringify(esc1))
    const escWakes1 = await env.db.query<{ kind: string; target_agent_id: string | null }>(
      `SELECT kind, target_agent_id FROM chief_wakes WHERE kind = 'project_escalation' ORDER BY id DESC LIMIT 1`,
    )
    assert.equal(escWakes1.rows[0]?.target_agent_id, null, 'default project_escalate must target built-in Chief')

    // 3. Subordinate bot CANNOT self-promote via `bots/org.md`; human/Chief edit updates org so subBot & pbotId report to leadId!
    const orgFile = join(vaultDir, 'bots', 'org.md')
    let orgMd = await readFile(orgFile, 'utf8')
    orgMd = orgMd.replace(new RegExp(`(- \`${subId}\`[^\\n]*reports_to=)chief`), `$1${leadId}`)
    orgMd = orgMd.replace(new RegExp(`(- \`${pbotId}\`[^\\n]*reports_to=)chief`), `$1${leadId}`)
    const botsGuide = await readFile(join(vaultDir, 'bots', 'AGENTS.md'), 'utf8')
    const deniedOrg = await host.device.rpc('core.vault.observe', {
      sessionId: leadSessId,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: 'bots/org', body: orgMd }],
    })
    assert.equal(deniedOrg.accepted, 0, JSON.stringify(deniedOrg))
    assert.equal(deniedOrg.results?.[0]?.code, 'E_CORE_LOCKED')

    const orgCommit = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'bots/org', body: orgMd }] },
    })
    assert.equal(orgCommit.status, 200, JSON.stringify(orgCommit.body))

    // Now leadId supervises Alpha's Project Bot, so leadId gains `project_dispatch` while still NOT seeing `chief_board`!
    const leadTools = await mcpList(env, { token: leadTok })
    assert.equal(leadTools.includes('project_dispatch'), true, 'supervisor of a Project Bot should see project_dispatch')
    assert.equal(leadTools.includes('chief_board'), false, 'custom supervisor must still never see chief_board')

    // Now subBot notify_anywhere routes a `bot_notice` wake directly to leadId (not Chief!)
    const n2 = await mcpCall(env, 'notify_anywhere', { kind: 'blocker', subject: '研发同步', text: '向研发总监汇报进展' }, {
      token: subTok,
    })
    assert.equal(n2.ok, true, JSON.stringify(n2))
    assert.equal(n2.routed_to, leadId)
    const botNoticeWake = await env.db.query<{ kind: string; target_agent_id: string | null }>(
      `SELECT kind, target_agent_id FROM chief_wakes WHERE kind = 'bot_notice' ORDER BY id DESC LIMIT 1`,
    )
    assert.equal(botNoticeWake.rows[0]?.target_agent_id, leadId)

    // Now Project Bot project_escalate routes directly to leadId (target_agent_id = leadId)!
    const esc2 = await mcpCall(env, 'project_escalate', { subject: '阻塞升级', summary: '向研发总监升级阻塞', kind: 'blocker' }, { token: pbotTok })
    assert.equal(esc2.ok, true, JSON.stringify(esc2))
    const escWakes2 = await env.db.query<{ kind: string; target_agent_id: string | null }>(
      `SELECT kind, target_agent_id FROM chief_wakes WHERE kind = 'project_escalation' ORDER BY id DESC LIMIT 1`,
    )
    assert.equal(escWakes2.rows[0]?.target_agent_id, leadId)

    // 4. Legacy task_create MCP tool stays removed (tasks managed via Vault todos / review_request)
    const tc = await mcpCall(env, 'task_create', { title: '排查 API 延迟', goal: '定位慢查询' }, {
      token: subTok,
    })
    assert.equal(tc.ok, false)
    assert.equal(tc.code, 'E_UNSUPPORTED_METHOD')

    // 5. Custom bot `agent_send` defaults `reply_to='bot'` + `from_session = subSessId` so completion receipt wakes subBot, NOT Chief!
    const sendRes = await mcpCall(env, 'agent_send', {
      agent: 'cli-worker',
      device: host.deviceId,
      session: 'new',
      cwd: '/tmp',
      message: '检查一下健康状态',
      request_id: 'rq-sub-send-1',
    }, {
      token: subTok,
    })
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes))
    const childSessId = (sendRes.session_id ?? sendRes.sessionId ?? sendRes.session?.id) as string
    assert.ok(childSessId, JSON.stringify(sendRes))
    const dRow = await env.db.query<{ reply_to: string; from_session: string | null }>(
      `SELECT reply_to, from_session FROM agent_dispatch_receipts WHERE request_id = 'rq-sub-send-1'`,
    )
    assert.equal(dRow.rows[0]?.reply_to, 'bot')
    assert.equal(dRow.rows[0]?.from_session, subSessId)

    // Complete the dispatched turn on cli-worker -> receipt wake targets `subId` (NEVER null/Chief, NEVER leadId)
    await env.db.query(
      `UPDATE agent_dispatch_receipts
       SET completed_at = $1, completion = $2::jsonb
       WHERE request_id = 'rq-sub-send-1'`,
      [Date.now(), JSON.stringify({ sessionId: childSessId, turn: 1, outcome: 'ok', querySummary: '检查健康状态', replySummary: '健康状态正常', endedAt: Date.now(), agentId: 'cli-worker', deviceId: host.deviceId })],
    )
    const delivered = await deliverReceipts(env.hub, env.core.chief.events)
    assert.equal(delivered, 1)
    let receiptWakeTarget: string | null | undefined
    await waitFor(async () => {
      const r = await env.db.query<{ kind: string; target_agent_id: string | null }>(
        `SELECT kind, target_agent_id FROM chief_wakes WHERE kind = 'turn_done' ORDER BY id DESC LIMIT 1`,
      )
      if (r.rows.length === 0) return false
      receiptWakeTarget = r.rows[0]!.target_agent_id
      return true
    })
    assert.equal(receiptWakeTarget, subId)
    assert.ok(leadSessId)
  } finally {
    host.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
