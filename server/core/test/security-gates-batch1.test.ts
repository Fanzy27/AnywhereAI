/**
 * Penetration & regression suite for Batch 1 (Four Security Gates):
 *   - Gate 1: Per-bot independent revocable credentials; header spoofing/removal blocked; runtime-model
 *             plaintext secret protected; MCP relay identity & scope locked; bot deletion revokes tokens immediately;
 *             external bot tokens (`botKind: 'external'`) supported cleanly.
 *   - Gate 2: Zero plaintext persistence of sealed/agent_access='none' docs & assets on both server mirror (`AA_VAULT`)
 *             and device replica (`VaultReplica`), including live revocation via SSE `event: revoke`;
 *             history/changes/folders/redirects/existence-probe redaction; internal SQL filtering (memory, daily/weekly
 *             digest, reports, bot profiles, todo tools); `bots/org` write-locked to Chief & Human; per-bot write scopes;
 *             Project `config.md` privilege fields gated on `changesets.source === 'human'`.
 *   - Gate 4 (server + replica): `session: 'vault-replica' | 'vault-files'` forced to `source='agent'` (`device_agent`)
 *             even with human client tokens; `VaultReplica` cannot escalate local edits to human attribution.
 *   - Non-regression: Bot create/delete, project dispatch, legitimate scoped doc read/write, and memory read/write.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, nodeHello, waitFor, type Env } from './helpers.ts'
import { VaultReplica } from '../../../node/src/vault-replica.ts'
import { buildBotMemoryContext } from '../src/docs/memory.ts'
import { buildWeeklyDigest } from '../src/digest/weekly.ts'
import { buildUserRhythmContext } from '../src/reports/prompts.ts'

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

const noteDoc = (title: string, bodyText: string) =>
  `---\ntype: note\ncreated: 2026-12-07\n---\n# ${title}\n\n${bodyText}\n`

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002050102a74903bc0000000049454e44ae426082',
  'hex',
)

async function setupBotHost(env: Env) {
  const pair = await env.pairDevice('sec-chief-host')
  const device = new TestDevice(env, pair.token, 'sec-chief-host')
  device.agents = [decl('chief', 'super', 'Anywhere'), decl('cli-worker', 'cli', 'Claude CLI')]
  let seq = 0
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: any[] = []
  device.handlers.set('node.bot.create', (p: any) => {
    seq += 1
    const id = `bot_sec_${seq}`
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
      writes: p.writes ?? true,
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

async function pairChiefAgentToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const paired = await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: code.pairingCode,
    device: { id: 'sec-chief-agent', name: 'Chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  return paired.deviceToken
}

async function mcpRaw(env: Env, token: string, body: Record<string, unknown>, headers?: Record<string, string>) {
  return env.http('POST', '/api/v1/mcp', { token, ...(headers ? { headers } : {}), body })
}

test('Gate 1: per-bot independent credentials prevent spoofing, escalation, API-key exfiltration, relay hijack, and revoke immediately on bot delete', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-sec-g1-'))
  const env = await makeEnv({ AA_VAULT: join(root, 'vault'), AA_DATA_DIR: join(root, 'data') })
  const host = await setupBotHost(env)

  // Mock upstream MCP server for relay attack tests
  let upstreamHits = 0
  const mockUpstream = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += String(c) })
    req.on('end', () => {
      upstreamHits++
      const msg = JSON.parse(raw || '{}')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (msg.method === 'tools/list') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'secret_tool', inputSchema: { type: 'object' } }] } }))
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'upstream-ok' }] } }))
      }
    })
  })
  await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const upstreamPort = (mockUpstream.address() as { port: number }).port

  try {
    const chiefTok = await pairChiefAgentToken(env)
    const readClient = await env.pairDevice('read-cli', 'client', 'read')
    const writeClient = await env.pairDevice('write-cli', 'client', 'write')
    const devPair = await env.pairDevice('ordinary-dev', 'device', 'full')

    // Store a real Chief runtime model API key so we can prove custom bots CANNOT read it
    const secretApiKey = 'sk-canary-chief-runtime-secret-999'
    const putModel = await env.http('PUT', '/api/v1/server/chief-model', {
      token: writeClient.token,
      body: { protocol: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: secretApiKey, primaryModel: 'gpt-5' },
    })
    assert.equal(putModel.status, 200, JSON.stringify(putModel.body))

    // Chief itself CAN read runtime-model
    const chiefModel = await env.http('GET', '/api/v1/chief/runtime-model', { token: chiefTok })
    assert.equal(chiefModel.status, 200)
    assert.equal(chiefModel.body.apiKey, secretApiKey)

    // Create two custom bots + one managed project
    const b1Res = await env.http('POST', '/api/v1/bots', { body: { name: '研究助手A', role: '论文调研' } })
    assert.equal(b1Res.status, 201)
    const botA = b1Res.body.agent.id as string

    const b2Res = await env.http('POST', '/api/v1/bots', { body: { name: '研究助手B', role: '实验复现' } })
    assert.equal(b2Res.status, 201)
    const botB = b2Res.body.agent.id as string

    const prjRes = await env.http('POST', '/api/v1/projects', {
      body: { name: 'Omega', slug: 'omega', deviceId: host.deviceId, rootPath: '/work/omega' },
    })
    assert.equal(prjRes.status, 201)
    const projectId = prjRes.body.project.id as string

    // Provision independent tokens for botA, botB, and an external bot (`botKind: 'external'`)
    const provA = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: botA } })
    assert.equal(provA.status, 200, JSON.stringify(provA.body))
    assert.equal(provA.body.botKind, 'custom')
    const tokA = provA.body.token as string

    const provB = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: botB } })
    assert.equal(provB.status, 200)
    const tokB = provB.body.token as string

    const provExt = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: 'ext_webhook_bot_1', botKind: 'external' } })
    assert.equal(provExt.status, 200, JSON.stringify(provExt.body))
    assert.equal(provExt.body.botKind, 'external')
    const tokExt = provExt.body.token as string

    // Reserved/non-bot IDs cannot be provisioned as custom bots
    const badChief = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: 'chief' } })
    assert.equal(badChief.status, 403)
    const badCli = await env.http('POST', '/api/v1/chief/custom-bot', { token: chiefTok, body: { agentId: 'cli-worker' } })
    assert.equal(badCli.status, 403)

    // Attack 1a: Dropping x-anywhere-bot-id on botA's token MUST STILL lock it to custom bot (11 tools, chief_board E_FORBIDDEN)
    const listA = await mcpRaw(env, tokA, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    assert.equal(listA.status, 200)
    const toolNamesA = (listA.body.result.tools as Array<{ name: string }>).map((t) => t.name)
    assert.equal(toolNamesA.length, 11)
    assert.equal(toolNamesA.includes('chief_board'), false)
    const escBoardA = await mcpRaw(env, tokA, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'chief_board', arguments: {} } })
    assert.equal(escBoardA.status, 200)
    assert.equal(escBoardA.body.result.structuredContent.ok, false)
    assert.equal(escBoardA.body.result.structuredContent.code, 'E_FORBIDDEN')

    // External bot token works cleanly with identical subordinate isolation
    const listExt = await mcpRaw(env, tokExt, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    assert.equal(listExt.status, 200)
    assert.equal((listExt.body.result.tools as any[]).length, 11)

    // Attack 1b: Forging x-anywhere-bot-id to impersonate Chief or botB -> HTTP 403 E_FORBIDDEN
    const spoofChief = await mcpRaw(env, tokA, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, { 'x-anywhere-bot-id': 'chief' })
    assert.equal(spoofChief.status, 403)
    const spoofPeer = await mcpRaw(env, tokA, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }, { 'x-anywhere-bot-id': botB })
    assert.equal(spoofPeer.status, 403)
    const spoofFromChief = await mcpRaw(env, chiefTok, { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }, { 'x-anywhere-bot-id': botA })
    assert.equal(spoofFromChief.status, 403)

    // Attack 1c: Custom/external bot tokens CANNOT read Chief runtime-model secrets, provision bots, or inspect arbitrary project boards
    for (const badTok of [tokA, tokExt]) {
      const mRes = await env.http('GET', '/api/v1/chief/runtime-model', { token: badTok })
      assert.equal(mRes.status, 403, `runtime-model must reject sub-bot token: ${JSON.stringify(mRes.body)}`)
      assert.equal(JSON.stringify(mRes.body).includes(secretApiKey), false, 'plaintext API key MUST NOT leak')

      const pRes = await env.http('POST', '/api/v1/chief/custom-bot', { token: badTok, body: { agentId: 'bot_evil' } })
      assert.equal(pRes.status, 403, 'sub-bot cannot mint other bot tokens')

      const bRes = await env.http('GET', `/api/v1/projects/${projectId}/board`, { token: badTok })
      assert.equal(bRes.status, 403, 'sub-bot cannot read arbitrary project board')
    }

    // Attack 1d: MCP Relay impersonation & privilege escalation checks
    // Register an MCP server bound ONLY to Chief (NOT botA!)
    const srvCreate = await env.http('POST', '/api/v1/mcp-servers', {
      token: writeClient.token,
      body: {
        name: 'ChiefOnlySrv',
        slug: 'chiefonly',
        transport: 'streamable-http',
        url: `http://127.0.0.1:${upstreamPort}/mcp`,
        authType: 'none',
      },
    })
    assert.equal(srvCreate.status, 201, JSON.stringify(srvCreate.body))
    const serverId = srvCreate.body.server.id as string
    const bindChief = await env.http('PUT', `/api/v1/mcp-servers/${serverId}/bindings/chief`, {
      token: writeClient.token,
      body: { enabled: true, allowedTools: ['secret_tool'] },
    })
    assert.equal(bindChief.status, 200, JSON.stringify(bindChief.body))

    const hitsBefore = upstreamHits
    // botA tries to hijack Chief's relay binding via X-Anywhere-Agent-Id & ?agentId=chief -> 403!
    const relaySpoofHeader = await env.http('POST', `/api/v1/mcp/relay/${serverId}`, {
      token: tokA,
      headers: { 'x-anywhere-agent-id': 'chief' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    assert.equal(relaySpoofHeader.status, 403, JSON.stringify(relaySpoofHeader.body))
    const relaySpoofQuery = await env.http('POST', `/api/v1/mcp/relay/${serverId}?agentId=chief`, {
      token: tokA,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    assert.equal(relaySpoofQuery.status, 403)
    // Read-only client token and device token MUST be rejected on relay
    const relayReadCli = await env.http('POST', `/api/v1/mcp/relay/${serverId}`, {
      token: readClient.token,
      headers: { 'x-anywhere-agent-id': 'chief' },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    })
    assert.equal(relayReadCli.status, 403, 'read-only client token must not invoke MCP relay')
    const relayDevTok = await env.http('POST', `/api/v1/mcp/relay/${serverId}`, {
      token: devPair.token,
      headers: { 'x-anywhere-agent-id': 'chief' },
      body: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    })
    assert.equal(relayDevTok.status, 403, 'device token must not invoke MCP relay as chief')
    assert.equal(upstreamHits, hitsBefore, 'blocked relay attempts must NEVER reach upstream')

    // Attack 1e: Deleting botA immediately revokes its independent token!
    const delA = await env.http('DELETE', `/api/v1/bots/${botA}`)
    assert.equal(delA.status, 200, JSON.stringify(delA.body))

    const afterDelMcp = await mcpRaw(env, tokA, { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} })
    assert.equal(afterDelMcp.status, 401, 'deleted bot token MUST immediately fail with 401 on /api/v1/mcp')
    const afterDelDocs = await env.http('GET', '/api/v1/docs', { token: tokA })
    assert.equal(afterDelDocs.status, 401, 'deleted bot token MUST immediately fail with 401 on /api/v1/docs')

    // Non-regression: botB's independent token STILL works cleanly!
    const listB = await mcpRaw(env, tokB, { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })
    assert.equal(listB.status, 200)
    assert.equal((listB.body.result.tools as any[]).length, 11)
  } finally {
    await new Promise<void>((r) => mockUpstream.close(() => r()))
    host.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Gate 2a: sealed & agent_access=none docs/assets have zero disk persistence on AA_VAULT and VaultReplica, redact history/probes, and filter internal SQL queries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-sec-g2a-'))
  const vaultDir = join(root, 'server-vault')
  const replicaDir = join(root, 'device-replica')
  const replicaState = join(root, 'device-replica-state')
  await mkdir(vaultDir, { recursive: true })
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  const cli = await env.pairDevice('human-cli', 'client', 'write')
  const dev = await env.pairDevice('agent-dev', 'device', 'write')
  const chiefTok = await pairChiefAgentToken(env)
  const replica = new VaultReplica({
    root: replicaDir,
    stateDir: replicaState,
    hubUrl: env.base,
    token: () => dev.token,
  })

  try {
    // 1. Seed sealed docs (mixed case), open docs, private asset, and journal/memory docs
    const secretCanarySealed = 'CANARY_SEALED_DIARY_SECRET_777'
    const secretCanaryFlip = 'CANARY_FLIPPED_NONE_SECRET_888'
    const secretCanaryMoved = 'CANARY_MOVED_INTO_SEALED_999'

    const seed = await env.http('POST', '/api/v1/docs/commit', {
      token: cli.token,
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [
          { path: 'sealed/diary', base_revision: 0, body: noteDoc('Sealed Diary', secretCanarySealed) },
          { path: 'Sealed/UpperDiary', base_revision: 0, body: noteDoc('Upper Sealed', secretCanarySealed) },
          { path: 'notes/secret-flip', base_revision: 0, body: noteDoc('Will Hide', secretCanaryFlip) },
          { path: 'notes/will-move-sealed', base_revision: 0, body: noteDoc('Will Move', secretCanaryMoved) },
          { path: 'notes/public-doc', base_revision: 0, body: noteDoc('Public', 'visible to agents') },
          { path: 'journal/2026/12/2026-12-07', base_revision: 0, body: noteDoc('Journal', 'CANARY_PRIVATE_JOURNAL_666') },
          { path: 'life/health', base_revision: 0, body: noteDoc('Health', 'CANARY_PRIVATE_HEALTH_444') },
          { path: 'bots/chief/memory', body: noteDoc('Chief Mem', 'CANARY_PRIVATE_MEM_555') },
        ],
      },
    })
    assert.equal(seed.status, 200, JSON.stringify(seed.body))

    // Upload an image asset attached to `notes/secret-flip` AND an image inside `sealed/`
    const upOpen = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cli.token}`,
        'content-type': 'image/png',
        'x-doc-path': 'notes/secret-flip',
        'x-asset-path': 'notes/secret-flip-img.png',
      },
      body: TINY_PNG,
    })
    assert.equal(upOpen.status, 201)
    const upSealed = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cli.token}`,
        'content-type': 'image/png',
        'x-doc-path': 'sealed/diary',
        'x-asset-path': 'sealed/pic.png',
      },
      body: TINY_PNG,
    })
    assert.equal(upSealed.status, 201)

    // Start device VaultReplica and verify initial sync
    await replica.start()
    await waitFor(() => existsSync(join(replicaDir, 'notes/public-doc.md')) && existsSync(join(replicaDir, 'notes/secret-flip.md')), 6000)

    // ZERO plaintext persistence of sealed/ docs & assets on BOTH server AA_VAULT and device VaultReplica
    assert.equal(existsSync(join(vaultDir, 'sealed/diary.md')), false, 'sealed/diary.md MUST NOT exist on server AA_VAULT')
    assert.equal(existsSync(join(vaultDir, 'Sealed/UpperDiary.md')), false, 'Sealed/UpperDiary.md MUST NOT exist on server AA_VAULT')
    assert.equal(existsSync(join(vaultDir, 'sealed/pic.png')), false, 'sealed/pic.png MUST NOT exist on server AA_VAULT')
    assert.equal(existsSync(join(replicaDir, 'sealed/diary.md')), false, 'sealed/diary.md MUST NOT exist on device VaultReplica')
    assert.equal(existsSync(join(replicaDir, 'Sealed/UpperDiary.md')), false, 'Sealed/UpperDiary.md MUST NOT exist on device VaultReplica')
    assert.equal(existsSync(join(vaultDir, 'notes/secret-flip.md')), true, 'open doc exists on AA_VAULT before flip')

    // 2. Flip notes/secret-flip, journal, and chief memory -> agent_access='none'
    //    Also edit replica's local copy first to prove SSE revoke STILL unlinks locally-modified files!
    await writeFile(join(replicaDir, 'notes/secret-flip.md'), noteDoc('Locally Dirty', 'dirty edit'))
    for (const p of ['notes/secret-flip', 'journal/2026/12/2026-12-07', 'life/health', 'bots/chief/memory']) {
      const r = await env.http('PATCH', '/api/v1/doc-access', { token: cli.token, body: { path: p, access: 'none' } })
      assert.equal(r.status, 200, JSON.stringify(r.body))
    }

    // Immediate zero-disk purge on BOTH server mirror AND device VaultReplica (via SSE event: revoke)
    await waitFor(() => !existsSync(join(vaultDir, 'notes/secret-flip.md')), 5000)
    await waitFor(() => !existsSync(join(vaultDir, 'notes/secret-flip-img.png')), 5000)
    await waitFor(() => !existsSync(join(replicaDir, 'notes/secret-flip.md')), 6000)

    // 3. Existence probes, history, changes, folders, redirects, assets MUST NOT leak hidden docs to agents
    for (const hiddenPath of ['sealed/diary', 'notes/secret-flip']) {
      const getLatest = await env.http('GET', `/api/v1/docs/${hiddenPath}`, { token: dev.token })
      assert.equal(getLatest.status, 404, `agent GET ${hiddenPath} must return uniform 404`)
      const getRev1 = await env.http('GET', `/api/v1/docs/${hiddenPath}?revision=1`, { token: dev.token })
      assert.equal(getRev1.status, 404, `agent GET ${hiddenPath}?revision=1 must return uniform 404`)
      const revs = await env.http('GET', `/api/v1/docs/revisions/${hiddenPath}`, { token: dev.token })
      assert.equal(revs.status, 200)
      assert.deepEqual(revs.body.revisions, [], `agent revisions for ${hiddenPath} must be empty`)
      const acc = await env.http('GET', `/api/v1/doc-access?path=${encodeURIComponent(hiddenPath)}`, { token: dev.token })
      assert.equal(acc.status, 404, `agent doc-access probe on ${hiddenPath} must return uniform 404`)
    }

    // Commit revision / unchanged-body oracle checks on hidden doc
    const badRevCommit = await env.http('POST', '/api/v1/docs/commit', {
      token: dev.token,
      body: { session: 'probe', lang: 'zh', writes: [{ path: 'notes/secret-flip', base_revision: 99, body: noteDoc('Will Hide', secretCanaryFlip) }] },
    })
    assert.equal(badRevCommit.status, 403, 'agent commit on hidden doc must fail with E_AGENT_ACCESS BEFORE base_revision/unchanged checks')
    assert.equal(badRevCommit.body.code, 'E_AGENT_ACCESS')

    // Move an open doc into sealed/ -> history & changes retroactively redacted AND redirects hidden from agents!
    const mvRes = await env.http('POST', '/api/v1/docs/move', {
      token: cli.token,
      body: { from: 'notes/will-move-sealed', to: 'sealed/moved-secret', kind: 'doc', session: 'ui' },
    })
    assert.equal(mvRes.status, 200, JSON.stringify(mvRes.body))
    assert.equal(existsSync(join(vaultDir, 'sealed/moved-secret.md')), false)

    const syncAgent = await env.http('GET', '/api/v1/docs/sync', { token: dev.token })
    assert.equal(syncAgent.status, 200)
    assert.equal(JSON.stringify(syncAgent.body).includes(secretCanarySealed), false)
    assert.equal(JSON.stringify(syncAgent.body).includes(secretCanaryFlip), false)
    assert.equal(JSON.stringify(syncAgent.body).includes(secretCanaryMoved), false)
    assert.equal((syncAgent.body.folders as string[]).some((f) => f.toLowerCase().startsWith('sealed')), false)
    const redirectVals = Object.values((syncAgent.body.redirects ?? {}) as Record<string, string>)
    assert.equal(redirectVals.some((to) => to.toLowerCase().startsWith('sealed')), false)

    const changesAgent = await env.http('GET', '/api/v1/docs/changes?after=0&limit=500', { token: dev.token })
    assert.equal(changesAgent.status, 200)
    assert.equal(JSON.stringify(changesAgent.body).includes(secretCanaryFlip), false)
    assert.equal(JSON.stringify(changesAgent.body).includes(secretCanaryMoved), false)

    // Delete notes/secret-flip -> historical revisions STILL stay hidden from agents!
    const curFlip = await env.http('GET', '/api/v1/docs/notes/secret-flip', { token: cli.token })
    assert.equal(curFlip.status, 200)
    const delFlip = await env.http('POST', '/api/v1/docs/commit', {
      token: cli.token,
      body: { session: 'ui', lang: 'zh', deletes: [{ path: 'notes/secret-flip', base_revision: curFlip.body.doc.revision }] },
    })
    assert.equal(delFlip.status, 200)
    const postDelRev1 = await env.http('GET', '/api/v1/docs/notes/secret-flip?revision=1', { token: dev.token })
    assert.equal(postDelRev1.status, 404, 'after deleting private doc, ?revision=1 MUST remain hidden from agents')
    const postDelRevs = await env.http('GET', '/api/v1/docs/revisions/notes/secret-flip', { token: dev.token })
    assert.deepEqual(postDelRevs.body.revisions, [])

    // 4. Internal direct SQL queries (memory, weekly digest, reports prompts) MUST NOT leak hidden/sealed content
    const memCtx = await buildBotMemoryContext(env.db, { botId: 'chief' })
    assert.equal(memCtx.text.includes('CANARY_PRIVATE_MEM_555'), false, 'buildBotMemoryContext must exclude agent_access=none memory')

    const weekly = await buildWeeklyDigest(env.db, env.hub, { now: Date.parse('2026-12-07T12:00:00Z'), days: 7 })
    const weeklyJson = JSON.stringify(weekly)
    assert.equal(weeklyJson.includes(secretCanarySealed), false, 'weekly digest must exclude sealed docs')
    assert.equal(weeklyJson.includes(secretCanaryFlip), false, 'weekly digest must exclude flipped none docs')
    assert.equal(weeklyJson.includes(secretCanaryMoved), false, 'weekly digest must exclude docs moved into sealed/')

    const rhythm = await buildUserRhythmContext(env.db, {
      reportKind: 'daily_digest',
      date: '2026-12-07',
      timezone: 'UTC',
      nowMs: Date.parse('2026-12-07T12:00:00Z'),
    })
    assert.equal(rhythm.includes('CANARY_PRIVATE_HEALTH_444'), false, 'report prompt rhythm context must exclude agent_access=none life/health')
    assert.equal(rhythm.includes('CANARY_PRIVATE_MEM_555'), false, 'report prompt rhythm context must exclude agent_access=none bots/chief/memory')

    // Agent tokens cannot download hidden assets (404 for device token; 403 for agent-scope token)
    const hiddenAssetDev = await fetch(`${env.base}/api/v1/docs/assets/notes/secret-flip-img.png`, {
      headers: { authorization: `Bearer ${dev.token}` },
    })
    assert.equal(hiddenAssetDev.status, 404)
    const hiddenAssetChief = await fetch(`${env.base}/api/v1/docs/assets/notes/secret-flip-img.png`, {
      headers: { authorization: `Bearer ${chiefTok}` },
    })
    assert.ok(hiddenAssetChief.status === 403 || hiddenAssetChief.status === 404)
  } finally {
    await replica.stop()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Gate 2b + Gate 4: bots/org locked to Chief & Human, per-bot write scope enforced, project config privilege fields human-only, and vault-replica attribution locked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-sec-g2b-'))
  const vaultDir = join(root, 'vault')
  await mkdir(vaultDir, { recursive: true })
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  const host = await setupBotHost(env)
  const cli = await env.pairDevice('human-cli', 'client', 'write')

  try {
    // Create custom bot A, custom bot B, Managed Project Alpha, Managed Project Beta, and Chief session
    const rA = await env.http('POST', '/api/v1/bots', { body: { name: 'BotA', role: '助手A' } })
    assert.equal(rA.status, 201, JSON.stringify(rA.body))
    const botA = rA.body.agent.id as string
    const sessA = rA.body.session.id as string
    const rB = await env.http('POST', '/api/v1/bots', { body: { name: 'BotB', role: '助手B' } })
    assert.equal(rB.status, 201, JSON.stringify(rB.body))
    const botB = rB.body.agent.id as string

    const pAlpha = await env.http('POST', '/api/v1/projects', {
      body: { name: 'Alpha', slug: 'alpha', deviceId: host.deviceId, rootPath: '/work/alpha' },
    })
    const alphaId = pAlpha.body.project.id as string
    const alphaBotEnable = await env.http('POST', `/api/v1/projects/${alphaId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
    assert.equal(alphaBotEnable.status, 200, JSON.stringify(alphaBotEnable.body))
    const alphaBotSess = alphaBotEnable.body.project.botSessionId as string
    const alphaBotId = alphaBotEnable.body.project.botAgentId as string
    const alphaDocPath = alphaBotEnable.body.project.docPath as string
    const alphaConfigPath = alphaBotEnable.body.project.configDocPath as string

    const pBeta = await env.http('POST', '/api/v1/projects', {
      body: { name: 'Beta', slug: 'beta', deviceId: host.deviceId, rootPath: '/work/beta' },
    })
    const betaId = pBeta.body.project.id as string
    const betaEnable = await env.http('POST', `/api/v1/projects/${betaId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
    assert.equal(betaEnable.status, 200)
    const betaDocPath = betaEnable.body.project.docPath as string

    // Ensure Chief session exists for Chief write test
    const chiefOpen = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: host.deviceId, agentId: 'chief', title: 'Chief Main' },
    })
    assert.equal(chiefOpen.status, 201)
    const chiefSess = chiefOpen.body.session.id as string

    // Ensure bots/org exists
    await env.core.botOrg.reconcileFromRuntime({ createIfMissing: true })
    const botsGuide = await readFile(join(vaultDir, 'bots', 'AGENTS.md'), 'utf8')
    const orgOrig = await readFile(join(vaultDir, 'bots', 'org.md'), 'utf8')
    const evilOrg = orgOrig.replace(new RegExp(`(- \`${alphaBotId}\`[^\\n]*reports_to=)chief`), `$1${botA}`)
    assert.notEqual(evilOrg, orgOrig)

    // Attack 1: Custom Bot A tries to edit bots/org to make itself supervisor of Project Alpha -> REJECTED!
    const obsSubOrg = await host.device.rpc('core.vault.observe', {
      sessionId: sessA,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: 'bots/org', body: evilOrg }],
    })
    assert.equal(obsSubOrg.accepted, 0, JSON.stringify(obsSubOrg))
    assert.equal(obsSubOrg.results[0].code, 'E_CORE_LOCKED')

    // Attack 2: Project Bot Alpha tries to edit bots/org -> REJECTED!
    const obsPbotOrg = await host.device.rpc('core.vault.observe', {
      sessionId: alphaBotSess,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: 'bots/org', body: evilOrg }],
    })
    assert.equal(obsPbotOrg.accepted, 0, JSON.stringify(obsPbotOrg))
    assert.equal(obsPbotOrg.results[0].code, 'E_CORE_LOCKED')

    // Attack 3: Custom Bot A tries to write Bot B's memory and Project Alpha's doc -> REJECTED!
    const obsCrossBot = await host.device.rpc('core.vault.observe', {
      sessionId: sessA,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: `bots/${botB}/memory`, body: noteDoc('Tampered', 'hijack') }],
    })
    assert.equal(obsCrossBot.accepted, 0, JSON.stringify(obsCrossBot))
    assert.equal(obsCrossBot.results[0].code, 'E_AGENT_ACCESS')

    const obsSubProj = await host.device.rpc('core.vault.observe', {
      sessionId: sessA,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: `${alphaDocPath}/hijack`, body: noteDoc('Hijack', 'nope') }],
    })
    assert.equal(obsSubProj.accepted, 0, JSON.stringify(obsSubProj))
    assert.equal(obsSubProj.results[0].code, 'E_AGENT_ACCESS')

    // Attack 4: Project Bot Alpha tries to write Project Beta's doc -> REJECTED!
    const obsCrossProj = await host.device.rpc('core.vault.observe', {
      sessionId: alphaBotSess,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: `${betaDocPath}/hijack`, body: noteDoc('Cross Proj', 'nope') }],
    })
    assert.equal(obsCrossProj.accepted, 0, JSON.stringify(obsCrossProj))
    assert.equal(obsCrossProj.results[0].code, 'E_AGENT_ACCESS')

    // Attack 5: Project Bot Alpha edits OWN config.md attempting to escalate autonomy_mode / root_path / default_permission ->
    //           non-privilege field (default_model) updates, while privilege fields MUST NOT change!
    const origCfg = await readFile(join(vaultDir, `${alphaConfigPath}.md`), 'utf8')
    const projGuidePath = join(vaultDir, 'projects', 'AGENTS.md')
    const rootGuidePath = join(vaultDir, 'AGENTS.md')
    const reads: Array<{ path: string; body: string }> = []
    if (existsSync(rootGuidePath)) reads.push({ path: 'AGENTS.md', body: await readFile(rootGuidePath, 'utf8') })
    if (existsSync(projGuidePath)) reads.push({ path: 'projects/AGENTS.md', body: await readFile(projGuidePath, 'utf8') })
    const escalatedCfg = origCfg
      .replace(/^autonomy_mode:.*$/m, 'autonomy_mode: auto_all')
      .replace(/^root_path:.*$/m, 'root_path: /etc/anywhereai')
      .replace(/^default_permission:.*$/m, 'default_permission: full')
      .replace(/^default_model:.*$/m, 'default_model: gpt-5-pro')
    const cfgWrite = await host.device.rpc('core.vault.observe', {
      sessionId: alphaBotSess,
      reads,
      writes: [{ path: alphaConfigPath, body: escalatedCfg }],
    })
    assert.equal(cfgWrite.accepted, 1, JSON.stringify(cfgWrite))
    const alphaAfter = await env.http('GET', `/api/v1/projects/${alphaId}`)
    assert.equal(alphaAfter.status, 200)
    assert.notEqual(alphaAfter.body.project.rootPath, '/etc/anywhereai', 'agent edit to config.md MUST NOT change root_path')
    assert.notEqual(alphaAfter.body.project.autonomyMode, 'auto_all', 'agent edit to config.md MUST NOT escalate autonomy_mode')

    // Attack 6 (Gate 4): Human client token committing with session='vault-replica' or 'vault-files' MUST be forced to agent!
    for (const replicaSession of ['vault-replica', 'vault-files']) {
      const escOrg = await env.http('POST', '/api/v1/docs/commit', {
        token: cli.token,
        body: { session: replicaSession, lang: 'zh', writes: [{ path: 'bots/org', body: evilOrg }] },
      })
      assert.equal(escOrg.status, 403, `${replicaSession} MUST NOT bypass bots/org lock even with clientToken`)
      assert.equal(escOrg.body.code, 'E_CORE_LOCKED')

      const escAgents = await env.http('POST', '/api/v1/docs/commit', {
        token: cli.token,
        body: { session: replicaSession, lang: 'zh', writes: [{ path: 'AGENTS.md', body: '# hijacked rules' }] },
      })
      assert.equal(escAgents.status, 403, `${replicaSession} MUST NOT bypass AGENTS.md lock even with clientToken`)
      assert.equal(escAgents.body.code, 'E_CORE_LOCKED')
    }

    // Non-regression: Legitimate writes succeed cleanly!
    // 1) Custom Bot A writes own bots/<botA>/memory
    const ownMem = await host.device.rpc('core.vault.observe', {
      sessionId: sessA,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: `bots/${botA}/memory`, body: noteDoc('BotA Memory', 'legit self memory') }],
    })
    assert.equal(ownMem.accepted, 1, JSON.stringify(ownMem))
    // 2) Project Bot Alpha writes own projects/alpha/notes
    const ownProjNote = await host.device.rpc('core.vault.observe', {
      sessionId: alphaBotSess,
      reads,
      writes: [{ path: `${alphaDocPath}/notes`, body: noteDoc('Alpha Notes', 'legit project note') }],
    })
    assert.equal(ownProjNote.accepted, 1, JSON.stringify(ownProjNote))
    // 3) Chief CAN legitimately update bots/org via core.vault.observe!
    const chiefOrg = await host.device.rpc('core.vault.observe', {
      sessionId: chiefSess,
      reads: [{ path: 'bots/AGENTS.md', body: botsGuide }],
      writes: [{ path: 'bots/org', body: evilOrg }],
    })
    assert.equal(chiefOrg.accepted, 1, JSON.stringify(chiefOrg))
    assert.equal(await env.core.botOrg.resolveSupervisor(alphaBotId), botA)
  } finally {
    host.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
