/**
 * End-to-end integration tests for all 6 cloud connectors (WeChat ClawBot, Feishu, IMAP/Gmail,
 * Telegram, Slack, Discord) + WeFlow local-device dual-placement sync (real DeviceNode WS + PG16).
 * Uses local mock protocol servers only; no external network or real user accounts.
 */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type RequestListener, type Server } from 'node:http'
import * as net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { makeEnv, stopShared, TestDevice, nodeHello, type Env } from './helpers.ts'
import { encodeFeishuFrame, decodeFeishuFrame } from '../src/sources/connectors/feishu.ts'
import { decodeImapUtf7, decodeRfc2047, parseRfc822 } from '../src/sources/connectors/imap.ts'
import { probeWeFlow, syncWeFlow } from '../../../node/src/sources/weflow.ts'
import { LocalSourceManager } from '../../../node/src/sources/manager.ts'
// @ts-ignore standalone ESM bridge
import { runWeFlowSyncCycle } from '../../../bridges/weflow-bridge.mjs'

let env: Env
let temp: string

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'aa-connectors-test-'))
  env = await makeEnv({ AA_DATA_DIR: join(temp, 'data') })
})

after(async () => {
  await env.close()
  await stopShared()
  if (temp) await rm(temp, { recursive: true, force: true })
})

async function listenHttp(handler: RequestListener): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { server, url: `http://127.0.0.1:${port}`, port }
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error('waitFor timed out')
}

test('provider capability catalogue exposes non-callback cloud options, dual WeChat options, and IMAP presets', async () => {
  const r = await env.http('GET', '/api/v1/sources/providers')
  assert.equal(r.status, 200)
  const platforms = r.body.platforms as Array<{
    kind: string
    providers: Array<{ id: string; placement: string; recommended?: boolean; oauthProvider?: string }>
  }>
  const wechat = platforms.find((p) => p.kind === 'wechat')
  assert.ok(wechat)
  assert.ok(wechat.providers.some((p) => p.id === 'wechat_clawbot' && p.placement === 'cloud'))
  assert.ok(wechat.providers.some((p) => p.id === 'wechat_weflow' && p.placement === 'local_device'))
  assert.ok(wechat.providers.some((p) => p.id === 'external_bridge' && p.placement === 'bridge'))
  for (const k of ['feishu', 'email', 'telegram', 'slack', 'discord']) {
    assert.ok(platforms.some((p) => p.kind === k), `missing platform ${k}`)
  }
  assert.equal(platforms.some((p) => p.kind === 'outlook'), false, 'callback-only outlook card should not be advertised')
  for (const plat of platforms) {
    for (const prov of plat.providers) {
      assert.equal(prov.oauthProvider, undefined, `unexpected callback OAuth provider ${prov.id} on ${plat.kind}`)
      assert.ok(!prov.id.endsWith('_oauth'), `unexpected callback OAuth provider id ${prov.id}`)
    }
  }
  assert.equal(platforms.find((p) => p.kind === 'email')?.providers[0]?.id, 'imap')
  assert.equal(platforms.find((p) => p.kind === 'feishu')?.providers[0]?.id, 'feishu_app')
  assert.equal(platforms.find((p) => p.kind === 'slack')?.providers[0]?.id, 'slack_socket')
  assert.equal(platforms.find((p) => p.kind === 'discord')?.providers[0]?.id, 'discord_bot')
  assert.ok((r.body.imapPresets as Array<{ id: string }>).some((p) => p.id === 'gmail'))
})

