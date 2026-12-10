import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { makeEnv, TestDevice, ev, sleep, waitFor, nodeHello, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string
before(async () => {
  env = await makeEnv({ AA_RPC_TIMEOUT_MS: '400' })
  const p = await env.pairDevice('l1'); devId = p.deviceId
  dev = new TestDevice(env, p.token, 'l1'); await dev.connect()
})
after(async () => { dev.close(); await env.close() })

test('core.hello negotiates version/features, returns limits + resume cursors, registers capabilities and presence', async () => {
  const p = await env.pairDevice('h1'); const d = new TestDevice(env, p.token, 'h1')
  await d.connect({ hello: false })
  const r = await d.rpc('core.hello', { protocolVersions: ['0.9', '1.0'], deviceToken: p.token, client: { kind: 'node', version: '1' }, features: ['events.after', 'deliver', 'nope'], node: nodeHello('h1', 3) })
  assert.equal(r.selectedVersion, '1.0'); assert.deepEqual(r.features.sort(), ['deliver', 'events.after']); assert.equal(r.deviceId, p.deviceId)
  assert.equal(r.limits.maxFrameBytes, 65536); assert.deepEqual(r.cursors, [])
  assert.equal(env.hub.isOnline(p.deviceId), true)
  const agents = await env.http('GET', '/api/v1/agents')
  assert.ok(agents.body.agents.some((a: { id: string; deviceId: string; deviceOnline: boolean }) => a.id === 'agent-1' && a.deviceId === p.deviceId && a.deviceOnline))
  const devs = await env.http('GET', '/api/v1/devices')
  assert.equal(devs.body.devices.find((x: { id: string }) => x.id === p.deviceId).online, true)
  // an older declaration revision never overwrites a newer one
  await d.rpc('core.node.update', { node: { ...nodeHello('h1', 2), agents: [] } })
  assert.equal((await env.db.query<{ node_rev: number }>(`SELECT node_rev FROM devices WHERE id=$1`, [p.deviceId])).rows[0]?.node_rev, 3)
  assert.equal((await env.http('GET', '/api/v1/agents')).body.agents.filter((a: { deviceId: string }) => a.deviceId === p.deviceId).length, 1)
  await d.rpc('core.presence.update' as never, {}).catch(() => {})
  d.close(); await waitFor(() => !env.hub.isOnline(p.deviceId))
  assert.equal(env.hub.presenceOf(p.deviceId).state, 'offline')
})

test('unknown version => E_UNSUPPORTED_VERSION; bad token => E_UNAUTHENTICATED; request before hello => E_UNAUTHENTICATED; admin token cannot open a device link', async () => {
  const p = await env.pairDevice('v1'); const d = new TestDevice(env, p.token, 'v1'); await d.connect({ hello: false })
  await assert.rejects(d.rpc('core.events.append', { sessionId: 'x', events: [ev('x', 'notice', 0)] }), (e: { code?: string }) => e.code === 'E_UNAUTHENTICATED')
  await assert.rejects(d.rpc('core.hello', { protocolVersions: ['9.0'], deviceToken: p.token, client: { kind: 'node', version: '1' }, node: nodeHello('v1') }), (e: { code?: string }) => e.code === 'E_UNSUPPORTED_VERSION')
  await assert.rejects(d.rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: 'aat_wrongwrongwrong', client: { kind: 'node', version: '1' }, node: nodeHello('v1') }), (e: { code?: string }) => e.code === 'E_UNAUTHENTICATED')
  await assert.rejects(d.rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: 'admin-token-for-tests-0123456789abcdef', client: { kind: 'node', version: '1' }, node: nodeHello('v1') }), (e: { code?: string }) => e.code === 'E_FORBIDDEN')
  await d.hello(); await assert.rejects(d.hello(), (e: { code?: string }) => e.code === 'E_CONFLICT')
  d.close()
})

