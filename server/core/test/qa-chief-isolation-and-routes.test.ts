/**
 * Deep adversarial & integration regression tests for Chief routes, sub-bot isolation,
 * privacy masking, Project Bot autonomy boundaries, Custom Subordinate Bot escalation guards,
 * and Project/BotOrg consistency.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, ev, waitFor, ADMIN, type Env } from './helpers.ts'

const TMP_ROOT = join(tmpdir(), 'aa-qa-chief')

let dir = ''
let env: Env

async function callMcp(token: string, name: string, args: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<any> {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    headers: extraHeaders,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, `MCP HTTP ${r.status}: ${JSON.stringify(r.body)}`)
  if (r.body?.result?.structuredContent !== undefined) return r.body.result.structuredContent
  const text = r.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', `Expected MCP JSON text payload, got: ${JSON.stringify(r.body)}`)
  return JSON.parse(text)
}

before(async () => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(join(TMP_ROOT, 'iso-routes-'))
  env = await makeEnv({
    AA_DATA_DIR: join(dir, 'data'),
    AA_VAULT: join(dir, 'vault'),
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
    AA_REPORT_WORKER_SESSIONS: 'false',
    AA_MONITOR_AGENT_ID: 'auto',
    AA_REPORTER_AGENT_ID: 'auto',
  }, { llmFetch: async () => new Response('{}', { status: 500 }) })
})

after(async () => {
  await env.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
  await stopShared()
})

test('1. sub-bot tokens (monitor & reporter) are blocked from all Chief-only HTTP endpoints including runtime-model apiKey', async () => {
  const saved = await env.http('PUT', '/api/v1/server/chief-model', {
    body: {
      protocol: 'openai',
      wireApi: 'openai-responses',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-super-secret-chief-key-9999',
      primaryModel: 'gpt-5-mini',
      models: ['gpt-5-mini'],
    },
  })
  assert.equal(saved.status, 200, `PUT /api/v1/server/chief-model failed: ${JSON.stringify(saved.body)}`)

  const adminModel = await env.http('GET', '/api/v1/chief/runtime-model')
  assert.equal(adminModel.status, 200)
  assert.equal(adminModel.body.apiKey, 'sk-super-secret-chief-key-9999')

  const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_mon_iso' } })
  assert.equal(monProv.status, 200)
  const monToken = monProv.body.token as string

  const repProv = await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'bot_rep_iso' } })
  assert.equal(repProv.status, 200)
  const repToken = repProv.body.token as string

  for (const [label, tok] of [['monitor', monToken], ['reporter', repToken]] as const) {
    const rm = await env.http('GET', '/api/v1/chief/runtime-model', { token: tok })
    assert.equal(rm.status, 403, `${label} token must NOT read /api/v1/chief/runtime-model (apiKey leak!)`)
    assert.equal(JSON.stringify(rm.body).includes('sk-super-secret-chief-key-9999'), false)

    const dd = await env.http('POST', '/api/v1/daily-digest/run', { token: tok, body: {} })
    assert.equal(dd.status, 403, `${label} token must NOT trigger /api/v1/daily-digest/run`)

    const brd = await env.http('GET', '/api/v1/chief/board', { token: tok })
    assert.equal(brd.status, 403, `${label} token must NOT read /api/v1/chief/board`)

    const vo = await env.http('GET', '/api/v1/chief/vault-overview', { token: tok })
    assert.equal(vo.status, 403, `${label} token must NOT read /api/v1/chief/vault-overview`)

    const evs = await env.http('GET', '/api/v1/chief/events?wait=false', { token: tok })
    assert.equal(evs.status, 403, `${label} token must NOT read /api/v1/chief/events`)
  }
})

test('2. monitor-bot / reporter-bot provisioning refuses reserved chief, cross-role, and active Project Bot agentIds', async () => {
  const devPair = await env.pairDevice('host-prov', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'host-prov')
  dev.agents = [
    { id: 'claude_prov', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_proj_alpha', kind: 'server-bot', name: 'Alpha管家', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  await dev.connect()
  try {
    await dev.upsertSession('ses_pbot_alpha', { agentId: 'bot_proj_alpha', title: 'Alpha Bot' })
    const prj = await env.http('POST', '/api/v1/projects', {
      body: { name: 'AlphaProv', deviceId: devPair.deviceId, rootPath: '/work/alpha-prov', enableBot: false },
    })
    assert.equal(prj.status, 201)
    await env.db.query(
      `UPDATE projects SET bot_agent_id='bot_proj_alpha', bot_device_id=$2, bot_session_id='ses_pbot_alpha' WHERE id=$1`,
      [prj.body.project.id, devPair.deviceId],
    )
    const pbProv = await env.http('POST', '/api/v1/chief/project-bot', {
      body: { agentId: 'bot_proj_alpha', projectId: prj.body.project.id },
    })
    assert.equal(pbProv.status, 200)

    assert.equal((await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'chief' } })).status, 403, 'monitor-bot must reject chief')
    assert.equal((await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'chief' } })).status, 403, 'reporter-bot must reject chief')
    assert.equal((await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'ag_reporter' } })).status, 403, 'monitor-bot must reject ag_reporter')
    assert.equal((await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'ag_monitor' } })).status, 403, 'reporter-bot must reject ag_monitor')
    assert.equal((await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_proj_alpha' } })).status, 409, 'monitor-bot must reject active project bot')
    assert.equal((await env.http('POST', '/api/v1/chief/reporter-bot', { body: { agentId: 'bot_proj_alpha' } })).status, 409, 'reporter-bot must reject active project bot')

    const policies = (await env.db.query<{ tool: string }>(
      `SELECT tool FROM agent_tool_policies WHERE agent_id='bot_proj_alpha' AND allowed=true`,
    )).rows.map((x) => x.tool)
    assert.ok(policies.includes('project_board'), 'Project Bot tool policy must remain intact')
    assert.equal(policies.includes('candidate_write'), false, 'Project Bot must not receive monitor tools')
  } finally {
    dev.close()
  }
})

test('3. worker session approval_waiting never leaks into Chief events, and dynamic built-in monitor/reporter bots stay isolated', async () => {
  const devPair = await env.pairDevice('bot-host-iso', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'bot-host-iso')
  dev.agents = [
    { id: 'claude_iso', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_dyn_mon_42', kind: 'server-bot', name: '信息源Bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_dyn_rep_42', kind: 'server-bot', name: '简报Bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  await dev.connect()
  try {
    await dev.upsertSession('ses_mon_worker', { agentId: 'bot_dyn_mon_42', title: 'Window 99', worker: true, state: 'running' })
    await dev.append('ses_mon_worker', [
      ev('ses_mon_worker', 'app_request', 1, { requestId: 'rq_w1', type: 'approval', requestKind: 'approval', action: 'run' }),
    ])
    await env.core.chief.idle()
    const chiefEvs = await env.http('GET', '/api/v1/chief/events?wait=false')
    assert.equal(chiefEvs.status, 200)
    const leakedApproval = (chiefEvs.body.events as any[]).find((e) => e.kind === 'approval_waiting' && e.sessionId === 'ses_mon_worker')
    assert.equal(leakedApproval, undefined, 'worker session must never emit approval_waiting into chief.events')

    await dev.upsertSession('ses_dyn_rep_internal', { agentId: 'bot_dyn_rep_42', title: 'Internal Briefing Secret', worker: false, state: 'idle' })
    await dev.append('ses_dyn_rep_internal', [
      ev('ses_dyn_rep_internal', 'user_message', 1, { input: 'internal briefing prompt', evidence: 'acknowledged' }),
      ev('ses_dyn_rep_internal', 'turn_started', 2),
      ev('ses_dyn_rep_internal', 'text_delta', 3, { text: 'BRIEFING_INTERNAL_TOKEN_XYZ' }),
      ev('ses_dyn_rep_internal', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await dev.upsertSession('ses_user_normal', { agentId: 'claude_iso', title: 'Regular User Chat', worker: false, state: 'idle' })
    await dev.append('ses_user_normal', [
      ev('ses_user_normal', 'user_message', 1, { input: 'check API docs', evidence: 'acknowledged' }),
      ev('ses_user_normal', 'turn_started', 2),
      ev('ses_user_normal', 'text_delta', 3, { text: 'API docs checked' }),
      ev('ses_user_normal', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.idle()

    const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', { body: { agentId: 'bot_dyn_mon_42' } })
    assert.equal(monProv.status, 200)
    const monToken = monProv.body.token as string

    const outline = await callMcp(monToken, 'session_outline', { session: 'ses_dyn_rep_internal' })
    assert.equal(outline.ok, false, 'Monitor Bot must NOT outline dynamically-named Reporter Bot session')
    assert.equal(outline.code, 'E_FORBIDDEN')

    const listAll = await callMcp(monToken, 'session_list', { limit: 20 })
    assert.equal(listAll.ok, true)
    const listIds = ((listAll.items ?? listAll.sessions ?? []) as any[]).map((x) => x.head?.session_id ?? x.id)
    assert.equal(listIds.includes('ses_dyn_rep_internal'), false, 'Dynamic Reporter Bot session must not appear in Monitor session_list')
    assert.equal(listIds.includes('ses_mon_worker'), false, 'Worker session must not appear in Monitor session_list')
    assert.equal(listIds.includes('ses_user_normal'), true, 'Normal user session should still be visible')

    const { buildMonitorSessionContext } = await import('../src/chief/board.ts')
    const monCtx = await buildMonitorSessionContext(env.db, { monitorAgentId: 'auto', reporterAgentId: 'auto' })
    assert.equal(monCtx.includes('Internal Briefing Secret'), false, 'buildMonitorSessionContext must exclude dynamically-named 简报Bot')
    assert.equal(monCtx.includes('ses_dyn_rep_internal'), false, 'buildMonitorSessionContext must not include dynamic 简报Bot session id')
    assert.equal(monCtx.includes('ses_user_normal'), true, 'normal user session must still appear in buildMonitorSessionContext')
  } finally {
    dev.close()
  }
})

test('4. privacy masking hides private & sensitive titles in all session_list paths AND hides post-completion privacy flip on Chief board', async () => {
  const devPair = await env.pairDevice('priv-dev', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'priv-dev')
  dev.agents = [
    { id: 'claude_priv', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  await dev.connect()
  try {
    const prj = await env.http('POST', '/api/v1/projects', {
      body: { name: 'PrivProj', deviceId: devPair.deviceId, rootPath: '/work/priv', enableBot: false },
    })
    assert.equal(prj.status, 201)
    const projectId = prj.body.project.id as string

    await dev.upsertSession('ses_priv_a', { agentId: 'claude_priv', cwd: '/work/priv', title: 'TOP_SECRET_PRIVATE_TITLE', privacy: 'private' })
    await dev.upsertSession('ses_sens_a', { agentId: 'claude_priv', cwd: '/work/priv', title: 'TOP_SECRET_SENSITIVE_TITLE', privacy: 'sensitive' })
    await dev.upsertSession('ses_flip_a', { agentId: 'claude_priv', cwd: '/work/other', title: 'Flip Session', privacy: 'normal' })
    await env.db.query(`UPDATE sessions SET project_id=$1 WHERE id IN ('ses_priv_a','ses_sens_a')`, [projectId])
    await env.core.chief.idle()

    // 1) session_list({ device }) -> agentDigest L1_index must mask private & sensitive titles
    const l1 = await callMcp(ADMIN, 'session_list', { device: devPair.deviceId, limit: 20 })
    assert.equal(l1.ok, true)
    const l1Priv = (l1.items as any[]).find((x) => x.head.session_id === 'ses_priv_a')
    const l1Sens = (l1.items as any[]).find((x) => x.head.session_id === 'ses_sens_a')
    assert.ok(l1Priv, 'private session present in metadata index')
    assert.equal(l1Priv.head.title, '', 'agentDigest L1_index must mask private title')
    assert.ok(l1Sens, 'sensitive session present in metadata index')
    assert.equal(l1Sens.head.title, '', 'agentDigest L1_index must mask sensitive title')

    // 2) session_list({ session }) -> agentDigest L2_session must mask private & sensitive titles
    const l2Priv = await callMcp(ADMIN, 'session_list', { session: 'ses_priv_a' })
    assert.equal(l2Priv.ok, true)
    assert.equal(l2Priv.items[0].head.title, '', 'agentDigest L2_session must mask private title')
    const l2Sens = await callMcp(ADMIN, 'session_list', { session: 'ses_sens_a' })
    assert.equal(l2Sens.ok, true)
    assert.equal(l2Sens.items[0].head.title, '', 'agentDigest L2_session must mask sensitive title')

    // 3) session_list({ agent }) -> agentSessions must mask both private & sensitive titles
    const byAg = await callMcp(ADMIN, 'session_list', { agent: 'claude_priv', limit: 20 })
    assert.equal(byAg.ok, true)
    assert.equal((byAg.sessions as any[]).find((s) => s.id === 'ses_priv_a')?.title, '')
    assert.equal((byAg.sessions as any[]).find((s) => s.id === 'ses_sens_a')?.title, '')

    // 4) session_list({ project }) -> projectSessionsCall must mask both private & sensitive titles
    const byPrj = await callMcp(ADMIN, 'session_list', { project: projectId, limit: 20 })
    assert.equal(byPrj.ok, true)
    assert.equal((byPrj.sessions as any[]).find((s) => s.id === 'ses_priv_a')?.title, '')
    assert.equal((byPrj.sessions as any[]).find((s) => s.id === 'ses_sens_a')?.title, '')

    // 5) Post-completion privacy flip on Chief board
    await env.db.query(
      `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, reply_to, agent_id, device_id, intent_id, created_at, completed_at, completion)
       VALUES ('chief', 'req_flip_1', 'ses_flip_a', 'inp_flip_1', 'chief', 'claude_priv', $1, 1, $2, $2, $3::jsonb)`,
      [devPair.deviceId, Date.now(), JSON.stringify({ outcome: 'completed', replySummary: 'SECRET_DELIVERY_LEAK_42', privacy: 'normal' })],
    )
    await env.db.query(`UPDATE sessions SET privacy='private' WHERE id='ses_flip_a'`)
    const boardRes = await env.http('GET', '/api/v1/chief/board')
    assert.equal(boardRes.status, 200)
    assert.equal(
      String(boardRes.body.text).includes('SECRET_DELIVERY_LEAK_42'),
      false,
      'buildChiefBoard must NOT leak replySummary after session privacy flips to private',
    )
  } finally {
    dev.close()
  }
})

test('5. Project Bot ask_all autonomyMode blocks act-tier device_call and device_list hides system/bot agents', async () => {
  const devPair = await env.pairDevice('autonomy-dev', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'autonomy-dev')
  let actCalls = 0
  dev.agents = [
    { id: 'chief', kind: 'super', name: 'Anywhere', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_mon_x', kind: 'server-bot', name: '信息源Bot', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_proj_guard', kind: 'server-bot', name: 'Guard管家', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'claude_guard', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  dev.tools = [
    { name: 'fs.read_file', tier: 'read', scope: 'workspace', schema: {}, description: 'read file' },
    { name: 'shell.exec', tier: 'act', scope: 'workspace', schema: {}, description: 'run shell command' },
  ]
  dev.handlers.set('node.tool.call', (p) => {
    if (p.tool === 'shell.exec') actCalls++
    return { result: { ok: true, tool: p.tool } }
  })
  await dev.connect()
  try {
    await dev.upsertSession('ses_pbot_guard', { agentId: 'bot_proj_guard', title: 'Guard Bot' })
    await env.http('PUT', `/api/v1/devices/${devPair.deviceId}/chief-tier`, { body: { tier: 'act' } })
    const prj = await env.http('POST', '/api/v1/projects', {
      body: { name: 'GuardProj', deviceId: devPair.deviceId, rootPath: '/work/guard', autonomyMode: 'ask_all', enableBot: false },
    })
    assert.equal(prj.status, 201)
    const projectId = prj.body.project.id as string
    await env.db.query(
      `UPDATE projects SET bot_agent_id='bot_proj_guard', bot_device_id=$2, bot_session_id='ses_pbot_guard' WHERE id=$1`,
      [projectId, devPair.deviceId],
    )
    const prov = await env.http('POST', '/api/v1/chief/project-bot', {
      body: { agentId: 'bot_proj_guard', projectId },
    })
    assert.equal(prov.status, 200)
    const pbotToken = prov.body.token as string
    await env.db.query(
      `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at)
       VALUES ('bot_proj_guard','device_call',true,$1),('bot_proj_guard','device_list',true,$1)
       ON CONFLICT (agent_id, tool) DO UPDATE SET allowed=true`,
      [Date.now()],
    )

    const readRes = await callMcp(pbotToken, 'device_call', { device: devPair.deviceId, tool: 'fs.read_file', args: { path: 'a.txt' }, request_id: 'dc_read_1' })
    assert.equal(readRes.ok, true)

    const actRes = await callMcp(pbotToken, 'device_call', { device: devPair.deviceId, tool: 'shell.exec', args: { cmd: 'rm -rf /' }, request_id: 'dc_act_1' })
    assert.equal(actRes.ok, false, 'ask_all Project Bot MUST NOT execute act-tier device_call')
    assert.equal(actRes.code, 'E_FORBIDDEN')
    assert.equal(actCalls, 0, 'device tool handler must not be invoked')

    const dlRes = await callMcp(pbotToken, 'device_list', {})
    assert.equal(dlRes.ok, true)
    const listedAgents = (dlRes.devices[0]?.agents ?? []).map((a: any) => a.id)
    assert.deepEqual(listedAgents, ['claude_guard'], 'Project Bot device_list must hide chief, monitor, and server-bot agents')

    const chiefDl = await callMcp(ADMIN, 'device_list', { device: devPair.deviceId })
    assert.equal(chiefDl.ok, true)
    const chiefAgents = (chiefDl.devices[0]?.agents ?? []).map((a: any) => a.id)
    assert.equal(chiefAgents.includes('bot_mon_x'), false, 'Chief device_list must hide built-in worker bots')
  } finally {
    dev.close()
  }
})

test('6. Custom Subordinate Bot cannot resolve global source candidates, hijack unsupervised project proposals, or bypass Managed Project Bot', async () => {
  const devPair = await env.pairDevice('org-dev', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'org-dev')
  dev.agents = [
    { id: 'claude_org', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_custom_sub', kind: 'server-bot', name: '设计助手', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_proj_managed', kind: 'server-bot', name: '支付管家', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  await dev.connect()
  try {
    await dev.upsertSession('ses_custom_sub', { agentId: 'bot_custom_sub', title: 'Custom Sub' })
    await dev.upsertSession('ses_proj_managed', { agentId: 'bot_proj_managed', title: 'Pay Bot' })

    const prj = await env.http('POST', '/api/v1/projects', {
      body: { name: 'PayCore', deviceId: devPair.deviceId, rootPath: '/work/paycore', enableBot: false },
    })
    assert.equal(prj.status, 201)
    const projectId = prj.body.project.id as string
    await env.db.query(
      `UPDATE projects SET bot_agent_id='bot_proj_managed', bot_device_id=$2, bot_session_id='ses_proj_managed' WHERE id=$1`,
      [projectId, devPair.deviceId],
    )

    await env.db.query(
      `INSERT INTO information_sources(id, kind, name, created_at, updated_at) VALUES ('src_qa1', 'webhook', 'QA Source', $1, $1)`,
      [Date.now()],
    )
    await env.db.query(
      `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, evidence, status, created_at)
       VALUES ('cand_qa_global_1', 'src_qa1', 'task', 'Global Task', $1::jsonb, 0.9, '[]'::jsonb, 'pending', $2)`,
      [JSON.stringify({ kind: 'task', title: 'Global Task', goal: 'Do global thing', doneWhen: ['Done'] }), Date.now()],
    )

    const customProv = await env.http('POST', '/api/v1/chief/custom-bot', { body: { agentId: 'bot_custom_sub' } })
    assert.equal(customProv.status, 200, JSON.stringify(customProv.body))
    const customToken = customProv.body.token as string

    const discardCand = await callMcp(customToken, 'proposal_create', {
      candidate: 'cand_qa_global_1',
      feasible: false,
      reason: 'trying to discard global candidate',
    })
    assert.equal(discardCand.ok, false, 'Custom subordinate bot must NOT discard global source candidates')
    assert.equal(discardCand.code, 'E_FORBIDDEN')
    const candStatus = (await env.db.query<{ status: string }>(`SELECT status FROM candidates WHERE id='cand_qa_global_1'`)).rows[0]?.status
    assert.equal(candStatus, 'pending', 'Global candidate must remain pending')

    const hijackProp = await callMcp(customToken, 'proposal_create', {
      feasible: true,
      title: 'Unauthorized project proposal',
      goal: 'Ship feature',
      message: 'Please run migration',
      done_when: ['Migrated'],
      target: { mode: 'project_bot', project: projectId },
    })
    assert.equal(hijackProp.ok, false, 'Custom subordinate bot must NOT create project_bot proposal for unsupervised Managed Project')
    assert.equal(hijackProp.code, 'E_FORBIDDEN')

    const bypassSend = await callMcp(customToken, 'agent_send', {
      agent: 'claude_org',
      device: devPair.deviceId,
      cwd: '/work/paycore',
      message: 'bypass project bot',
      bypass_project_bot_reason: 'pretending to be chief',
      request_id: 'rq_custom_bypass_1',
    })
    assert.equal(bypassSend.ok, false, 'Custom subordinate bot must NOT use Chief-only bypass_project_bot_reason')
    assert.equal(bypassSend.code, 'E_FORBIDDEN')

    await env.hub.botOrg?.ensureBot({ id: 'bot_custom_sub', name: '设计助手', kind: 'custom' })
    await env.hub.botOrg?.ensureBot({ id: 'bot_proj_managed', name: '支付管家', kind: 'project-bot', projectSlug: prj.body.project.slug, defaultReportsTo: 'bot_custom_sub' })
    const dispCand = await callMcp(customToken, 'project_dispatch', {
      project: projectId,
      goal: 'handle global candidate',
      done_when: ['done'],
      candidates: ['cand_qa_global_1'],
      reply_to: 'chief',
      request_id: 'rq_custom_cand_disp',
    })
    assert.equal(dispCand.ok, false, 'Custom subordinate bot must NOT resolve global source candidates via project_dispatch')
    assert.equal(dispCand.code, 'E_FORBIDDEN')
  } finally {
    dev.close()
  }
})

test('7. Project PATCH root_path snake_case, duplicate-root error detail, disableBotInternal fallback org cleanup, and BotOrg cache invalidation', async () => {
  const devPair = await env.pairDevice('proj-dev-org', 'device', 'full')
  const dev = new TestDevice(env, devPair.token, 'proj-dev-org')
  dev.agents = [
    { id: 'claude_p7', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    { id: 'bot_live_1', kind: 'server-bot', name: 'LiveBotOne', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
  ]
  await dev.connect()
  let dev2: TestDevice | undefined
  try {
    // Delete bots/org doc so we test reconcileFromRuntime() when bots/org doesn't exist yet (autoCreate=false)
    await env.db.query(`DELETE FROM documents WHERE path='bots/org'`)
    env.hub.botOrg!.invalidateCache()

    const snap1 = await env.hub.botOrg!.getOrgSnapshot()
    assert.ok(snap1.members.some((m) => m.id === 'bot_live_1'), 'initial snapshot sees bot_live_1')

    dev.close()
    await waitFor(() => !env.hub.isOnline(devPair.deviceId))
    dev2 = new TestDevice(env, devPair.token, 'proj-dev-org')
    dev2.agents = [
      { id: 'claude_p7', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'bot_live_2', kind: 'server-bot', name: 'LiveBotTwo', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    ]
    await dev2.connect({ revision: 2 })
    await env.hub.botOrg!.reconcileFromRuntime()
    const snap2 = await env.hub.botOrg!.getOrgSnapshot()
    assert.ok(snap2.members.some((m) => m.id === 'bot_live_2'), 'BotOrg cache must invalidate on reconcileFromRuntime even before bots/org exists')
    assert.equal(snap2.members.some((m) => m.id === 'bot_live_1'), false, 'stale bot_live_1 must disappear from BotOrg snapshot')

    const p1 = await env.http('POST', '/api/v1/projects', {
      body: { name: 'RepoOne', deviceId: devPair.deviceId, rootPath: '/work/repo-one', enableBot: false },
    })
    const p2 = await env.http('POST', '/api/v1/projects', {
      body: { name: 'RepoTwo', deviceId: devPair.deviceId, rootPath: '/work/repo-two', enableBot: false },
    })
    assert.equal(p1.status, 201)
    assert.equal(p2.status, 201)

    const patchSnake = await env.http('PATCH', `/api/v1/projects/${p1.body.project.id}`, {
      body: { root_path: '/work/repo-one-renamed' },
    })
    assert.equal(patchSnake.status, 200, `PATCH snake_case root_path failed: ${JSON.stringify(patchSnake.body)}`)
    assert.equal(patchSnake.body.project.rootPath, '/work/repo-one-renamed')

    const conflict = await env.http('PATCH', `/api/v1/projects/${p1.body.project.id}`, {
      body: { rootPath: '/work/repo-two' },
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.body.error.details.rootPath, '/work/repo-two', 'conflict details must report attempted next rootPath, not old root_path')

    await env.db.query(
      `UPDATE projects SET bot_agent_id='bot_ghost_p1', bot_device_id=$2 WHERE id=$1`,
      [p1.body.project.id, devPair.deviceId],
    )
    await env.hub.botOrg!.ensureBot({ id: 'bot_ghost_p1', name: 'GhostProjBot', kind: 'project-bot', projectSlug: p1.body.project.slug })
    await env.hub.botOrg!.ensureBot({ id: 'bot_orphan_child', name: 'OrphanChild', kind: 'custom', defaultReportsTo: 'bot_ghost_p1' })
    assert.equal(await env.hub.botOrg!.resolveSupervisor('bot_orphan_child'), 'bot_ghost_p1')

    const disableRes = await env.http('POST', `/api/v1/projects/${p1.body.project.id}/bot`, {
      body: { enabled: false },
    })
    assert.equal(disableRes.status, 200)
    const afterSnap = await env.hub.botOrg!.getOrgSnapshot()
    assert.equal(afterSnap.members.some((m) => m.id === 'bot_ghost_p1'), false, 'fallback disableBotInternal must remove ghost bot from bots/org')
    assert.equal(await env.hub.botOrg!.resolveSupervisor('bot_orphan_child'), 'chief', 'orphaned subordinate must reparent to chief')
  } finally {
    dev.close()
    dev2?.close()
  }
})
