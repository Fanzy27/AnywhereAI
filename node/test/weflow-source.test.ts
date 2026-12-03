import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { probeWeFlow, syncWeFlow, validateLoopbackBaseUrl } from '../src/sources/weflow.ts'
import { LocalSourceManager } from '../src/sources/manager.ts'
import type { CoreSourcePushParams } from '@anywhereai/protocol'

test('WeFlow local connector refuses non-loopback URLs', () => {
  assert.equal(validateLoopbackBaseUrl('http://127.0.0.1:5031/'), 'http://127.0.0.1:5031')
  assert.equal(validateLoopbackBaseUrl('http://localhost:5031'), 'http://localhost:5031')
  assert.throws(() => validateLoopbackBaseUrl('http://192.168.1.20:5031'), /loopback/i)
  assert.throws(() => validateLoopbackBaseUrl('https://evil.example.com'), /loopback/i)
})

test('WeFlow probe, scoped sync, uint64 serverId preservation, and SSE real-time push', async () => {
  const sseClients = new Set<ServerResponse>()
  const messagesByTalker: Record<string, Array<Record<string, unknown>>> = {
    '123456@chatroom': [
      {
        serverId: '9007199254740993123',
        createTime: 1764150000,
        isSend: false,
        senderName: 'Alice',
        parsedContent: 'Release moved to Friday',
      },
      {
        serverId: '9007199254740993124',
        createTime: 1764150060,
        isSend: true,
        parsedContent: 'Confirmed, I will update roadmap',
      },
      {
        serverId: '0',
        localId: 0,
        createTime: 1764150070,
        isSend: false,
        senderName: 'Dave',
        quote: { accountName: 'Alice', content: 'Release moved to Friday' },
        parsedContent: 'WeFlow 5.x placeholder serverId 0 message A',
      },
      {
        serverId: '0',
        localId: 0,
        createTime: 1764150075,
        isSend: false,
        senderName: 'Dave',
        parsedContent: 'WeFlow 5.x placeholder serverId 0 message B',
      },
    ],
    wxid_unselected: [
      {
        serverId: '888888',
        createTime: 1764150000,
        isSend: false,
        senderName: 'Bob',
        parsedContent: 'Private noise',
      },
    ],
  }

  const server = createServer((req, res) => {
    const auth = req.headers.authorization
    if (auth !== 'Bearer wf_test_token') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/api/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', version: '1.9.0' }))
      return
    }
    if (url.pathname === '/api/v1/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        sessions: [
          { talker: '123456@chatroom', displayName: 'Product Sync', isGroup: true },
          { talker: 'wxid_unselected', displayName: 'Bob', isGroup: false },
        ],
      }))
      return
    }
    if (url.pathname === '/api/v1/messages') {
      const talker = url.searchParams.get('talker') || ''
      const start = Number(url.searchParams.get('start') || 0)
      const list = (messagesByTalker[talker] || []).filter((m) => Number(m.createTime) >= start)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ messages: list }))
      return
    }
    if (url.pathname === '/api/v1/push/messages') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // Wrong token -> E_CONNECTOR_AUTH
    const bad = await probeWeFlow({ baseUrl }, { apiToken: 'wrong' })
    assert.equal(bad.reachable, false)
    assert.equal(bad.errorCode, 'E_CONNECTOR_AUTH')

    // Valid token -> discovers sessions
    const probe = await probeWeFlow({ baseUrl }, { apiToken: 'wf_test_token' })
    assert.equal(probe.reachable, true)
    assert.equal(probe.version, '1.9.0')
    assert.equal(probe.subjects.length, 2)
    assert.equal(probe.subjects[0]!.id, 'wechat:group:123456@chatroom')

    // Scoped sync pulls only enabled target and preserves 64-bit serverId & isSend
    const syncRes = await syncWeFlow({
      sourceId: 'src_test1',
      provider: 'wechat_weflow',
      config: { baseUrl, initialLookbackHours: 24 * 30 },
      secret: { apiToken: 'wf_test_token' },
      monitoring: {
        mode: 'selected',
        targets: [
          { id: 'wechat:group:123456@chatroom', kind: 'group', label: 'Product Sync', enabled: true, note: '' },
          { id: 'wechat:private:wxid_unselected', kind: 'person', label: 'Bob', enabled: false, note: '' },
        ],
      },
      cursors: { 'wechat:group:123456@chatroom': '1764140000' },
      maxPerTarget: 100,
    })
    assert.equal(syncRes.events.length, 4)
    assert.equal(syncRes.events[0]!.externalId, 'weflow:123456@chatroom:9007199254740993123')
    assert.equal(syncRes.events[0]!.actor, 'Alice')
    assert.equal(syncRes.events[1]!.actor, '我')
    // Placeholder serverId "0" messages must not collide on ":0" and quote.content is preserved
    assert.ok(syncRes.events[2]!.externalId.includes(':h_'))
    assert.ok(syncRes.events[3]!.externalId.includes(':h_'))
    assert.notEqual(syncRes.events[2]!.externalId, syncRes.events[3]!.externalId)
    assert.ok(syncRes.events[2]!.text.startsWith('> Alice: Release moved to Friday\n'))
    assert.equal(syncRes.cursors['wechat:group:123456@chatroom'], '1764150075')

    // LocalSourceManager SSE push -> triggers real-time incremental sync + core.source.push
    const pushes: CoreSourcePushParams[] = []
    const mgr = new LocalSourceManager({
      isOnline: () => true,
      push: async (p) => { pushes.push(p) },
    })

    const count = mgr.setWatches([{
      sourceId: 'src_test1',
      provider: 'wechat_weflow',
      config: { baseUrl, pollIntervalMs: 60_000 },
      secret: { apiToken: 'wf_test_token' },
      monitoring: {
        mode: 'selected',
        targets: [{ id: 'wechat:group:123456@chatroom', kind: 'group', label: 'Product Sync', enabled: true, note: '' }],
      },
      cursors: { 'wechat:group:123456@chatroom': '1764140000' },
      paused: false,
    }])
    assert.equal(count, 1)

    // Wait for initial catch-up push + SSE connect
    for (let i = 0; i < 40 && (pushes.length === 0 || sseClients.size === 0); i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(pushes.length >= 1)
    assert.equal(sseClients.size, 1)

    // Append a new message and emit SSE `message.new`
    messagesByTalker['123456@chatroom']!.push({
      serverId: '9007199254740993999',
      createTime: 1764150999,
      isSend: false,
      senderName: 'Carol',
      parsedContent: 'Live SSE message arrived',
    })
    for (const c of sseClients) {
      c.write(`event: message.new\ndata: ${JSON.stringify({ sessionId: '123456@chatroom' })}\n\n`)
    }

    for (let i = 0; i < 40; i++) {
      const hasLive = pushes.some((p) => p.events?.some((e) => e.externalId.endsWith('9007199254740993999')))
      if (hasLive) break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(
      pushes.some((p) => p.events?.some((e) => e.externalId === 'weflow:123456@chatroom:9007199254740993999')),
      'expected SSE message.new to trigger core.source.push',
    )

    mgr.stop()
  } finally {
    for (const c of sseClients) c.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