test('pair over the websocket: unauthenticated core.pair then hello', async () => {
  const code = (await env.auth.createPairingCode({ kind: 'admin' }, {})).pairingCode
  const d = new TestDevice(env, 'x', 'w'); await d.connect({ hello: false })
  const r = await d.rpc('core.pair', { protocolVersions: ['1.0'], pairingCode: code, device: { id: 'w', name: 'w', platform: 'linux', os: {}, app: { name: 'a', version: '1' } }, client: { kind: 'node', version: '1' } })
  assert.ok(r.deviceToken.startsWith('aat_'))
  const d2 = new TestDevice(env, r.deviceToken, 'w'); await d2.connect(); d2.close(); d.close()
})

test('hello deadline: a socket that never says hello is closed; pre-auth frame flood is closed', async () => {
  const e2 = await makeEnv({ AA_HELLO_TIMEOUT_MS: '500' })
  try {
    const d = new TestDevice(e2, 'x'); await d.connect({ hello: false })
    assert.equal((await d.closed.promise).code, 4408)
    const f = new TestDevice(e2, 'x'); await f.connect({ hello: false })
    for (let i = 0; i < 12; i++) f.raw(JSON.stringify({ type: 'request', id: 'a' + i, method: 'core.ping', params: {} }))
    assert.equal((await f.closed.promise).code, 1008)
  } finally { await e2.close() }
})

test('oversized frame: > maxFrameBytes answered E_PAYLOAD_TOO_LARGE with the connection kept usable; absurdly large => close 1009', async () => {
  const p = await env.pairDevice('big'); const d = new TestDevice(env, p.token, 'big'); await d.connect()
  const big = JSON.stringify({ type: 'request', id: 'big1', method: 'core.ping', params: { pad: 'x'.repeat(70_000) } })
  await assert.rejects(new Promise((res, rej) => { d.ws.once('message', (m) => { const f = JSON.parse(m.toString()); f.ok === false ? rej(Object.assign(new Error('x'), { code: f.error.code, id: f.id })) : res(f) }); d.raw(big) }), (e: { code?: string; id?: string }) => e.code === 'E_PAYLOAD_TOO_LARGE' && e.id === 'big1')
  assert.ok((await d.rpc('core.ping', {})).serverTime, 'connection still usable')
  d.raw(JSON.stringify({ type: 'request', id: 'huge', method: 'core.ping', params: { pad: 'x'.repeat(200_000) } }))
  assert.equal((await d.closed.promise).code, 1009)
})

test('malformed / out-of-order / duplicate frames: bad JSON, unknown method, wrong direction, late & duplicate responses, unknown notification', async () => {
  const p = await env.pairDevice('mf'); const d = new TestDevice(env, p.token, 'mf'); await d.connect()
  const reply = (text: string) => new Promise<any>((res) => { d.ws.once('message', (m) => res(JSON.parse(m.toString()))); d.raw(text) })
  assert.equal((await reply('{nope')).error.code, 'E_VALIDATION')
  assert.equal((await reply('[1,2]')).error.code, 'E_VALIDATION')
  assert.equal((await reply(JSON.stringify({ type: 'request', id: 'u1', method: 'core.nothing.here', params: {} }))).error.code, 'E_UNSUPPORTED_METHOD')
  const wrongDir = await reply(JSON.stringify({ type: 'request', id: 'u2', method: 'node.ping', params: {} }))
  assert.equal(wrongDir.error.code, 'E_UNSUPPORTED_METHOD'); assert.equal(wrongDir.id, 'u2')
  assert.equal((await reply(JSON.stringify({ type: 'request', id: 'u3', method: 'core.events.append', params: { sessionId: 1 } }))).error.code, 'E_VALIDATION')
  d.raw(JSON.stringify({ type: 'response', id: 'never-asked', ok: true, result: {} }))   // unsolicited: ignored
  d.raw(JSON.stringify({ type: 'notification', method: 'core.future.thing', params: {} })) // unknown notification: ignored
  d.raw(Buffer.from([1, 2, 3]) as never)                                                     // binary: rejected, not fatal
  assert.ok((await d.rpc('core.ping', {})).serverTime)
  // duplicated request with the same idempotency key executes once, replays the first response
  await d.upsertSession('idem-s')
  const key = 'key-12345678'
  const evs = [ev('idem-s', 'notice', 0), ev('idem-s', 'notice', 1)]
  const a = await d.rpc('core.events.append', { sessionId: 'idem-s', events: evs }, { idempotencyKey: key })
  const b = await d.rpc('core.events.append', { sessionId: 'idem-s', events: evs }, { idempotencyKey: key })
  assert.deepEqual(a, b); assert.equal(a.accepted, 2)
  await assert.rejects(d.rpc('core.events.append', { sessionId: 'idem-s', events: [ev('idem-s', 'notice', 5)] }, { idempotencyKey: key }), (e: { code?: string }) => e.code === 'E_CONFLICT')
  d.close()
})