test('WeChat ClawBot: QR login claim keeps botToken server-side, long-polls messages, handles -14 expiry & re-auth', async () => {
  let qrPollStep = 0
  let expireSession = false
  let updateCall = 0
  const ilink = await listenHttp((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/ilink/bot/get_bot_qrcode') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, qrcode: 'qr_tok_1', qrcode_img_content: 'https://weixin.qq.com/qr/demo123' }))
      return
    }
    if (u.pathname === '/ilink/bot/get_qrcode_status') {
      qrPollStep++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (qrPollStep === 1) {
        res.end(JSON.stringify({ status: 'wait' }))
      } else if (qrPollStep === 2) {
        res.end(JSON.stringify({ status: 'scaned' }))
      } else {
        res.end(JSON.stringify({
          status: 'confirmed',
          baseurl: ilink.url,
          bot_token: 'cb_secret_token_xyz999',
          ilink_bot_id: 'bot_demo_01',
          ilink_user_id: 'wxuser_owner_01',
        }))
      }
      return
    }
    if (u.pathname === '/ilink/bot/getupdates') {
      assert.equal(req.headers['authorizationtype'], 'ilink_bot_token')
      assert.ok(String(req.headers['authorization']).startsWith('Bearer cb_secret_token_'))
      assert.ok(req.headers['x-wechat-uin'])
      updateCall++
      if (expireSession) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ret: -14, errmsg: 'session expired' }))
        return
      }
      if (updateCall === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ret: 0,
          get_updates_buf: 'buf_cursor_1',
          msgs: [
            {
              message_id: 'm_1001',
              from_user_id: 'wxuser_owner_01',
              create_time_ms: 1764151000000,
              message_type: 1,
              item_list: [
                { type: 1, text_item: { text: 'Remember to ship release notes tomorrow' } },
                { type: 3, voice_item: { text: 'Voice memo: call Alex at 3pm' } },
              ],
            },
            {
              message_id: 'm_bot_echo',
              from_user_id: 'bot_demo_01',
              create_time_ms: 1764151001000,
              message_type: 2,
              item_list: [{ type: 1, text_item: { text: 'Bot reply ignored' } }],
            },
          ],
        }))
      } else {
        // Return empty quickly after cursor advances
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ret: 0, get_updates_buf: 'buf_cursor_1', msgs: [] }))
          }
        }, 120)
      }
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const start = await env.http('POST', '/api/v1/sources/connectors/wechat-clawbot/qr', { body: { baseUrl: ilink.url } })
    assert.equal(start.status, 200)
    assert.equal(start.body.qrcodeImgContent, 'https://weixin.qq.com/qr/demo123')
    const loginId = start.body.loginId as string

    const p1 = await env.http('GET', `/api/v1/sources/connectors/wechat-clawbot/qr/${loginId}`)
    assert.equal(p1.body.status, 'wait')
    const p2 = await env.http('GET', `/api/v1/sources/connectors/wechat-clawbot/qr/${loginId}`)
    assert.equal(p2.body.status, 'scaned')
    const p3 = await env.http('GET', `/api/v1/sources/connectors/wechat-clawbot/qr/${loginId}`)
    assert.equal(p3.body.status, 'confirmed')
    assert.ok(p3.body.claimToken)
    // Raw botToken must never be sent to the browser!
    assert.ok(!JSON.stringify(p3.body).includes('cb_secret_token_xyz999'))

    const created = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'wechat',
        name: 'WeChat ClawBot',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'wechat_clawbot',
        cloudAnalysis: true,
        connectorConfig: { pollTimeoutMs: 1000 },
        connectorSecret: { clawbotClaimToken: p3.body.claimToken },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string
    assert.equal(created.body.source.hasSecret, true)
    assert.equal(created.body.source.analysisState, 'active')
    assert.ok(!JSON.stringify(created.body).includes('cb_secret_token_xyz999'))

    // Verify encrypted at rest in DB
    const row = (await env.db.query<{ connector_secret_enc: string }>('SELECT connector_secret_enc FROM information_sources WHERE id=$1', [srcId])).rows[0]!
    assert.ok(row.connector_secret_enc.startsWith('v1:'))
    assert.ok(!row.connector_secret_enc.includes('cb_secret_token_xyz999'))

    // Wait for cloud runner to ingest message from getupdates
    await waitFor(async () => {
      const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
      return evs.body.events.length === 1
    })
    const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
    assert.ok(evs.body.events[0].text.includes('Remember to ship release notes tomorrow'))
    assert.ok(evs.body.events[0].text.includes('Voice memo: call Alex at 3pm'))

    // Simulate -14 session expiry -> transitions to auth_required
    expireSession = true
    await waitFor(async () => {
      const list = await env.http('GET', '/api/v1/sources')
      const s = list.body.sources.find((x: { id: string }) => x.id === srcId)
      return s?.state === 'auth_required'
    })

    // Re-authenticate existing source with a new QR scan
    expireSession = false
    qrPollStep = 2
    const qr2 = await env.http('POST', '/api/v1/sources/connectors/wechat-clawbot/qr', { body: { baseUrl: ilink.url } })
    const reauth = await env.http('GET', `/api/v1/sources/connectors/wechat-clawbot/qr/${qr2.body.loginId}?sourceId=${srcId}`)
    assert.equal(reauth.body.reconnected, true)

    await waitFor(async () => {
      const list = await env.http('GET', '/api/v1/sources')
      const s = list.body.sources.find((x: { id: string }) => x.id === srcId)
      return s?.state === 'fresh'
    })

    assert.ok(!env.logs.join('').includes('cb_secret_token_xyz999'))
    await env.http('DELETE', `/api/v1/sources/${srcId}`)
  } finally {
    ilink.server.closeAllConnections?.()
    await new Promise<void>((r) => ilink.server.close(() => r()))
  }
})

