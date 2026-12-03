import { test } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { makeEnv, TestDevice, openSse, waitFor, ev, sleep, nodeHello } from './helpers.ts'
import { coalesceStreamDelta } from '../src/hub/fanout.ts'

test('Hub device offline grace period: hides transient WS blips, queues callDevice/deliver until reconnect, and revokes immediately', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '600' })
  const d = await env.pairDevice('grace-dev', 'device')
  const clientToken = (await env.pairDevice('grace-client', 'client', 'full')).token
  let dev = new TestDevice(env, d.token, 'grace-dev')
  const sse = await openSse(env.base + '/api/v1/client/events', clientToken)
  try {
    await dev.connect()
    await waitFor(() => env.hub.isOnline(d.deviceId), 3000)

    // 1) Abrupt disconnect enters grace window: NO offline broadcast, UI still sees online=true,
    //    and an RPC issued during the blip waits and succeeds once the device reconnects.
    dev.close()
    await waitFor(() => env.hub.isReconnecting(d.deviceId), 2000)
    const listDuringBlip = await env.http('GET', '/api/v1/devices', { token: clientToken })
    assert.equal(listDuringBlip.status, 200)
    assert.equal(listDuringBlip.body.devices.find((x: { id: string }) => x.id === d.deviceId)?.online, true, 'device stays online during grace window')

    let handled = 0
    const pendingCall = env.hub.callDevice(d.deviceId, 'node.session.list', { agentId: 'agent-1', limit: 10 })
    await sleep(120)
    assert.equal(
      sse.msgs.some((m) => m.type === 'device_presence' && m.deviceId === d.deviceId && m.online === false),
      false,
      'must not broadcast offline within grace window',
    )

    // Device reconnects before 600ms grace expires
    dev = new TestDevice(env, d.token, 'grace-dev')
    dev.handlers.set('node.session.list', () => { handled++; return { sessions: [] } })
    await dev.connect()
    const res = await pendingCall
    assert.deepEqual(res, { sessions: [] })
    assert.equal(handled, 1, 'callDevice queued during grace window must execute seamlessly after reconnect')

    // 2) Disconnect longer than grace window -> broadcasts offline and rejects immediately thereafter
    dev.close()
    await waitFor(() => sse.msgs.some((m) => m.type === 'device_presence' && m.deviceId === d.deviceId && m.online === false), 3000)
    assert.equal(env.hub.isOnlineOrReconnecting(d.deviceId), false)
    const t0 = Date.now()
    await assert.rejects(
      env.hub.callDevice(d.deviceId, 'node.session.list', { agentId: 'agent-1', limit: 10 }),
      (e: unknown) => (e as { code?: string })?.code === 'E_DEVICE_OFFLINE',
    )
    assert.ok(Date.now() - t0 < 200, 'truly offline device must fail immediately without waiting')

    // 3) Reconnect then revoke -> immediate offline (no grace delay)
    dev = new TestDevice(env, d.token, 'grace-dev')
    await dev.connect()
    await waitFor(() => env.hub.isOnline(d.deviceId), 3000)
    const revokeAt = Date.now()
    await env.auth.revokeDevice({ kind: 'admin' }, d.deviceId)
    await waitFor(() => !env.hub.isOnlineOrReconnecting(d.deviceId), 1500)
    assert.ok(Date.now() - revokeAt < 450, 'revoked device must go offline immediately without waiting out grace period')
  } finally {
    dev.close()
    sse.abort()
    await env.close()
  }
})

test('coalesceStreamDelta merges adjacent same-session deltas and global SSE replay enforces AA_SSE_REPLAY_MAX_FRAMES cap', async () => {
  const m1 = { type: 'event' as const, event: { sessionId: 's1', seq: 1, agentPath: [], receivedAt: 100, kind: 'text_delta' as const, messageId: 'm1', text: 'Hel' } }
  const m2 = { type: 'event' as const, event: { sessionId: 's1', seq: 2, agentPath: [], receivedAt: 110, kind: 'text_delta' as const, messageId: 'm1', text: 'lo' } }
  const mGap = { type: 'event' as const, event: { sessionId: 's1', seq: 4, agentPath: [], receivedAt: 120, kind: 'text_delta' as const, messageId: 'm1', text: '!' } }
  const mOther = { type: 'event' as const, event: { sessionId: 's2', seq: 1, agentPath: [], receivedAt: 115, kind: 'text_delta' as const, messageId: 'm1', text: '!' } }
  const merged = coalesceStreamDelta(m1, m2)
  assert.ok(merged && merged.type === 'event' && merged.event.kind === 'text_delta')
  assert.equal(merged.event.text, 'Hello')
  assert.equal(merged.event.seq, 2)
  assert.equal(coalesceStreamDelta(m1, mGap), null, 'non-contiguous seqs must never coalesce')
  assert.equal(coalesceStreamDelta(m1, mOther), null, 'different sessions must never coalesce')

  const env = await makeEnv({ AA_SSE_REPLAY_MAX_FRAMES: '100', AA_COALESCE_MS: '0' })
  const d = await env.pairDevice('cap-dev', 'device')
  const clientToken = (await env.pairDevice('cap-client', 'client', 'read')).token
  const dev = new TestDevice(env, d.token, 'cap-dev')
  try {
    await dev.connect()
    await dev.rpc('core.session.upsert', { session: { id: 'cap-s1', agentId: 'agent-1', title: 'cap', state: 'idle', startedBy: 'you', writes: false } })
    const batch = Array.from({ length: 120 }, (_, i) => ev('cap-s1', 'text_delta', i + 1, { text: `t${i}`, messageId: 'm1' }))
    await dev.append('cap-s1', batch)
    await env.hub.sseReplay?.flush()

    const sse = await openSse(env.base + '/api/v1/client/events?after=0', clientToken)
    try {
      await waitFor(() => sse.msgs.some((m) => m.type === 'reset'), 3000)
      const reset = sse.msgs.find((m) => m.type === 'reset')
      assert.equal(reset?.reason, 'replay_cap', 'excessive replay backlog must downgrade cleanly to reset(replay_cap)')
    } finally {
      sse.abort()
    }
  } finally {
    dev.close()
    await env.close()
  }
})