test('hub→device RPC: success, device error, timeout => E_TIMEOUT (read-only) / E_OUTCOME_UNKNOWN (side-effecting), never retried', async () => {
  const p = await env.pairDevice('rpc'); const d = new TestDevice(env, p.token, 'rpc'); await d.connect()
  let sendCalls = 0
  d.handlers.set('node.ping', () => ({ serverTime: 1 }))
  d.handlers.set('node.session.transcript', () => 'NO_REPLY')
  d.handlers.set('node.session.send', () => { sendCalls++; return 'NO_REPLY' })
  d.handlers.set('node.session.stop', () => { throw Object.assign(new Error('boom'), { code: 'E_NOT_FOUND' }) })
  assert.equal((await env.hub.callDevice(p.deviceId, 'node.ping', {})).serverTime, 1)
  await assert.rejects(env.hub.callDevice(p.deviceId, 'node.session.stop', { sessionId: 's', dropQueue: false }), (e: { code?: string }) => e.code === 'E_NOT_FOUND')
  const t0 = Date.now()
  await assert.rejects(env.hub.callDevice(p.deviceId, 'node.session.transcript', { sessionId: 's', includeTools: false, maxChars: 1000 }), (e: { code?: string }) => e.code === 'E_TIMEOUT')
  assert.ok(Date.now() - t0 >= 380 && Date.now() - t0 < 1500)
  await assert.rejects(env.hub.callDevice(p.deviceId, 'node.session.send', { sessionId: 's', inputId: crypto.randomUUID(), text: 'hi', when: 'now' }), (e: { code?: string; details?: { cause?: string } }) => e.code === 'E_OUTCOME_UNKNOWN' && e.details?.cause === 'timeout')
  await sleep(100); assert.equal(sendCalls, 1, 'a timed-out side-effecting call is never re-sent')
  await assert.rejects(env.hub.callDevice('no-such-device', 'node.ping', {}), (e: { code?: string }) => e.code === 'E_DEVICE_OFFLINE')
  // invalid params never leave the hub
  await assert.rejects(env.hub.callDevice(p.deviceId, 'node.session.send', { sessionId: 's' } as never), (e: { code?: string }) => e.code === 'E_VALIDATION')
  d.close()
})

test('in-flight calls on disconnect: side-effecting => E_OUTCOME_UNKNOWN, read-only => E_DEVICE_OFFLINE', async () => {
  const p = await env.pairDevice('dc'); const d = new TestDevice(env, p.token, 'dc'); await d.connect()
  d.handlers.set('node.session.send', () => 'NO_REPLY'); d.handlers.set('node.session.transcript', () => 'NO_REPLY')
  const w = env.hub.callDevice(p.deviceId, 'node.session.send', { sessionId: 's', inputId: crypto.randomUUID(), text: 'x', when: 'now' }, 5000)
  const r = env.hub.callDevice(p.deviceId, 'node.session.transcript', { sessionId: 's', includeTools: false, maxChars: 1000 }, 5000)
  const wr = assert.rejects(w, (e: { code?: string; details?: { cause?: string } }) => e.code === 'E_OUTCOME_UNKNOWN' && e.details?.cause === 'disconnect')
  const rr = assert.rejects(r, (e: { code?: string }) => e.code === 'E_DEVICE_OFFLINE')
  await sleep(50); d.terminate()
  await Promise.all([wr, rr])
  await waitFor(() => !env.hub.isOnline(p.deviceId))
})