test('Feishu connector: REST chat discovery + protobuf WebSocket real-time event & ACK', async () => {
  let ackReceived = false
  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, tenant_access_token: 't_feishu_secret_tok', expire: 7200 }))
      return
    }
    if (u.pathname === '/open-apis/im/v1/chats') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        code: 0,
        data: {
          items: [
            { chat_id: 'oc_group_alpha', name: 'Alpha Release', chat_mode: 'group' },
            { chat_id: 'oc_group_noise', name: 'Random Chat', chat_mode: 'group' },
          ],
          has_more: false,
        },
      }))
      return
    }
    if (u.pathname === '/open-apis/im/v1/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        code: 0,
        data: {
          items: [
            {
              message_id: 'om_hist_1',
              msg_type: 'text',
              create_time: '1764151000000',
              sender: { id: 'ou_alice', sender_type: 'user' },
              body: { content: JSON.stringify({ text: 'Historical Feishu message' }) },
            },
          ],
        },
      }))
      return
    }
    if (u.pathname === '/callback/ws/endpoint') {
      const port = (server.address() as { port: number }).port
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        code: 0,
        data: {
          URL: `ws://127.0.0.1:${port}/ws?service_id=42`,
          ClientConfig: { PingInterval: 30 },
        },
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const f = decodeFeishuFrame(new Uint8Array(data as Buffer))
      if (f.method === 1 && f.payload.length > 0) {
        const ack = JSON.parse(Buffer.from(f.payload).toString('utf8'))
        if (ack.code === 200) ackReceived = true
      }
    })
    // Push one allowed group message and one filtered group message over Feishu binary protobuf frame
    for (const [mid, chatId, text] of [
      ['om_ws_live_1', 'oc_group_alpha', 'Live protobuf Feishu event'],
      ['om_ws_filtered_2', 'oc_group_noise', 'Should be filtered out'],
    ] as const) {
      const eventJson = JSON.stringify({
        header: { event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_id: { open_id: 'ou_bob' } },
          message: {
            message_id: mid,
            chat_id: chatId,
            chat_type: 'group',
            message_type: 'text',
            create_time: '1764151200000',
            content: JSON.stringify({ text }),
          },
        },
      })
      ws.send(encodeFeishuFrame({
        seqId: 7n,
        logId: 99n,
        service: 42,
        method: 1,
        headers: [['type', 'event'], ['message_id', mid]],
        payload: Buffer.from(eventJson, 'utf8'),
      }))
    }
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const tested = await env.http('POST', '/api/v1/sources/connectors/test', {
      body: {
        provider: 'feishu_app',
        config: { baseUrl, appId: 'cli_test_app' },
        secret: { appSecret: 'sec_feishu_test' },
      },
    })
    assert.equal(tested.status, 200)
    assert.equal(tested.body.ok, true)
    assert.equal(tested.body.subjects.length, 2)

    const created = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'feishu',
        name: 'Feishu Alpha',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'feishu_app',
        connectorConfig: { baseUrl, appId: 'cli_test_app' },
        connectorSecret: { appSecret: 'sec_feishu_test' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'feishu:chat:oc_group_alpha', kind: 'group', label: 'Alpha Release', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string

    await waitFor(async () => {
      const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
      return evs.body.events.length === 2 && ackReceived
    })
    const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
    const texts = evs.body.events.map((e: { text: string }) => e.text)
    assert.ok(texts.includes('Historical Feishu message'))
    assert.ok(texts.includes('Live protobuf Feishu event'))
    assert.ok(!texts.includes('Should be filtered out'))

    await env.http('DELETE', `/api/v1/sources/${srcId}`)
  } finally {
    for (const c of wss.clients) c.terminate()
    wss.close()
    server.closeAllConnections?.()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('IMAP / Gmail connector: read-only EXAMINE, Modified UTF-7, RFC2047 Chinese MIME & UID cursor', async () => {
  // Unit checks for MIME/UTF-7 helpers ("已发送" in Modified UTF-7 is &XfJT0ZAB-)
  assert.equal(decodeImapUtf7('&XfJT0ZAB-'), '已发送')
  assert.equal(decodeRfc2047('=?UTF-8?B?5rWL6K+V576O5aW96YKu5Lu2?='), '测试美好邮件')

  const rawEmail = [
    `From: =?UTF-8?B?${Buffer.from('张三', 'utf8').toString('base64')}?= <zhangsan@example.com>`,
    `Subject: =?UTF-8?B?${Buffer.from('周会纪要', 'utf8').toString('base64')}?=`,
    'Date: Thu, 26 Nov 2026 09:00:00 +0800',
    'Message-ID: <msg-001@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="bnd42"',
    '',
    '--bnd42',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('下周三评审发布计划，请提前准备材料。', 'utf8').toString('base64'),
    '--bnd42--',
  ].join('\r\n')
  const parsedUnit = parseRfc822(rawEmail)
  assert.equal(parsedUnit.subject, '周会纪要')
  assert.ok(parsedUnit.from.includes('张三'))
  assert.ok(parsedUnit.text.includes('下周三评审发布计划'))

  let sawSelect = false
  let sawExamine = false
  const imapServer = net.createServer((sock) => {
    sock.write('* OK Mock IMAP4rev1 Ready\r\n')
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\r\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const sp = line.indexOf(' ')
        const tag = line.slice(0, sp)
        const cmd = line.slice(sp + 1)
        if (/^LOGIN /i.test(cmd)) {
          if (cmd.includes('"app-pass-16digit"')) sock.write(`${tag} OK LOGIN completed\r\n`)
          else sock.write(`${tag} NO Invalid credentials\r\n`)
        } else if (/^LIST /i.test(cmd)) {
          sock.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n')
          sock.write('* LIST (\\HasNoChildren) "/" "&XfJT0ZAB-"\r\n')
          sock.write(`${tag} OK LIST completed\r\n`)
        } else if (/^SELECT /i.test(cmd)) {
          sawSelect = true
          sock.write(`${tag} NO SELECT forbidden\r\n`)
        } else if (/^EXAMINE /i.test(cmd)) {
          sawExamine = true
          sock.write('* 1 EXISTS\r\n')
          sock.write('* OK [UIDVALIDITY 777] UIDs valid\r\n')
          sock.write('* OK [UIDNEXT 102] Predicted next UID\r\n')
          sock.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        } else if (/^UID SEARCH ALL/i.test(cmd)) {
          sock.write('* SEARCH 101\r\n')
          sock.write(`${tag} OK SEARCH completed\r\n`)
        } else if (/^UID SEARCH UID 102:/i.test(cmd)) {
          sock.write('* SEARCH\r\n')
          sock.write(`${tag} OK SEARCH completed\r\n`)
        } else if (/^UID FETCH 101 /i.test(cmd)) {
          const lit = Buffer.from(rawEmail, 'utf8')
          sock.write(`* 1 FETCH (UID 101 BODY[] {${lit.length}}\r\n`)
          sock.write(lit)
          sock.write(')\r\n')
          sock.write(`${tag} OK FETCH completed\r\n`)
        } else if (/^LOGOUT/i.test(cmd)) {
          sock.write('* BYE logging out\r\n')
          sock.write(`${tag} OK LOGOUT completed\r\n`)
          sock.end()
        } else {
          sock.write(`${tag} OK\r\n`)
        }
        idx = buf.indexOf('\r\n')
      }
    })
  })
  await new Promise<void>((r) => imapServer.listen(0, '127.0.0.1', r))
  const port = (imapServer.address() as { port: number }).port

  try {
    const tested = await env.http('POST', '/api/v1/sources/connectors/test', {
      body: {
        provider: 'imap',
        config: { preset: 'custom', host: '127.0.0.1', port, tls: false, username: 'me@example.com' },
        secret: { password: 'app-pass-16digit' },
      },
    })
    assert.equal(tested.status, 200)
    assert.equal(tested.body.ok, true)
    assert.equal(tested.body.subjects.length, 2)
    assert.equal(tested.body.subjects[1].label, '已发送')

    const created = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'email',
        name: 'Work Gmail',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'imap',
        connectorConfig: { preset: 'custom', host: '127.0.0.1', port, tls: false, username: 'me@example.com', pollIntervalMs: 60_000 },
        connectorSecret: { password: 'app-pass-16digit' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'email:folder:INBOX', kind: 'mailbox', label: 'INBOX', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string

    await waitFor(async () => {
      const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
      return evs.body.events.length === 1
    })
    assert.equal(sawExamine, true)
    assert.equal(sawSelect, false, 'IMAP connector must use read-only EXAMINE, never SELECT')

    const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
    assert.equal(evs.body.events[0].title, '周会纪要')
    assert.ok(evs.body.events[0].text.includes('下周三评审发布计划'))

    // Second manual sync should fetch 0 new messages because UID cursor is at 777:101
    const sync2 = await env.http('POST', `/api/v1/sources/${srcId}/sync`)
    assert.equal(sync2.status, 200)
    assert.equal(sync2.body.accepted, 0)

    await env.http('DELETE', `/api/v1/sources/${srcId}`)
  } finally {
    await new Promise<void>((r) => imapServer.close(() => r()))
  }
})

