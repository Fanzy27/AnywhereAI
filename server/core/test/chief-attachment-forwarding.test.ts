/**
 * End-to-end attachment forwarding through Chief & Project Bot MCP tools (`agent_send`, `project_dispatch`).
 * Verifies:
 * 1) Reusing an existing Hub `attachment_id` (or `/api/v1/attachments/<id>` ref) forwards the attachment
 *    across devices so the target DeviceNode downloads it into its own temporary attachment directory.
 * 2) Staging a local file from a paired source device (`{ path, device }`) streams binary chunks via
 *    `node.file.stat` + `node.file.read_chunk`, persists into Hub AttachmentStore, pins, and delivers to the target device.
 * 3) `project_dispatch` forwards attachments to a Project Bot, and a Project Bot can forward Hub `attachment_id`s
 *    to its project worker agents while still respecting device scope for `path` reads.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, nodeHello, type Env } from './helpers.ts'

let tmpDir: string
let env: Env
let srcDev: TestDevice
let dstDev: TestDevice
let srcDevId: string
let dstDevId: string
let chiefToken: string
let clientWriteToken: string
const lastSentByDevice = new Map<string, Array<any>>()

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
const SRC_LOCAL_IMG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 0x33, 0x44])

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'super',
  name,
})

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'deepseek-flash' },
})

async function mcpCall(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  return res.body.result.structuredContent
}

function wireCommonHandlers(dev: TestDevice, label: string, files: Record<string, Buffer> = {}) {
  let seq = 0
  const fileMtimeMs = 1_700_000_000_000
  const sessions = new Map<string, Record<string, unknown>>()
  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: label, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.session.open', (p: any) => {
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
  dev.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    const list = lastSentByDevice.get(label) ?? []
    list.push(p)
    lastSentByDevice.set(label, list)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.bot.create', (p: any) => ({
    agent: botDecl(`bot_att_${++seq}`, p.name),
  }))
  dev.handlers.set('node.bot.delete', () => ({ deleted: true }))
  dev.handlers.set('node.file.stat', (p: any) => {
    const filePath = String(p.path)
    const buf = files[filePath]
    if (!buf) {
      throw Object.assign(new Error('file not found'), { code: 'E_NOT_FOUND' })
    }
    return {
      path: filePath,
      kind: 'file',
      size: buf.length,
      mtimeMs: fileMtimeMs,
      mimeType: filePath.endsWith('.png') ? 'image/png' : 'application/octet-stream',
    }
  })
  dev.handlers.set('node.file.read_chunk', (p: any) => {
    const filePath = String(p.path)
    const buf = files[filePath]
    if (!buf) throw Object.assign(new Error('not found'), { code: 'E_NOT_FOUND' })
    const offset = Number(p.offset ?? 0)
    const length = Number(p.maxBytes ?? p.length ?? buf.length)
    const slice = buf.subarray(offset, offset + length)
    return {
      path: filePath,
      offset,
      bytesRead: slice.length,
      size: buf.length,
      mtimeMs: fileMtimeMs,
      eof: offset + slice.length >= buf.length,
      contentBase64: slice.toString('base64'),
    }
  })
}

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-chief-att-fwd-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir, AA_CHIEF_ASK_PER_HOUR: '1000', AA_CHIEF_MAX_INFLIGHT: '1000' })

  const srcPair = await env.pairDevice('chief-host')
  srcDevId = srcPair.deviceId
  srcDev = new TestDevice(env, srcPair.token, 'chief-host')
  srcDev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude-src')]
  wireCommonHandlers(srcDev, 'src', {
    '/var/lib/anywhereai-chief/home/attachments/ses_1/local-diagram.png': SRC_LOCAL_IMG,
  })
  await srcDev.connect()
  await srcDev.upsertSession('ses_chief_main', { agentId: 'chief', startedBy: 'you', title: 'Chief' })

  const dstPair = await env.pairDevice('mac-workstation')
  dstDevId = dstPair.deviceId
  dstDev = new TestDevice(env, dstPair.token, 'mac-workstation')
  dstDev.agents = [cliDecl('claude-mac')]
  wireCommonHandlers(dstDev, 'dst')
  await dstDev.connect()

  const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  chiefToken = (await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: chiefCode.pairingCode,
    device: { id: 'chief-mcp', name: 'chief-mcp', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')).deviceToken

  const cw = await env.pairDevice('web-ui', 'client', 'write')
  clientWriteToken = cw.token
})

after(async () => {
  srcDev.close()
  dstDev.close()
  ;(env.app.server as { closeAllConnections?: () => void }).closeAllConnections?.()
  await env.close()
  await stopShared()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('agent_send forwards existing Hub attachment_id and /api/v1/attachments/<id> across devices and pins for target download', async () => {
  lastSentByDevice.clear()

  // User uploads screenshot to Hub (as Web UI does before sending to Chief)
  const up = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWriteToken}`,
      'content-type': 'image/png',
      'x-attachment-name': 'bug-screenshot.png',
      'x-attachment-kind': 'image',
    },
    body: PNG_BYTES,
  })
  assert.equal(up.status, 201)
  const uploaded = ((await up.json()) as { attachment: { id: string; ref: string } }).attachment

  // Chief (even on a text-only model like ds-4.1-flash) forwards it to mac-workstation via agent_send
  const res = await mcpCall(chiefToken, 'agent_send', {
    device: dstDevId,
    agent: 'claude-mac',
    session: 'new',
    cwd: '/Users/dev/app',
    message: 'Inspect this UI bug screenshot and fix the alignment.',
    attachments: [uploaded.id],
    request_id: 'fwd_hub_id_1',
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(Array.isArray(res.attachments), true)
  assert.equal(res.attachments.length, 1)
  assert.equal(res.attachments[0].id, uploaded.id)
  assert.equal(res.attachments[0].name, 'bug-screenshot.png')
  assert.equal(res.attachments[0].kind, 'image')

  // Verify target device received the attachment metadata on node.session.send
  const sent = lastSentByDevice.get('dst') ?? []
  assert.equal(sent.length, 1)
  assert.equal(sent[0].attachments.length, 1)
  assert.equal(sent[0].attachments[0].id, uploaded.id)
  assert.equal(sent[0].attachments[0].ref, `/api/v1/attachments/${uploaded.id}`)
  assert.equal(sent[0].attachments[0].mediaType, 'image/png')

  // Target device can download the exact binary bytes from Hub using its device token (simulating AttachmentCache.prepare)
  const dl = await fetch(`${env.base}${sent[0].attachments[0].ref}`, {
    headers: { authorization: `Bearer ${dstDev.token}` },
  })
  assert.equal(dl.status, 200)
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PNG_BYTES)

  // Also accept full ref path `/api/v1/attachments/<id>`
  const res2 = await mcpCall(chiefToken, 'agent_send', {
    session: res.session_id,
    message: 'Second pass with the same image.',
    attachments: [uploaded.ref],
    request_id: 'fwd_hub_ref_2',
  })
  assert.equal(res2.ok, true, JSON.stringify(res2))
  assert.equal(res2.attachments[0].id, uploaded.id)
})

test('agent_send stages a file from a paired device path into Hub AttachmentStore and forwards it to another device', async () => {
  lastSentByDevice.clear()

  // Also verify omitting `device` defaults to the Chief host device (`srcDevId`)!
  const res = await mcpCall(chiefToken, 'agent_send', {
    device: dstDevId,
    agent: 'claude-mac',
    session: 'new',
    cwd: '/Users/dev/app',
    message: 'Analyze the diagram generated on chief-host.',
    attachments: [{
      path: '/var/lib/anywhereai-chief/home/attachments/ses_1/local-diagram.png',
    }],
    request_id: 'fwd_dev_path_1',
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.attachments.length, 1)
  assert.equal(res.attachments[0].name, 'local-diagram.png')
  assert.equal(res.attachments[0].kind, 'image')
  assert.equal(res.attachments[0].media_type, 'image/png')

  const sent = lastSentByDevice.get('dst') ?? []
  assert.equal(sent.length, 1)
  assert.equal(sent[0].attachments.length, 1)
  assert.equal(sent[0].attachments[0].mediaType, 'image/png')
  const forwardedRef = sent[0].attachments[0].ref as string
  assert.match(forwardedRef, /^\/api\/v1\/attachments\/att_/)

  // Target device downloads the staged file bytes -> exact match with SRC_LOCAL_IMG
  const dl = await fetch(`${env.base}${forwardedRef}`, {
    headers: { authorization: `Bearer ${dstDev.token}` },
  })
  assert.equal(dl.status, 200)
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), SRC_LOCAL_IMG)
})

test('project_dispatch forwards attachments to Project Bot and Project Bot forwards them to worker agent (while device scope still applies)', async () => {
  lastSentByDevice.clear()

  const created = await env.http('POST', '/api/v1/projects', {
    body: {
      deviceId: dstDevId,
      rootPath: '/Users/dev/app',
      name: 'Multimodal Project',
      enableBot: true,
      docMode: 'none',
      defaultAgentId: 'claude-mac',
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const prj = created.body.project

  const prov = await env.http('POST', '/api/v1/chief/project-bot', {
    token: chiefToken,
    body: { agentId: prj.botAgentId, projectId: prj.id },
  })
  const botToken = prov.body.token as string

  const up = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWriteToken}`,
      'content-type': 'image/png',
      'x-attachment-name': 'spec-mockup.png',
    },
    body: PNG_BYTES,
  })
  const att = ((await up.json()) as { attachment: { id: string } }).attachment

  // 1) Chief dispatches goal + screenshot to Managed Project Bot (bot lives on srcDev, project lives on dstDev)
  const disp = await mcpCall(chiefToken, 'project_dispatch', {
    project: prj.id,
    goal: 'Implement the attached mockup',
    attachments: [att.id],
    request_id: 'pd_att_1',
  })
  assert.equal(disp.ok, true, JSON.stringify(disp))
  assert.equal(disp.attachments.length, 1)
  assert.equal(disp.attachments[0].id, att.id)

  const srcSends = lastSentByDevice.get('src') ?? []
  assert.equal(srcSends.length, 1)
  assert.equal(srcSends[0].sessionId, prj.botSessionId)
  assert.equal(srcSends[0].attachments[0].id, att.id)

  // 2) Project Bot forwards the same Hub attachment_id to its project worker agent on dstDev
  const workerSend = await mcpCall(botToken, 'agent_send', {
    agent: 'claude-mac',
    session: 'new',
    message: 'Build the component from this mockup.',
    attachments: [att.id],
    reply_to: 'bot',
    request_id: 'bot_fwd_att_1',
  })
  assert.equal(workerSend.ok, true, JSON.stringify(workerSend))
  assert.equal(workerSend.attachments[0].id, att.id)
  const dstSends = lastSentByDevice.get('dst') ?? []
  assert.equal(dstSends.length, 1)
  assert.equal(dstSends[0].attachments[0].id, att.id)

  // 3) Project Bot cannot read a file path from an unauthorized third device
  const thirdPair = await env.pairDevice('other-laptop')
  const thirdDev = new TestDevice(env, thirdPair.token, 'other-laptop')
  thirdDev.agents = [cliDecl('claude-other')]
  wireCommonHandlers(thirdDev, 'third', { '/tmp/secret.png': SRC_LOCAL_IMG })
  await thirdDev.connect()
  try {
    const crossDevDenied = await mcpCall(botToken, 'agent_send', {
      agent: 'claude-mac',
      session: workerSend.session_id,
      message: 'Read unauthorized device file',
      attachments: [{
        device: thirdPair.deviceId,
        path: '/tmp/secret.png',
      }],
      request_id: 'bot_cross_dev_denied',
    })
    assert.equal(crossDevDenied.ok, false)
    assert.equal(crossDevDenied.code, 'E_FORBIDDEN')
  } finally {
    thirdDev.close()
  }

  // 4) Nonexistent attachment_id returns E_NOT_FOUND
  const missing = await mcpCall(chiefToken, 'agent_send', {
    device: dstDevId,
    agent: 'claude-mac',
    session: 'new',
    cwd: '/Users/dev/unmanaged',
    message: 'Missing image',
    attachments: ['att_does_not_exist'],
    request_id: 'missing_att_1',
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'E_NOT_FOUND')
})

test('agent_send resolves same-session cached attachment path via Hub AttachmentStore (without relaxing device path-guard) and blocks cross-session path forgery', async () => {
  lastSentByDevice.clear()

  // Upload two separate images: one pinned to Chief's own session (`ses_chief_main`), one pinned to another private session
  const upOwn = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWriteToken}`,
      'content-type': 'image/png',
      'x-attachment-name': 'chief-shot.png',
      'x-attachment-kind': 'image',
    },
    body: PNG_BYTES,
  })
  assert.equal(upOwn.status, 201)
  const ownAtt = ((await upOwn.json()) as { attachment: { id: string; ref: string } }).attachment
  await env.hub.attachments!.verifyAndPin('ses_chief_main', [{
    id: ownAtt.id,
    name: 'chief-shot.png',
    kind: 'image',
    mediaType: 'image/png',
    size: PNG_BYTES.length,
    ref: ownAtt.ref,
  }])

  await srcDev.upsertSession('ses_private_other', { agentId: 'claude-src', startedBy: 'you', title: 'Private' })
  const upOther = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWriteToken}`,
      'content-type': 'image/png',
      'x-attachment-name': 'private-secret.png',
      'x-attachment-kind': 'image',
    },
    body: SRC_LOCAL_IMG,
  })
  assert.equal(upOther.status, 201)
  const otherAtt = ((await upOther.json()) as { attachment: { id: string; ref: string } }).attachment
  await env.hub.attachments!.verifyAndPin('ses_private_other', [{
    id: otherAtt.id,
    name: 'private-secret.png',
    kind: 'image',
    mediaType: 'image/png',
    size: SRC_LOCAL_IMG.length,
    ref: otherAtt.ref,
  }])

  // 1) Same-session cached path (macOS ~/.anywhereai/attachments/<callerSession>/<attId>_<name>) resolves directly
  //    from Hub AttachmentStore WITHOUT calling node.file.stat on srcDev (which does not serve this path!)
  const okOwnMac = await mcpCall(chiefToken, 'agent_send', {
    device: dstDevId,
    agent: 'claude-mac',
    session: 'new',
    cwd: '/Users/dev/unmanaged-same-session',
    message: 'Forward own macOS cached attachment path',
    attachments: [{
      path: `/Users/alice/.anywhereai/attachments/ses_chief_main/${ownAtt.id}_chief-shot.png`,
    }],
    request_id: 'fwd_same_session_mac_1',
  })
  assert.equal(okOwnMac.ok, true, JSON.stringify(okOwnMac))
  assert.equal(okOwnMac.attachments.length, 1)
  assert.equal(okOwnMac.attachments[0].id, ownAtt.id)

  // 2) Same-session Linux server cached path (/var/lib/anywhereai-chief/home/attachments/<callerSession>/<attId>_<name>.norm.jpg)
  const okOwnSrv = await mcpCall(chiefToken, 'agent_send', {
    session: okOwnMac.session_id,
    message: 'Forward own server cached attachment path',
    attachments: [{
      path: `/var/lib/anywhereai-chief/home/attachments/ses_chief_main/${ownAtt.id}_chief-shot.png.norm.jpg`,
    }],
    request_id: 'fwd_same_session_srv_1',
  })
  assert.equal(okOwnSrv.ok, true, JSON.stringify(okOwnSrv))
  assert.equal(okOwnSrv.attachments[0].id, ownAtt.id)

  // 3) Cross-session cached path targeting another session's folder MUST fail with E_FORBIDDEN
  const crossDir = await mcpCall(chiefToken, 'agent_send', {
    session: okOwnMac.session_id,
    message: 'Attempt cross-session folder steal',
    attachments: [{
      path: `/Users/alice/.anywhereai/attachments/ses_private_other/${otherAtt.id}_private-secret.png`,
    }],
    request_id: 'fwd_cross_dir_denied_1',
  })
  assert.equal(crossDir.ok, false)
  assert.equal(crossDir.code, 'E_FORBIDDEN')

  // 4) Forged path putting another session's attId inside caller's own session folder MUST ALSO fail with E_FORBIDDEN
  const forgedSameDir = await mcpCall(chiefToken, 'agent_send', {
    session: okOwnMac.session_id,
    message: 'Attempt forged attId in own session dir',
    attachments: [{
      path: `/Users/alice/.anywhereai/attachments/ses_chief_main/${otherAtt.id}_private-secret.png`,
    }],
    request_id: 'fwd_forged_att_denied_1',
  })
  assert.equal(forgedSameDir.ok, false)
  assert.equal(forgedSameDir.code, 'E_FORBIDDEN')
})