test('Document SSE stream closes immediately upon device token revocation without waiting for fallback poll', async () => {
  const env = await makeEnv()
  const c = await env.pairDevice('doc-client', 'client', 'read')
  try {
    const ticketRes = await env.http('POST', '/api/v1/docs/sync-ticket', { token: c.token })
    assert.equal(ticketRes.status, 200)
    const ticket = ticketRes.body.ticket as string
    const sse = await openSse(`${env.base}/api/v1/docs/stream?ticket=${encodeURIComponent(ticket)}&after=0`, null)
    try {
      assert.equal(sse.status, 200)
      await waitFor(() => sse.msgs.length >= 1, 2000)
      const t0 = Date.now()
      await env.auth.revokeDevice({ kind: 'admin' }, c.deviceId)
      await waitFor(() => sse.ended, 2000)
      assert.ok(Date.now() - t0 < 1000, 'revoked client must disconnect from /api/v1/docs/stream immediately via onRevoked')
    } finally {
      sse.abort()
    }
  } finally {
    await env.close()
  }
})

test('DeviceLink dual-layer heartbeat: reaps wedged peer that answers WS pong but never answers node.ping (close 4410)', async () => {
  const env = await makeEnv({ AA_HEARTBEAT_MS: '1000' })
  try {
    const p = await env.pairDevice('wedged-dev', 'device')
    const ws = new WebSocket(env.wsUrl, { autoPong: true })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    let closeCode: number | undefined
    let closeReason = ''
    ws.on('close', (code, reason) => {
      closeCode = code
      closeReason = reason.toString()
    })
    // Complete hello, then stop answering all subsequent application RPCs (e.g. `node.ping`) while `autoPong: true` keeps WS ping/pong green.
    const helloAck = new Promise<void>((resolve) => {
      ws.once('message', () => resolve())
    })
    ws.send(JSON.stringify({
      type: 'request',
      id: 'h1',
      method: 'core.hello',
      params: { protocolVersions: ['1.0'], deviceToken: p.token, client: { kind: 'node', version: '1' }, node: nodeHello('wedged-dev') },
    }))
    await helloAck
    assert.equal(env.hub.isOnline(p.deviceId), true)

    let sawNodePing = false
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as { type?: string; method?: string }
      if (f.type === 'request' && f.method === 'node.ping') sawNodePing = true
      // Intentionally ignore `node.ping` to simulate a wedged runtime behind a pong-answering proxy.
    })

    await waitFor(() => closeCode !== undefined, 6000)
    assert.equal(sawNodePing, true, 'hub must send application-layer node.ping after protocol silence')
    assert.equal(closeCode, 4410, 'wedged device must be closed with heartbeat timeout code 4410')
    assert.ok(closeReason.includes('app heartbeat'), `expected app heartbeat close reason, got: ${closeReason}`)
  } finally {
    await env.close()
  }
})