test('IMAP / Gmail connector: accepts mode:all default inbox, strips App Password spaces & filters Spam/Trash/Drafts', async () => {
  const imapServer = net.createServer((sock) => {
    sock.write('* OK Mock IMAP4rev1 Ready\r\n')
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\r\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const sp = line.indexOf(' ')
        const tag = line.slice(0, sp)
        const cmd = line.slice(sp + 1)
        if (/^LOGIN /i.test(cmd)) {
          if (cmd.includes('"abcdefghijklmnop"')) sock.write(`${tag} OK LOGIN completed\r\n`)
          else sock.write(`${tag} NO Invalid credentials\r\n`)
        } else if (/^LIST /i.test(cmd)) {
          sock.write('* LIST (\\HasNoChildren \\Trash) "/" "[Gmail]/Trash"\r\n')
          sock.write('* LIST (\\HasNoChildren \\Junk) "/" "[Gmail]/Spam"\r\n')
          sock.write('* LIST (\\HasNoChildren \\Drafts) "/" "[Gmail]/Drafts"\r\n')
          sock.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n')
          sock.write(`${tag} OK LIST completed\r\n`)
        } else if (/^EXAMINE /i.test(cmd)) {
          sock.write('* 1 EXISTS\r\n')
          sock.write('* OK [UIDVALIDITY 888] UIDs valid\r\n')
          sock.write('* OK [UIDNEXT 2] Predicted next UID\r\n')
          sock.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        } else if (/^UID SEARCH ALL/i.test(cmd)) {
          sock.write('* SEARCH 1\r\n')
          sock.write(`${tag} OK SEARCH completed\r\n`)
        } else if (/^UID FETCH 1 /i.test(cmd)) {
          const raw = 'From: alice@example.com\r\nSubject: Default Inbox Sync\r\nDate: Mon, 01 Dec 2026 02:00:00 +0800\r\n\r\nHello from INBOX.'
          const lit = Buffer.from(raw, 'utf8')
          sock.write(`* 1 FETCH (UID 1 BODY[] {${lit.length}}\r\n`)
          sock.write(lit)
          sock.write(')\r\n')
          sock.write(`${tag} OK FETCH completed\r\n`)
        } else if (/^LOGOUT/i.test(cmd)) {
          sock.write('* BYE logging out\r\n')
          sock.write(`${tag} OK LOGOUT completed\r\n`)
          sock.end()
        } else {
          sock.write(`${tag} OK\r\n`)
        }
        idx = buf.indexOf('\r\n')
      }
    })
  })
  await new Promise<void>((r) => imapServer.listen(0, '127.0.0.1', r))
  const port = (imapServer.address() as { port: number }).port

  try {
    const tested = await env.http('POST', '/api/v1/sources/connectors/test', {
      body: {
        provider: 'imap',
        config: { preset: 'gmail', host: '127.0.0.1', port, tls: false, username: 'alice@gmail.com' },
        secret: { password: 'abcd efgh ijkl mnop' },
      },
    })
    assert.equal(tested.status, 200)
    assert.equal(tested.body.ok, true)
    assert.deepEqual(tested.body.subjects, [{ id: 'email:folder:INBOX', kind: 'mailbox', label: 'INBOX' }])

    const created = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'email',
        name: 'Gmail · alice@gmail.com',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'imap',
        connectorConfig: { preset: 'gmail', host: '127.0.0.1', port, tls: false, username: 'alice@gmail.com', pollIntervalMs: 60_000 },
        connectorSecret: { password: 'abcd efgh ijkl mnop' },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string

    await waitFor(async () => {
      const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
      return evs.body.events.length === 1
    })
    const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
    assert.equal(evs.body.events[0].title, 'Default Inbox Sync')
    assert.equal(evs.body.events[0].text, 'Hello from INBOX.')

    await env.http('DELETE', `/api/v1/sources/${srcId}`)
  } finally {
    await new Promise<void>((r) => imapServer.close(() => r()))
  }
})

