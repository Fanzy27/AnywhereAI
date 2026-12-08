/**
 * Regression & security suite for cross-device file reading across superseded device identities,
 * large (39 KB+) UTF-8 chunked reads, and strictly separated error causes:
 *   - Multi-hop superseded SSH relay adoption heals `acceptances.files`/`images`, `proposals.target`, `bots.host_device_id`
 *   - Startup reconciliation heals legacy already-superseded DB rows without waiting for reconnect
 *   - Stale deviceId reads (`/api/v1/devices/:oldId/files/raw`) resolve transparently ONLY to an active same-identity successor
 *   - Security invariants: truly revoked devices (no active successor), name-only collisions, sensitive paths, OS EACCES,
 *     agent tokens on client routes, and cross-project Project Bot access ALL remain strictly denied (`E_FORBIDDEN`)
 *   - Chief & Project Bot `device_call(fs.read)` paginate a 39,265-byte Chinese UTF-8 file cleanly with zero loss or `\uFFFD`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, waitFor } from './helpers.ts'
import { readLocalFileChunk, statLocalFile } from '../../../node/src/file-access.ts'
import { buildDeviceTools } from '../../../node/src/tools.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'
import { getAcceptanceView, listAcceptances } from '../src/proposals/service.ts'

/** Build a deterministic 39,265-byte Chinese+ASCII Markdown report matching the reported real-world file size. */
function makeLargeChineseReport(targetBytes = 39_265): string {
  const header = '# 个人 PC 自部署 Agent 轻量 LoRA 持续训练：先例调研、低资源算法杠杆与最小实验建议\n\n'
  const block = '## 方向小节：低资源在线学习与梯度更新效率\n- 核心结论：在个人部署场景下，使用少量真实交互轨迹做轻量 LoRA 持续学习时，优先控制方差与显存开销。\n- 对照实验：FlashREINFORCE(G=1) + TIS + 高熵稀疏 token 门控。\n\n'
  let text = header
  while (Buffer.byteLength(text, 'utf8') + Buffer.byteLength(block, 'utf8') < targetBytes) {
    text += block
  }
  const rem = targetBytes - Buffer.byteLength(text, 'utf8')
  if (rem > 0) text += 'a'.repeat(rem)
  assert.equal(Buffer.byteLength(text, 'utf8'), targetBytes)
  return text
}

function attachRealLocalFileHandlers(
  dev: TestDevice,
  homeDir: string,
  locations: ReturnType<typeof resolveLocations>,
) {
  const tools = buildDeviceTools({ locations, homeDir, exec: false })
  const toolMap = new Map(tools.map((t) => [t.decl.name, t]))
  dev.tools = tools.map((t) => t.decl)
  dev.handlers.set('node.file.stat', (p) => statLocalFile(p.path, homeDir, locations))
  dev.handlers.set('node.file.read_chunk', (p) => readLocalFileChunk(p.path, homeDir, p.offset, p.length, locations))
  dev.handlers.set('node.file.read', async (p) => {
    const out = await toolMap.get('fs.read')!.run({ path: p.path, ...(p.maxBytes !== undefined ? { maxBytes: p.maxBytes } : {}) }) as { path: string; text: string; bytes: number; truncated: boolean }
    return { path: out.path, text: out.text, bytes: out.bytes, truncated: out.truncated }
  })
  dev.handlers.set('node.tool.call', async (p) => {
    const t = toolMap.get(p.tool)
    if (!t) throw Object.assign(new Error('not declared'), { code: 'E_TOOL_NOT_DECLARED' })
    return { result: await t.run(p.args) }
  })
}