test('Active SSE stream probes: deliver pong on owning stream, reject cross-principal probes, and report delivered=false after close', async () => {
  const env = await makeEnv()
  const c1 = await env.pairDevice('probe-c1', 'client', 'read')
  const c2 = await env.pairDevice('probe-c2', 'client', 'read')
  try {
    // 1) Client events mux probe
    const sse = await openSse(env.base + '/api/v1/client/events', c1.token)
    try {
      assert.equal(sse.status, 200)
      const streamId = sse.headers.get('x-sse-stream-id')
      assert.ok(streamId && streamId.startsWith('sse_'), `expected x-sse-stream-id header, got ${String(streamId)}`)
      assert.ok((sse.headers.get('access-control-expose-headers') ?? '').includes('x-sse-stream-id'))

      // Cross-principal probe must not deliver to c1's stream
      const foreign = await env.http('POST', '/api/v1/client/events/probe', {
        token: c2.token,
        body: { streamId, nonce: 'n_foreign' },
      })
      assert.equal(foreign.status, 200)
      assert.equal(foreign.body.delivered, false)

      // Owning principal probe writes event: pong onto that exact SSE socket
      const own = await env.http('POST', '/api/v1/client/events/probe', {
        token: c1.token,
        body: { streamId, nonce: 'n_own_1' },
      })
      assert.equal(own.status, 200)
      assert.equal(own.body.delivered, true)
      await waitFor(() => sse.msgs.some((m) => m.type === 'pong' && m.nonce === 'n_own_1'), 2000)
    } finally {
      sse.abort()
    }
    const deadStreamId = sse.headers.get('x-sse-stream-id')!
    await waitFor(async () => {
      const r = await env.http('POST', '/api/v1/client/events/probe', {
        token: c1.token,
        body: { streamId: deadStreamId, nonce: 'n_after_close' },
      })
      return r.status === 200 && r.body.delivered === false
    }, 2000)

    // 2) Document sync SSE probe
    const ticketRes = await env.http('POST', '/api/v1/docs/sync-ticket', { token: c1.token })
    assert.equal(ticketRes.status, 200)
    const docSse = await openSse(`${env.base}/api/v1/docs/stream?ticket=${encodeURIComponent(ticketRes.body.ticket)}&after=0`, null)
    try {
      assert.equal(docSse.status, 200)
      const docStreamId = docSse.headers.get('x-sse-stream-id')
      assert.ok(docStreamId && docStreamId.startsWith('dsse_'))
      await waitFor(() => docSse.msgs.some((m) => m.streamId === docStreamId), 2000)

      const docProbe = await env.http('POST', '/api/v1/docs/stream/probe', {
        token: c1.token,
        body: { streamId: docStreamId, nonce: 'dn_1' },
      })
      assert.equal(docProbe.status, 200)
      assert.equal(docProbe.body.delivered, true)
      await waitFor(() => docSse.msgs.some((m) => m.nonce === 'dn_1'), 2000)
    } finally {
      docSse.abort()
    }
  } finally {
    await env.close()
  }
})

test('Global SSE mux (/api/v1/client/events) preserves 1:1 durable seqs across 33ms live bursts and ?after= replay', async () => {
  const env = await makeEnv({ AA_COALESCE_MS: '33' })
  const d = await env.pairDevice('mux-seq-dev', 'device')
  const clientToken = (await env.pairDevice('mux-seq-client', 'client', 'read')).token
  const dev = new TestDevice(env, d.token, 'mux-seq-dev')
  try {
    await dev.connect()
    await dev.rpc('core.session.upsert', { session: { id: 'mux-seq-s1', agentId: 'agent-1', title: 'mux', state: 'idle', startedBy: 'you', writes: false } })
    const liveSse = await openSse(env.base + '/api/v1/client/events', clientToken)
    const parts = ['你好', '，', '我在', '。', '有什么', '要办的事', '，', '直接', '跟我说', '就行', '。']
    try {
      const drafts = parts.map((text, i) => ev('mux-seq-s1', 'text_delta', i, { text, messageId: 'm1' }))
      await dev.append('mux-seq-s1', drafts)
      await waitFor(() => liveSse.msgs.filter((m) => m.type === 'event' && m.event.sessionId === 'mux-seq-s1').length === parts.length, 3000)
      const liveEvs = liveSse.msgs.filter((m) => m.type === 'event' && m.event.sessionId === 'mux-seq-s1').map((m) => m.event)
      assert.deepEqual(liveEvs.map((e) => e.seq), parts.map((_, i) => i + 1), 'live burst must preserve every durable seq 1:1 without synthetic seq gaps')
      assert.equal(liveEvs.some((e) => e.coalescedFromSeq !== undefined), false, 'global mux must not emit coalescedFromSeq frames')
      assert.equal(liveEvs.map((e) => e.text).join(''), parts.join(''))
    } finally {
      liveSse.abort()
    }

    await env.hub.sseReplay?.flush()
    const replaySse = await openSse(env.base + '/api/v1/client/events?after=0', clientToken)
    try {
      await waitFor(() => replaySse.msgs.filter((m) => m.type === 'event' && m.event.sessionId === 'mux-seq-s1').length === parts.length, 3000)
      const replayEvs = replaySse.msgs.filter((m) => m.type === 'event' && m.event.sessionId === 'mux-seq-s1').map((m) => m.event)
      assert.deepEqual(replayEvs.map((e) => e.seq), parts.map((_, i) => i + 1), 'replay must preserve every durable seq 1:1')
      assert.equal(replayEvs.some((e) => e.coalescedFromSeq !== undefined), false)
      assert.equal(replayEvs.map((e) => e.text).join(''), parts.join(''))
    } finally {
      replaySse.abort()
    }
  } finally {
    dev.close()
    await env.close()
  }
})