test('Telegram, Slack Socket Mode, and Discord Gateway connectors ingest real-time events', async () => {
  // 1) Telegram mock
  let tgServed = false
  const tg = await listenHttp((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (u.pathname.endsWith('/getMe')) {
      res.end(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'anywhere_test_bot' } }))
      return
    }
    if (u.pathname.endsWith('/getUpdates')) {
      if (!tgServed) {
        tgServed = true
        res.end(JSON.stringify({
          ok: true,
          result: [{
            update_id: 500,
            message: {
              message_id: 77,
              date: 1764151200,
              chat: { id: -1001234, type: 'supergroup', title: 'Core Dev' },
              from: { id: 9, first_name: 'Lin', username: 'lin' },
              forward_origin: { type: 'hidden_user', sender_user_name: 'PM Sarah' },
              text: 'Please review PR #42',
            },
          }],
        }))
      } else {
        setTimeout(() => {
          if (!res.writableEnded) res.end(JSON.stringify({ ok: true, result: [] }))
        }, 120)
      }
      return
    }
    res.end(JSON.stringify({ ok: false }))
  })

  // 2) Slack Web API + Socket Mode mock
  let slackAckedEnvelope = ''
  const slackHttp = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (u.pathname === '/api/auth.test') {
      res.end(JSON.stringify({ ok: true, team: 'Acme', user: 'bot' }))
    } else if (u.pathname === '/api/users.list') {
      res.end(JSON.stringify({ ok: true, members: [{ id: 'U1', real_name: 'Grace' }] }))
    } else if (u.pathname === '/api/conversations.list') {
      res.end(JSON.stringify({ ok: true, channels: [{ id: 'C100', name: 'eng', is_channel: true }] }))
    } else if (u.pathname === '/api/conversations.history') {
      res.end(JSON.stringify({ ok: true, messages: [] }))
    } else if (u.pathname === '/api/apps.connections.open') {
      const p = (slackHttp.address() as { port: number }).port
      res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${p}/slack-ws` }))
    } else {
      res.end(JSON.stringify({ ok: false, error: 'unknown' }))
    }
  })
  const slackWss = new WebSocketServer({ server: slackHttp, path: '/slack-ws' })
  slackWss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const j = JSON.parse(String(data))
      if (j.envelope_id) slackAckedEnvelope = j.envelope_id
    })
    ws.send(JSON.stringify({ type: 'hello' }))
    ws.send(JSON.stringify({
      envelope_id: 'env_999',
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          channel: 'C100',
          channel_type: 'channel',
          user: 'U1',
          ts: '1764151300.000100',
          text: 'Slack Socket Mode live alert',
        },
      },
    }))
  })
  await new Promise<void>((r) => slackHttp.listen(0, '127.0.0.1', r))
  const slackPort = (slackHttp.address() as { port: number }).port

  // 3) Discord REST + Gateway mock
  let discordSawIdentifyWithContentIntent = false
  const discordHttp = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (u.pathname === '/api/v10/users/@me') {
      res.end(JSON.stringify({ id: '999000', username: 'AnywhereBot' }))
    } else if (u.pathname === '/api/v10/users/@me/guilds') {
      res.end(JSON.stringify([{ id: 'G1', name: 'OpenSource' }]))
    } else if (u.pathname === '/api/v10/guilds/G1/channels') {
      res.end(JSON.stringify([{ id: 'CH1', type: 0, name: 'releases' }]))
    } else if (u.pathname === '/api/v10/channels/CH1/messages') {
      res.end(JSON.stringify([]))
    } else if (u.pathname === '/api/v10/gateway/bot') {
      const p = (discordHttp.address() as { port: number }).port
      res.end(JSON.stringify({ url: `ws://127.0.0.1:${p}/discord-gw` }))
    } else {
      res.end(JSON.stringify({}))
    }
  })
  const discordWss = new WebSocketServer({ server: discordHttp, path: '/discord-gw' })
  discordWss.on('connection', (ws) => {
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    ws.on('message', (data) => {
      const pkt = JSON.parse(String(data))
      if (pkt.op === 2) {
        if ((pkt.d?.intents & (1 << 15)) !== 0) discordSawIdentifyWithContentIntent = true
        ws.send(JSON.stringify({
          op: 0,
          s: 1,
          t: 'READY',
          d: { session_id: 'sess_dc_1', user: { id: '999000' } },
        }))
        ws.send(JSON.stringify({
          op: 0,
          s: 2,
          t: 'MESSAGE_CREATE',
          d: {
            id: '1310000000000000001',
            channel_id: 'CH1',
            timestamp: '2026-11-26T10:15:00.000Z',
            content: 'Discord gateway v2.0 released!',
            author: { id: 'U_DEV', global_name: 'DevLead' },
          },
        }))
      }
    })
  })
  await new Promise<void>((r) => discordHttp.listen(0, '127.0.0.1', r))
  const discordPort = (discordHttp.address() as { port: number }).port

  try {
    // Telegram
    const tgCreated = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'telegram',
        name: 'TG Bot',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'telegram_bot',
        connectorConfig: { apiBase: tg.url, pollTimeoutSec: 1 },
        connectorSecret: { botToken: '12345:TG_SECRET_TOKEN' },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(tgCreated.status, 201)
    const tgId = tgCreated.body.source.id as string
    await waitFor(async () => (await env.http('GET', `/api/v1/sources/${tgId}/events`)).body.events.length === 1)
    const tgEvs = await env.http('GET', `/api/v1/sources/${tgId}/events`)
    assert.ok(tgEvs.body.events[0].text.includes('[转发自 PM Sarah] Please review PR #42'))

    // Slack
    const slCreated = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'slack',
        name: 'Acme Slack',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'slack_socket',
        connectorConfig: { apiBase: `http://127.0.0.1:${slackPort}/api` },
        connectorSecret: { botToken: 'xoxb-test-token', appToken: 'xapp-1-test-app' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'slack:channel:C100', kind: 'channel', label: '#eng', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(slCreated.status, 201)
    const slId = slCreated.body.source.id as string
    await waitFor(async () => (await env.http('GET', `/api/v1/sources/${slId}/events`)).body.events.length === 1 && slackAckedEnvelope === 'env_999')
    const slEvs = await env.http('GET', `/api/v1/sources/${slId}/events`)
    assert.equal(slEvs.body.events[0].actor, 'Grace')
    assert.equal(slEvs.body.events[0].text, 'Slack Socket Mode live alert')

    // Discord
    const dcCreated = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'discord',
        name: 'OpenSource Discord',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'discord_bot',
        connectorConfig: { apiBase: `http://127.0.0.1:${discordPort}/api/v10` },
        connectorSecret: { botToken: 'dc_bot_secret_tok' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'discord:channel:CH1', kind: 'channel', label: 'OpenSource / #releases', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(dcCreated.status, 201)
    const dcId = dcCreated.body.source.id as string
    await waitFor(async () => (await env.http('GET', `/api/v1/sources/${dcId}/events`)).body.events.length === 1 && discordSawIdentifyWithContentIntent)
    const dcEvs = await env.http('GET', `/api/v1/sources/${dcId}/events`)
    assert.equal(dcEvs.body.events[0].actor, 'DevLead')
    assert.equal(dcEvs.body.events[0].text, 'Discord gateway v2.0 released!')

    await env.http('DELETE', `/api/v1/sources/${tgId}`)
    await env.http('DELETE', `/api/v1/sources/${slId}`)
    await env.http('DELETE', `/api/v1/sources/${dcId}`)
  } finally {
    for (const c of slackWss.clients) c.terminate()
    for (const c of discordWss.clients) c.terminate()
    slackWss.close()
    discordWss.close()
    tg.server.closeAllConnections?.()
    slackHttp.closeAllConnections?.()
    discordHttp.closeAllConnections?.()
    await Promise.all([
      new Promise<void>((r) => tg.server.close(() => r())),
      new Promise<void>((r) => slackHttp.close(() => r())),
      new Promise<void>((r) => discordHttp.close(() => r())),
    ])
  }
})