test('deliver: ledger makes it idempotent; unknown outcome is never re-sent; offline => E_DEVICE_OFFLINE; archived rejected', async () => {
  const p = await env.pairDevice('dl'); const d = new TestDevice(env, p.token, 'dl'); await d.connect()
  await d.upsertSession('dl-s')
  const seen: any[] = []
  d.handlers.set('node.session.send', (params) => { seen.push(params); return { sessionId: params.sessionId, inputId: params.inputId, landed: 'prompt', queued: false } })
  const a = await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'hello', when: 'after_turn', clientMessageId: 'cm-1' } })
  assert.equal(a.status, 202); assert.equal(a.body.landed, 'prompt'); assert.equal(seen[0].when, 'after_turn'); assert.equal(seen[0].origin.kind, 'user')
  const b = await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'hello', when: 'after_turn', clientMessageId: 'cm-1' } })
  assert.equal(b.status, 202); assert.equal(seen.length, 1, 'same clientMessageId => not delivered twice')
  assert.equal((await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'DIFFERENT', clientMessageId: 'cm-1' } })).body.error.code, 'E_CONFLICT')
  // unknown outcome (device never answers) => 502 E_OUTCOME_UNKNOWN and the ledger blocks automatic re-send
  d.handlers.set('node.session.send', () => 'NO_REPLY')
  const u = await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'x', clientMessageId: 'cm-2' } })
  assert.equal(u.status, 502); assert.equal(u.body.error.code, 'E_OUTCOME_UNKNOWN')
  d.handlers.set('node.session.send', (params) => { seen.push(params); return { sessionId: params.sessionId, inputId: params.inputId, landed: 'prompt', queued: false } })
  const n = seen.length
  const u2 = await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'x', clientMessageId: 'cm-2' } })
  assert.equal(u2.body.error.code, 'E_OUTCOME_UNKNOWN'); assert.equal(seen.length, n)
  // validation
  assert.equal((await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: '', when: 'now' } })).status, 400)
  assert.equal((await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'x', when: 'sometime' } })).status, 400)
  assert.equal((await env.http('POST', '/api/v1/sessions/nope/messages', { body: { text: 'x' } })).status, 404)
  // stop passes through
  d.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0 }))
  assert.deepEqual((await env.http('POST', '/api/v1/sessions/dl-s/stop', { body: {} })).body, { stopped: true, droppedInputs: 0, humanStopped: true, pausedTaskIds: [] })
  // archive: device first, then the hub
  d.handlers.set('node.session.archive', () => ({ archived: true }))
  assert.equal((await env.http('POST', '/api/v1/sessions/dl-s/archive', { body: {} })).body.archived, true)
  assert.equal((await env.store.getMeta('dl-s'))?.state, 'archived')
  assert.equal((await env.http('POST', '/api/v1/sessions/dl-s/messages', { body: { text: 'x' } })).status, 409)
  d.close(); await waitFor(() => !env.hub.isOnline(p.deviceId))
})

test('deliver to an offline device => 503 E_DEVICE_OFFLINE', async () => {
  const p = await env.pairDevice('off'); const d = new TestDevice(env, p.token, 'off'); await d.connect(); await d.upsertSession('off-s'); d.close()
  await waitFor(() => !env.hub.isOnline(p.deviceId))
  const r = await env.http('POST', '/api/v1/sessions/off-s/messages', { body: { text: 'x' } })
  assert.equal(r.status, 503); assert.equal(r.body.error.code, 'E_DEVICE_OFFLINE')
})