test('multi-hop superseded SSH relay adopts acceptances/proposals/bots and reads 39,265-byte report seamlessly', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-file-cont-')))
  const homeDir = join(root, 'home')
  const projectDocs = join(homeDir, 'projects', 'few-shot-RL', 'docs')
  const workspace = join(root, 'workspace')
  const vault = join(root, 'vault')
  const dataHome = join(root, 'node-home')
  const shellData = join(root, 'shell-data')
  mkdirSync(projectDocs, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(shellData, { recursive: true })

  const reportPath = join(projectDocs, 'data-efficient-rl-research-report.md')
  const reportText = makeLargeChineseReport(39_265)
  writeFileSync(reportPath, reportText, 'utf8')
  const locations = resolveLocations({ homeDir, userDataDir: shellData, args: { home: dataHome, vault, workspace } })

  const env = await makeEnv({ AA_VAULT: join(root, 'hub-vault'), AA_DATA_DIR: join(root, 'hub-data') })
  const clientToken = (await env.pairDevice('mac-ui', 'client', 'full')).token

  try {
    const relayMeta = {
      transport: 'ssh-relay',
      sshHost: 'devcloud-worker',
      sshUser: 'devuser',
      remoteHostname: 'worker-box-01',
      remoteHome: '/home/devuser',
    }

    // Gen 1 device (`old1`) pairs and creates project + acceptance card + proposal + bot row
    const gen1 = await env.pairDevice('devcloud-worker', 'device')
    const dev1 = new TestDevice(env, gen1.token, 'devcloud-worker')
    dev1.meta = relayMeta
    await dev1.connect()
    await waitFor(() => env.hub.isOnline(gen1.deviceId), 3000)

    const now = Date.now()
    await env.db.query(
      `INSERT INTO projects (id, name, slug, description, status, device_id, root_path, doc_path, created_at, updated_at)
       VALUES ($1,$2,$3,'','active',$4,$5,$6,$7,$7)`,
      ['prj_fewshot', 'few-shot-RL', 'few-shot-rl', gen1.deviceId, join(homeDir, 'projects', 'few-shot-RL'), 'projects/data-efficient-rl', now],
    )
    await env.db.query(
      `INSERT INTO proposals (id, title, goal, done_when, target, risk, status, content_hash, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'low','pending','hash_prop_old1',$6,$6)`,
      ['prop_old1', 'RL research', 'Read report', JSON.stringify(['done']), JSON.stringify({ mode: 'new', deviceId: gen1.deviceId, agentId: 'antigravity' }), now],
    )
    await env.db.query(
      `INSERT INTO acceptances (id, status, title, summary, files, images, created_at, updated_at)
       VALUES ($1,'pending',$2,$3,$4,$5,$6,$6)`,
      [
        'acc_report_1',
        '数据高效的 RL 调研报告',
        '39KB report ready',
        JSON.stringify([{ deviceId: gen1.deviceId, deviceName: 'devcloud-worker', path: reportPath, title: 'research report' }]),
        JSON.stringify([{ deviceId: gen1.deviceId, deviceName: 'devcloud-worker', path: join(projectDocs, 'fig.png') }]),
        now,
      ],
    )
    await env.db.query(
      `INSERT INTO bots (id, name, kind, memory_path, execution_mode, executor_kind, host_device_id, created_at, updated_at)
       VALUES ($1,$2,'custom','bots/memory/bot_on_gen1','local','local-cli',$3,$4,$4)`,
      ['bot_on_gen1', 'Gen1 Bot', gen1.deviceId, now],
    )

    // Simulate Gen 1 already revoked as superseded BEFORE acceptance adoption existed (multi-hop historical state!)
    dev1.close()
    await waitFor(() => !env.hub.isOnline(gen1.deviceId), 3000)
    await env.db.query(
      `UPDATE devices SET revoked_at = $2, revoked_reason = 'superseded_by_reconnected_device' WHERE id = $1`,
      [gen1.deviceId, now],
    )

    // Gen 2 connects and is later revoked too
    const gen2 = await env.pairDevice('devcloud-worker', 'device')
    const dev2 = new TestDevice(env, gen2.token, 'devcloud-worker')
    dev2.meta = relayMeta
    await dev2.connect()
    await waitFor(() => env.hub.isOnline(gen2.deviceId), 3000)
    dev2.close()
    await waitFor(() => !env.hub.isOnline(gen2.deviceId), 3000)
    // Manually reset acceptance back to gen1 to prove multi-hop + legacy already-superseded healing on Gen 3 connect!
    await env.db.query(
      `UPDATE acceptances SET files = $2, images = $3 WHERE id = $1`,
      [
        'acc_report_1',
        JSON.stringify([{ deviceId: gen1.deviceId, deviceName: 'devcloud-worker', path: reportPath, title: 'research report' }]),
        JSON.stringify([{ deviceId: gen1.deviceId, deviceName: 'devcloud-worker', path: join(projectDocs, 'fig.png') }]),
      ],
    )
    await env.db.query(`UPDATE proposals SET target = $2 WHERE id = $1`, ['prop_old1', JSON.stringify({ mode: 'new', deviceId: gen1.deviceId, agentId: 'antigravity' })])
    await env.db.query(`UPDATE bots SET host_device_id = $2 WHERE id = $1`, ['bot_on_gen1', gen1.deviceId])

    // Gen 3 (`dev3`) connects as the current live devcloud-worker device with real local file handlers
    const gen3 = await env.pairDevice('devcloud-worker', 'device')
    const dev3 = new TestDevice(env, gen3.token, 'devcloud-worker')
    dev3.meta = relayMeta
    attachRealLocalFileHandlers(dev3, homeDir, locations)
    await dev3.connect()
    await waitFor(() => env.hub.isOnline(gen3.deviceId), 3000)

    // 1. Verify DB adoption migrated acceptances.files, acceptances.images, proposals.target, and bots.host_device_id across 2 hops
    const accRow = (await env.db.query<{ files: any[]; images: any[] }>(`SELECT files, images FROM acceptances WHERE id = 'acc_report_1'`)).rows[0]!
    assert.equal(accRow.files[0].deviceId, gen3.deviceId, 'acceptances.files must migrate from multi-hop superseded deviceId')
    assert.equal(accRow.images[0].deviceId, gen3.deviceId, 'acceptances.images must migrate from multi-hop superseded deviceId')
    const propRow = (await env.db.query<{ target: any }>(`SELECT target FROM proposals WHERE id = 'prop_old1'`)).rows[0]!
    assert.equal(propRow.target.deviceId, gen3.deviceId, 'proposals.target must migrate to active deviceId')
    const botRow = (await env.db.query<{ host_device_id: string }>(`SELECT host_device_id FROM bots WHERE id = 'bot_on_gen1'`)).rows[0]!
    assert.equal(botRow.host_device_id, gen3.deviceId, 'bots.host_device_id must migrate to active deviceId')

    // 2. Even if a browser tab / localStorage still requests the OLD Gen 1 deviceId via /api/v1/devices/:oldId/files/raw,
    //    the Hub transparently resolves it to Gen 3 and returns the full 39,265-byte report verbatim!
    const rawRes = await fetch(
      `${env.base}/api/v1/devices/${encodeURIComponent(gen1.deviceId)}/files/raw?path=${encodeURIComponent(reportPath)}`,
      { headers: { authorization: `Bearer ${clientToken}` } },
    )
    assert.equal(rawRes.status, 200)
    const bodyText = await rawRes.text()
    assert.equal(Buffer.byteLength(bodyText, 'utf8'), 39_265)
    assert.equal(bodyText, reportText)

    // 3. Startup reconciliation heals a freshly-inserted legacy acceptance card pointing at gen1 without a reconnect
    await env.db.query(
      `INSERT INTO acceptances (id, status, title, summary, files, created_at, updated_at)
       VALUES ('acc_legacy_boot','pending','Legacy','Legacy', $1, $2, $2)`,
      [JSON.stringify([{ deviceId: gen1.deviceId, path: reportPath }]), now],
    )
    // Before startup heal runs, getAcceptanceView / listAcceptances already redirects view deviceId to gen3
    const viewBefore = await getAcceptanceView(env.db, 'acc_legacy_boot')
    assert.equal(viewBefore?.files?.[0]?.deviceId, gen3.deviceId)
    const listedBefore = await listAcceptances(env.db, { limit: 20 })
    assert.equal(listedBefore.find((a) => a.id === 'acc_legacy_boot')?.files?.[0]?.deviceId, gen3.deviceId)

    const startupRes = await env.hub.reconcileSupersededDevicesOnStartup()
    assert.ok(startupRes.acceptancesUpdated >= 1)
    const bootRow = (await env.db.query<{ files: any[] }>(`SELECT files FROM acceptances WHERE id = 'acc_legacy_boot'`)).rows[0]!
    assert.equal(bootRow.files[0].deviceId, gen3.deviceId)

    dev3.close()
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('file read endpoints strictly distinguish unpaired, revoked, offline, missing file, sensitive path, and preserve security gates', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-file-sec-')))
  const homeDir = join(root, 'home')
  const workspace = join(root, 'workspace')
  const vault = join(root, 'vault')
  const dataHome = join(root, 'node-home')
  const shellData = join(root, 'shell-data')
  mkdirSync(join(homeDir, '.ssh'), { recursive: true })
  mkdirSync(join(homeDir, '.aws'), { recursive: true })
  mkdirSync(join(homeDir, 'work'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(shellData, { recursive: true })

  const normalFile = join(homeDir, 'work', 'hello.md')
  const sshKey = join(homeDir, '.ssh', 'id_ed25519')
  const awsCred = join(homeDir, '.aws', 'credentials')
  const sealedFile = join(vault, 'sealed', 'secret.md')
  writeFileSync(normalFile, '# Hello normal file\n', 'utf8')
  writeFileSync(sshKey, 'PRIVATE-KEY', 'utf8')
  writeFileSync(awsCred, 'AWS-SECRET', 'utf8')
  writeFileSync(sealedFile, 'SEALED-SECRET', 'utf8')
  const locations = resolveLocations({ homeDir, userDataDir: shellData, args: { home: dataHome, vault, workspace } })

  const env = await makeEnv({ AA_VAULT: join(root, 'hub-vault'), AA_DATA_DIR: join(root, 'hub-data') })
  const clientToken = (await env.pairDevice('mac-ui', 'client', 'full')).token

  try {
    // Online device A (different identity)
    const pairA = await env.pairDevice('devcloud-worker', 'device')
    const devA = new TestDevice(env, pairA.token, 'devcloud-worker')
    devA.meta = { machineFingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    attachRealLocalFileHandlers(devA, homeDir, locations)
    await devA.connect()
    await waitFor(() => env.hub.isOnline(pairA.deviceId), 3000)

    // Revoked device B with SAME display name ("devcloud-worker") but DIFFERENT machineFingerprint
    const pairRevoked = await env.pairDevice('devcloud-worker', 'device')
    const devRev = new TestDevice(env, pairRevoked.token, 'devcloud-worker')
    devRev.meta = { machineFingerprint: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }
    await devRev.connect()
    await waitFor(() => env.hub.isOnline(pairRevoked.deviceId), 3000)
    devRev.close()
    await waitFor(() => !env.hub.isOnline(pairRevoked.deviceId), 3000)
    await env.auth.revokeDevice({ kind: 'admin' }, pairRevoked.deviceId, 'revoked by user')

    // Offline paired device C
    const pairOffline = await env.pairDevice('offline-box', 'device')

    // 1. Unpaired / unknown deviceId -> 404 E_NOT_FOUND + reason=device_not_found
    const rUnpaired = await env.http('GET', `/api/v1/devices/dev_never_existed/files/raw?path=${encodeURIComponent(normalFile)}`, { token: clientToken })
    assert.equal(rUnpaired.status, 404)
    assert.equal(rUnpaired.body.error.code, 'E_NOT_FOUND')
    assert.equal(rUnpaired.body.error.details?.reason, 'device_not_found')

    // 2. Truly revoked device (even with identical display name as online devA!) -> MUST STAY 403 E_FORBIDDEN + reason=device_revoked
    const rRevoked = await env.http('GET', `/api/v1/devices/${pairRevoked.deviceId}/files/raw?path=${encodeURIComponent(normalFile)}`, { token: clientToken })
    assert.equal(rRevoked.status, 403)
    assert.equal(rRevoked.body.error.code, 'E_FORBIDDEN')
    assert.equal(rRevoked.body.error.details?.reason, 'device_revoked')

    // 3. Paired offline device -> 503 E_DEVICE_OFFLINE + reason=device_offline
    const rOffline = await env.http('GET', `/api/v1/devices/${pairOffline.deviceId}/files/raw?path=${encodeURIComponent(normalFile)}`, { token: clientToken })
    assert.equal(rOffline.status, 503)
    assert.equal(rOffline.body.error.code, 'E_DEVICE_OFFLINE')
    assert.equal(rOffline.body.error.details?.reason, 'device_offline')

    // 4. Online device, missing file -> 404 E_NOT_FOUND + reason=file_not_found
    const missingPath = join(homeDir, 'work', 'does-not-exist.md')
    const rMissing = await env.http('GET', `/api/v1/devices/${pairA.deviceId}/files/raw?path=${encodeURIComponent(missingPath)}`, { token: clientToken })
    assert.equal(rMissing.status, 404)
    assert.equal(rMissing.body.error.code, 'E_NOT_FOUND')
    assert.equal(rMissing.body.error.details?.reason, 'file_not_found')

    // 5. Online device, protected sensitive paths -> MUST STAY 403 E_FORBIDDEN with sensitive_* reason
    for (const [label, secretPath, expectedReason] of [
      ['~/.ssh', sshKey, 'sensitive_home_path'],
      ['~/.aws', awsCred, 'sensitive_home_path'],
      ['/etc/shadow', '/etc/shadow', 'sensitive_system_path'],
      ['vault/sealed', sealedFile, 'sealed_vault_path'],
    ] as const) {
      const rSec = await env.http('GET', `/api/v1/devices/${pairA.deviceId}/files/raw?path=${encodeURIComponent(secretPath)}`, { token: clientToken })
      assert.equal(rSec.status, 403, `${label} must stay forbidden`)
      assert.equal(rSec.body.error.code, 'E_FORBIDDEN')
      assert.equal(rSec.body.error.details?.reason, expectedReason)
    }

    // 6. Online device, normal file -> 200 OK
    const rOk = await fetch(
      `${env.base}/api/v1/devices/${encodeURIComponent(pairA.deviceId)}/files/raw?path=${encodeURIComponent(normalFile)}`,
      { headers: { authorization: `Bearer ${clientToken}` } },
    )
    assert.equal(rOk.status, 200)
    assert.equal(await rOk.text(), '# Hello normal file\n')

    // 7. Gate 1 preserved: agent-scope bot token still rejected on client file route with 403 E_FORBIDDEN
    const botTok = await env.auth.issueCustomBotToken({ kind: 'admin' }, { agentId: 'bot_sec_test' })
    const rBot = await env.http('GET', `/api/v1/devices/${pairA.deviceId}/files/raw?path=${encodeURIComponent(normalFile)}`, { token: botTok.token })
    assert.equal(rBot.status, 403)
    assert.equal(rBot.body.error.code, 'E_FORBIDDEN')

    devA.close()
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Chief & Project Bot device_call(fs.read) paginate 39,265-byte Chinese report cleanly while enforcing strict project device scope', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-chief-fsread-')))
  const homeDir = join(root, 'home')
  const projectDir = join(homeDir, 'projects', 'few-shot-RL')
  const docsDir = join(projectDir, 'docs')
  const workspace = join(root, 'workspace')
  const vault = join(root, 'vault')
  const dataHome = join(root, 'node-home')
  const shellData = join(root, 'shell-data')
  mkdirSync(docsDir, { recursive: true })
  mkdirSync(join(homeDir, '.ssh'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(vault, { recursive: true })
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(shellData, { recursive: true })

  const reportPath = join(docsDir, 'data-efficient-rl-research-report.md')
  const reportText = makeLargeChineseReport(39_265)
  writeFileSync(reportPath, reportText, 'utf8')
  writeFileSync(join(homeDir, '.ssh', 'id_rsa'), 'SUPER-SECRET-KEY', 'utf8')
  const locations = resolveLocations({ homeDir, userDataDir: shellData, args: { home: dataHome, vault, workspace } })

  const env = await makeEnv({ AA_VAULT: join(root, 'hub-vault'), AA_DATA_DIR: join(root, 'hub-data') })

  try {
    const relayMeta = {
      transport: 'ssh-relay',
      sshHost: 'devcloud-worker',
      sshUser: 'devuser',
      remoteHostname: 'worker-box-01',
      remoteHome: '/home/devuser',
    }
    // Old superseded device + new active device for devcloud-worker
    const oldPair = await env.pairDevice('devcloud-worker', 'device')
    const oldDev = new TestDevice(env, oldPair.token, 'devcloud-worker')
    oldDev.meta = relayMeta
    await oldDev.connect()
    await waitFor(() => env.hub.isOnline(oldPair.deviceId), 3000)
    oldDev.close()
    await waitFor(() => !env.hub.isOnline(oldPair.deviceId), 3000)

    const curPair = await env.pairDevice('devcloud-worker', 'device')
    const curDev = new TestDevice(env, curPair.token, 'devcloud-worker')
    curDev.meta = relayMeta
    attachRealLocalFileHandlers(curDev, homeDir, locations)
    await curDev.connect()
    await waitFor(() => env.hub.isOnline(curPair.deviceId), 3000)

    // Unrelated Mac device for Project B
    const macPair = await env.pairDevice('user-mac', 'device')
    const macDev = new TestDevice(env, macPair.token, 'user-mac')
    macDev.meta = { machineFingerprint: 'cccccccccccccccccccccccccccccccc' }
    attachRealLocalFileHandlers(macDev, homeDir, locations)
    await macDev.connect()
    await waitFor(() => env.hub.isOnline(macPair.deviceId), 3000)

    // Create Project A (bound to devcloud) & Project B (bound to user-mac) with Project Bot tokens
    const now = Date.now()
    await env.db.query(
      `INSERT INTO projects (id, name, slug, description, status, device_id, root_path, bot_agent_id, created_at, updated_at)
       VALUES ($1,'few-shot-RL','few-shot-rl','','active',$2,$3,'bot_proj_a',$4,$4)`,
      ['prj_a', curPair.deviceId, projectDir, now],
    )
    await env.db.query(
      `INSERT INTO projects (id, name, slug, description, status, device_id, root_path, bot_agent_id, created_at, updated_at)
       VALUES ($1,'anywhereai','anywhereai','','active',$2,$3,'bot_proj_b',$4,$4)`,
      ['prj_b', macPair.deviceId, workspace, now],
    )
    for (const botId of ['bot_proj_a', 'bot_proj_b']) {
      await env.db.query(`INSERT INTO agent_tool_policies (agent_id, tool, allowed, updated_at) VALUES ($1, 'device_call', true, $2)`, [botId, now])
    }
    const tokA = await env.auth.issueProjectBotToken({ kind: 'admin' }, { agentId: 'bot_proj_a', projectId: 'prj_a', deviceId: curPair.deviceId })
    const tokB = await env.auth.issueProjectBotToken({ kind: 'admin' }, { agentId: 'bot_proj_b', projectId: 'prj_b', deviceId: macPair.deviceId })
    const principalA = await env.auth.authenticate(tokA.token, '127.0.0.1', { allowAgent: true })
    const principalB = await env.auth.authenticate(tokB.token, '127.0.0.1', { allowAgent: true })

    // 1. Chief reads full 39,265-byte Chinese report via device_call(fs.read) even using the stale oldPair.deviceId!
    let assembled = ''
    let offset = 0
    let pages = 0
    for (;;) {
      const out = await env.core.chief.router.call('device_call', {
        device: oldPair.deviceId,
        tool: 'fs.read',
        args: { path: reportPath, offset },
      }, { kind: 'admin' })
      assert.equal(out.ok, true, JSON.stringify(out))
      assert.notEqual((out as any).truncated, true, 'device_call must not blindly chop fs.read via capResult')
      const res = (out as any).result
      assert.equal(res.totalBytes, 39_265)
      assert.ok(!res.text.includes('\uFFFD'), 'chunked UTF-8 text must never contain replacement characters')
      assembled += res.text
      pages++
      if (res.eof) break
      assert.equal(typeof res.nextOffset, 'number')
      assert.ok(res.nextOffset > offset)
      offset = res.nextOffset
      assert.ok(pages < 10, 'must complete within a few chunks')
    }
    assert.equal(pages, 2, '39,265 bytes should read cleanly in 2 chunks at 20 KB cap')
    assert.equal(assembled, reportText, 'reassembled 39,265-byte Chinese report must match byte-for-byte')

    // 2. Project Bot A (bound to devcloud) can read via its stale oldPair.deviceId (same physical host = its bound device)
    const botARes = await env.core.chief.router.call('device_call', {
      device: oldPair.deviceId,
      tool: 'fs.read',
      args: { path: reportPath, offset: 0, maxBytes: 1024 },
    }, principalA)
    assert.equal(botARes.ok, true, JSON.stringify(botARes))
    assert.ok((botARes as any).result.text.startsWith('# 个人 PC 自部署 Agent'))

    // 3. Project Bot B (bound to user-mac) MUST NOT access devcloud via either oldPair.deviceId or curPair.deviceId!
    for (const forbiddenDev of [oldPair.deviceId, curPair.deviceId]) {
      const botBRes = await env.core.chief.router.call('device_call', {
        device: forbiddenDev,
        tool: 'fs.read',
        args: { path: reportPath },
      }, principalB)
      assert.equal(botBRes.ok, false)
      assert.equal((botBRes as any).code, 'E_FORBIDDEN')
      assert.equal((botBRes as any).details?.reason, 'device_scope_forbidden')
    }

    // 4. Chief calling fs.read on ~/.ssh/id_rsa is STILL blocked by Gate 4 path guard!
    const secRes = await env.core.chief.router.call('device_call', {
      device: curPair.deviceId,
      tool: 'fs.read',
      args: { path: join(homeDir, '.ssh', 'id_rsa') },
    }, { kind: 'admin' })
    assert.equal(secRes.ok, false)
    assert.equal((secRes as any).code, 'E_FORBIDDEN')

    curDev.close()
    macDev.close()
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})