test('WeFlow local-device dual placement: probe, live watch push, device_offline state, reconnect catch-up & standalone CLI bridge', async () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const wfMessages: Array<Record<string, unknown>> = [
    { serverId: '5001', createTime: nowSec - 120, isSend: false, senderName: 'Wei', parsedContent: 'Initial WeFlow message' },
  ]
  const wf = await listenHttp((req, res) => {
    if (req.headers.authorization !== 'Bearer wf_local_tok') {
      res.writeHead(401)
      res.end()
      return
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/api/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', version: '2.0.1' }))
    } else if (u.pathname === '/api/v1/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ sessions: [{ talker: 'team@chatroom', displayName: 'Team Group', isGroup: true }] }))
    } else if (u.pathname === '/api/v1/messages') {
      const start = Number(u.searchParams.get('start') || 0)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ messages: wfMessages.filter((m) => Number(m.createTime) >= start) }))
    } else if (u.pathname === '/api/v1/push/messages') {
      res.writeHead(404)
      res.end()
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  const paired = await env.pairDevice('macbook-weflow', 'device', 'full')
  const wireLocalDevice = async () => {
    const dev = new TestDevice(env, paired.token, 'macbook-weflow')
    let online = true
    const localMgr = new LocalSourceManager({
      isOnline: () => online,
      push: (params) => dev.rpc('core.source.push', params),
    })
    dev.handlers.set('node.source.probe', (p) => probeWeFlow(p.config, p.secret))
    dev.handlers.set('node.source.sync', (p) => syncWeFlow(p))
    dev.handlers.set('node.source.watch', (p) => ({ watching: localMgr.setWatches(p.sources) }))
    await dev.connect()
    return {
      dev,
      stop: () => { online = false; localMgr.stop(); dev.close() },
    }
  }

  let conn = await wireLocalDevice()
  try {
    // 1) Probe local WeFlow via Hub -> Device WS
    const probe = await env.http('POST', '/api/v1/sources/connectors/test', {
      body: {
        provider: 'wechat_weflow',
        deviceId: paired.deviceId,
        config: { baseUrl: wf.url },
        secret: { apiToken: 'wf_local_tok' },
      },
    })
    assert.equal(probe.status, 200)
    assert.equal(probe.body.ok, true)
    assert.equal(probe.body.subjects[0].id, 'wechat:group:team@chatroom')

    // 2) Create local_device WeFlow source -> Core pushes `node.source.watch` -> Device pulls & pushes via `core.source.push`
    const created = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'wechat',
        name: 'WeFlow Local',
        connectionMode: 'local_device',
        placement: 'local_device',
        provider: 'wechat_weflow',
        deviceId: paired.deviceId,
        connectorConfig: { baseUrl: wf.url, initialLookbackHours: 24 * 30, disableSse: true, pollIntervalMs: 60_000 },
        connectorSecret: { apiToken: 'wf_local_tok' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'wechat:group:team@chatroom', kind: 'group', label: 'Team Group', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string
    const sourceToken = created.body.token as string

    await waitFor(async () => (await env.http('GET', `/api/v1/sources/${srcId}/events`)).body.events.length === 1)

    // 3) Device goes offline -> source state cleanly shows `device_offline` (not error!)
    conn.stop()
    await waitFor(async () => {
      const list = await env.http('GET', '/api/v1/sources')
      const s = list.body.sources.find((x: { id: string }) => x.id === srcId)
      return s?.state === 'device_offline' && s?.deviceOnline === false
    })

    // 4) New message arrives while device is offline -> device reconnects -> Hub auto-pushes watch -> automatic catch-up!
    wfMessages.push({ serverId: '5002', createTime: nowSec - 30, isSend: false, senderName: 'Wei', parsedContent: 'Message sent while Mac slept' })
    conn = await wireLocalDevice()
    await waitFor(async () => (await env.http('GET', `/api/v1/sources/${srcId}/events`)).body.events.length === 2)
    const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`)
    assert.ok(evs.body.events.some((e: { text: string }) => e.text === 'Message sent while Mac slept'))

    // 5) Standalone CLI bridge (`bridges/weflow-bridge.mjs`) also works against standard `/api/v1/ingest/*`
    wfMessages.push({ serverId: '5003', createTime: nowSec + 5, isSend: true, parsedContent: 'Synced by standalone CLI bridge' })
    const bridgeRes = await runWeFlowSyncCycle({
      baseUrl: env.base,
      sourceToken,
      weflowUrl: wf.url,
      weflowToken: 'wf_local_tok',
      cursors: { 'wechat:group:team@chatroom': String(nowSec) },
    })
    assert.equal(bridgeRes.accepted, 1)

    await env.http('DELETE', `/api/v1/sources/${srcId}`)
  } finally {
    conn.stop()
    wf.server.closeAllConnections?.()
    await new Promise<void>((r) => wf.server.close(() => r()))
  }
})