test('reconnect with resume cursors: hello returns lastSeq/lastSource per session; replay of already-stored events is deduplicated; new ones continue the seq', async () => {
  const p = await env.pairDevice('rc'); const d = new TestDevice(env, p.token, 'rc'); await d.connect(); await d.upsertSession('rc-s')
  await d.append('rc-s', [0, 1, 2, 3, 4].map((i) => ev('rc-s', 'text_delta', i)))
  d.terminate(); await waitFor(() => !env.hub.isOnline(p.deviceId))
  const d2 = new TestDevice(env, p.token, 'rc'); const hello = await d2.connect()
  const cur = hello.cursors.find((c: { sessionId: string }) => c.sessionId === 'rc-s')
  assert.equal(cur.lastSeq, 5); assert.deepEqual(cur.lastSource, { streamId: 's1', seq: 4, index: 0 })
  // the device replays from its own journal starting a bit early (at-least-once)
  const r = await d2.append('rc-s', [3, 4, 5, 6].map((i) => ev('rc-s', 'text_delta', i)))
  assert.deepEqual(r, { lastSeq: 7, accepted: 2, duplicates: 2 })
  const all = await env.store.eventsAfter('rc-s', 0, 100)
  assert.deepEqual(all.events.map((e) => [e.seq, (e.source as { seq: number }).seq]), [[1, 0], [2, 1], [3, 2], [4, 3], [5, 4], [6, 5], [7, 6]])
  d2.close()
})

test('a second connection from the same device replaces the first (one socket per device)', async () => {
  const p = await env.pairDevice('one'); const a = new TestDevice(env, p.token, 'one'); await a.connect()
  const b = new TestDevice(env, p.token, 'one'); await b.connect()
  assert.equal((await a.closed.promise).code, 4409)
  assert.equal(env.hub.isOnline(p.deviceId), true)
  b.close(); await waitFor(() => !env.hub.isOnline(p.deviceId))
})

test('heartbeat: a peer that stops answering pings is dropped (close 4410); a responsive one is kept', async () => {
  const e2 = await makeEnv({ AA_HEARTBEAT_MS: '1000' })
  try {
    const p = await e2.pairDevice('hb')
    const live = new TestDevice(e2, p.token, 'hb'); await live.connect()
    await sleep(1500); assert.equal(e2.hub.isOnline(p.deviceId), true, 'auto-pong keeps it alive')
    live.close(); await waitFor(() => !e2.hub.isOnline(p.deviceId))
    const q = await e2.pairDevice('hb2')
    const silent = new TestDevice(e2, q.token, 'hb2')
    silent.ws = new WebSocket(e2.wsUrl, { autoPong: false }); await new Promise<void>((r) => silent.ws.once('open', () => r()))
    silent.ws.on('message', () => {}); silent.ws.on('close', (code) => { silent.closeInfo = { code, reason: '' } })
    const hello = new Promise<void>((r) => silent.ws.once('message', () => r()))
    silent.ws.send(JSON.stringify({ type: 'request', id: 'h', method: 'core.hello', params: { protocolVersions: ['1.0'], deviceToken: q.token, client: { kind: 'node', version: '1' }, node: nodeHello('hb2') } }))
    await hello
    await waitFor(() => silent.closeInfo !== undefined, 6000)
    assert.equal(silent.closeInfo?.code, 4410)
  } finally { await e2.close() }
})

test('slow device socket: outbound buffer over the cap => socket closed (1013), metric incremented', async () => {
  const e2 = await makeEnv({ AA_SOCKET_MAX_BUFFER: '16384', AA_RPC_TIMEOUT_MS: '2000' })
  try {
    const p = await e2.pairDevice('sl'); const d = new TestDevice(e2, p.token, 'sl'); await d.connect()
    d.ws.pause(); (d.ws as unknown as { _socket: { pause(): void } })._socket.pause()
    d.handlers.set('node.session.transcript', () => 'NO_REPLY')
    const calls: Promise<unknown>[] = []
    for (let i = 0; i < 300 && e2.hub.isOnline(p.deviceId); i++) {
      calls.push(e2.hub.callDevice(p.deviceId, 'node.tool.call', { tool: 't', args: { pad: 'x'.repeat(30_000) }, requestId: 'r' + i }, 1000).catch(() => undefined))
      if (i % 20 === 0) await sleep(5)
    }
    await Promise.all(calls)
    await waitFor(() => !e2.hub.isOnline(p.deviceId), 5000)
    assert.ok(e2.hub.metrics.slowDeviceSockets >= 1)
  } finally { await e2.close() }
})
