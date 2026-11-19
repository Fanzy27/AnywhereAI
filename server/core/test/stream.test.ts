import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { makeEnv, TestDevice, ev, sleep, waitFor, openSse, ADMIN, type Env } from './helpers.ts'
import { Fanout, type Sink } from '../src/hub/fanout.ts'
import type { StreamMsg } from '@anywhereai/protocol'

let env: Env, dev: TestDevice
before(async () => {
  env = await makeEnv({ AA_STREAM_MAX_BACKLOG: '65536' })
  const p = await env.pairDevice('st'); dev = new TestDevice(env, p.token, 'st'); await dev.connect()
})
after(async () => { dev.close(); await env.close() })
let n = 0
const mk = async () => { const id = 'st-' + String(++n); await dev.upsertSession(id); return id }
const seqsOf = (msgs: any[]) => msgs.filter((m) => m.type === 'event').map((m) => m.event.seq as number)

test('SSE auth: no token / device token / bad ticket are refused; a one-shot ticket works once', async () => {
  const s = await mk()
  assert.equal((await openSse(`${env.base}/api/v1/sessions/${s}/stream`, null)).status, 401)
  const d = await env.pairDevice('x', 'device')
  assert.equal((await openSse(`${env.base}/api/v1/sessions/${s}/stream`, d.token)).status, 403)
  assert.equal((await openSse(`${env.base}/api/v1/sessions/${s}/stream?ticket=stk_nope12345`, null)).status, 401)
  assert.equal((await openSse(`${env.base}/api/v1/sessions/nope/stream`, ADMIN)).status, 404)
  const t = await env.http('POST', '/api/v1/stream-ticket', { body: { sessionId: s } })
  const ok = await openSse(`${env.base}/api/v1/sessions/${s}/stream?ticket=${t.body.ticket}`, null)
  assert.equal(ok.status, 200); ok.abort()
  assert.equal((await openSse(`${env.base}/api/v1/sessions/${s}/stream?ticket=${t.body.ticket}`, null)).status, 401, 'ticket is single-use')
})

test('live fan-out: subscribed first, then every committed event arrives in seq order exactly once, with meta barriers; nothing before commit', async () => {
  const s = await mk()
  const c = await openSse(`${env.base}/api/v1/sessions/${s}/stream`, ADMIN)
  await waitFor(() => c.msgs.some((m) => m.type === 'subscribed'))
  assert.equal(c.msgs.find((m) => m.type === 'subscribed').asOfSeq, 0)
  for (let b = 0; b < 10; b++) await dev.append(s, Array.from({ length: 10 }, (_, i) => ev(s, 'notice', b * 10 + i)))
  await waitFor(() => seqsOf(c.msgs).length === 100)
  assert.deepEqual(seqsOf(c.msgs), Array.from({ length: 100 }, (_, i) => i + 1))
  await dev.append(s, [ev(s, 'turn_started', 100)])
  await waitFor(() => c.msgs.some((m) => m.type === 'meta' && m.session.state === 'running'))
  // meta (a barrier) is ordered after the event that caused it
  const idx = c.msgs.findIndex((m) => m.type === 'event' && m.event.seq === 101)
  const midx = c.msgs.findIndex((m) => m.type === 'meta' && m.session.state === 'running')
  assert.ok(idx >= 0 && midx > idx)
  c.abort()
})

test('33 ms same-item coalescing merges adjacent text deltas (latest seq kept, text concatenated), never other kinds, never across barriers', async () => {
  const s = await mk()
  const c = await openSse(`${env.base}/api/v1/sessions/${s}/stream`, ADMIN)
  await waitFor(() => c.msgs.some((m) => m.type === 'subscribed'))
  const deltas = Array.from({ length: 50 }, (_, i) => ev(s, 'text_delta', i, { text: String.fromCharCode(97 + (i % 26)), messageId: 'm1' }))
  await dev.append(s, deltas)
  await dev.append(s, [ev(s, 'notice', 50), ev(s, 'text_delta', 51, { text: 'Z', messageId: 'm2' })])
  await waitFor(() => seqsOf(c.msgs).includes(52))
  await sleep(120)
  const evs = c.msgs.filter((m) => m.type === 'event').map((m) => m.event)
  assert.ok(evs.length < 52, 'expected merging, got ' + evs.length)
  const text = evs.filter((e) => e.kind === 'text_delta' && e.messageId === 'm1').map((e) => e.text).join('')
  assert.equal(text, deltas.map((d) => (d as { text: string }).text).join(''), 'no text lost or reordered')
  const seqs = evs.map((e) => e.seq); assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, 'order preserved'); assert.equal(seqs[seqs.length - 1], 52)
  assert.ok(evs.some((e) => e.coalescedFromSeq !== undefined))
  const notice = evs.find((e) => e.kind === 'notice'); assert.equal(notice.seq, 51)
  assert.equal(evs.find((e) => e.kind === 'text_delta' && e.messageId === 'm2').text, 'Z', 'different item is not merged')
  c.abort()
})

test('stream resume: Last-Event-ID / ?after replays the gap from the DB then continues live, exactly once, in order, while writes continue', async () => {
  const s = await mk()
  await dev.append(s, Array.from({ length: 30 }, (_, i) => ev(s, 'notice', i)))
  let stop = false; let k = 30
  const writer = (async () => { while (!stop) { await dev.append(s, [ev(s, 'notice', k++)]); await sleep(2) } })()
  try {
    for (let round = 0; round < 3; round++) {
      const c = await openSse(`${env.base}/api/v1/sessions/${s}/stream?after=seq:10`, ADMIN)
      await waitFor(() => c.msgs.some((m) => m.type === 'subscribed'))
      await sleep(150)
      const seqs = seqsOf(c.msgs)
      const last = seqs[seqs.length - 1] as number
      assert.deepEqual(seqs, Array.from({ length: last - 10 }, (_, i) => i + 11), 'gap-free, duplicate-free from after+1 through live')
      c.abort()
      const c2 = await openSse(`${env.base}/api/v1/sessions/${s}/stream`, ADMIN, { 'last-event-id': String(last) })
      await sleep(150)
      const seqs2 = seqsOf(c2.msgs)
      assert.equal(seqs2[0], last + 1); for (let i = 1; i < seqs2.length; i++) assert.equal(seqs2[i], (seqs2[i - 1] as number) + 1)
      c2.abort()
    }
  } finally { stop = true; await writer }
})

test('stream resume with a cursor the hub cannot honour => snapshot_required message then close', async () => {
  const s = await mk(); await dev.append(s, [ev(s, 'notice', 0)])
  const c = await openSse(`${env.base}/api/v1/sessions/${s}/stream?after=seq:99`, ADMIN)
  await waitFor(() => c.msgs.some((m) => m.type === 'snapshot_required'))
  assert.equal(c.msgs.find((m) => m.type === 'snapshot_required').reason, 'after_beyond_current')
  await waitFor(() => c.ended)
})

test('slow consumer is disconnected (not buffered without bound) and catches up from its cursor with every event exactly once, in order', async () => {
  const e2 = await makeEnv({ AA_MAX_FRAME_BYTES: '1048576', AA_STREAM_MAX_BACKLOG: '32768', AA_COALESCE_MS: '0' })
  try {
    const p = await e2.pairDevice('sc'); const d = new TestDevice(e2, p.token, 'sc'); await d.connect()
    await d.upsertSession('sc-s')
    // a subscriber that never reads: raw TCP socket, paused immediately
    const port = new URL(e2.base).port
    const sock = net.connect(Number(port), '127.0.0.1')
    await new Promise<void>((r) => sock.once('connect', () => r()))
    sock.write(`GET /api/v1/sessions/sc-s/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${ADMIN}\r\n\r\n`)
    sock.pause()
    await sleep(200) // let the SSE handshake + subscribed arrive
    const before = e2.fanout.stats.slowConsumers
    const big = 'y'.repeat(200_000)
    let i = 0
    while (e2.fanout.stats.slowConsumers === before && i < 60) {
      await d.append('sc-s', [ev('sc-s', 'text_delta', i, { text: big, messageId: 'm' + String(i) })])
      i++
    }
    assert.ok(e2.fanout.stats.slowConsumers > before, 'slow consumer must have been cut after ' + i + ' events (got ' + (e2.fanout.stats.slowConsumers - before) + ')')
    sock.destroy()
    // keep writing while the "client" is away
    for (let j = 0; j < 10; j++) await d.append('sc-s', [ev('sc-s', 'text_delta', i + j, { text: 'z', messageId: 'z' + String(j) })])
    const total = (await e2.store.getMeta('sc-s'))?.lastSeq as number
    // the reconnecting client only remembers it saw nothing: cursor 0
    const c = await openSse(`${e2.base}/api/v1/sessions/sc-s/stream?after=seq:0`, ADMIN)
    await waitFor(() => seqsOf(c.msgs).length >= total, 8000)
    assert.deepEqual(seqsOf(c.msgs), Array.from({ length: total }, (_, q) => q + 1))
    c.abort(); d.close()
  } finally { await e2.close() }
})

test('Fanout unit: backlog over the limit closes with slow_consumer; buffering mode drops events already replayed; barrier flushes pending first', async () => {
  const out: StreamMsg[] = []
  let backlog = 0; let closed: string | undefined
  const sink: Sink = { write: (m) => { out.push(m) }, backlog: () => backlog, close: (r) => { closed = r } }
  const f = new Fanout({ coalesceMs: 20, maxBacklog: 100, maxBuffered: 50 })
  const mkEv = (seq: number, text = 'a') => ({ type: 'event', event: { kind: 'text_delta', text, seq, sessionId: 's', agentPath: [], receivedAt: 1 } }) as unknown as StreamMsg
  const ch = f.attach('s', sink, { buffering: true })
  f.publish('s', mkEv(5)); f.publish('s', mkEv(6)); f.publish('s', mkEv(7))
  ch.direct(mkEv(5)); ch.direct(mkEv(6))        // replay of 5,6 from the DB
  ch.goLive(6)                                    // 5 and 6 held copies are dropped, 7 passes
  assert.deepEqual(out.map((m) => (m as { event: { seq: number } }).event.seq), [5, 6, 7])
  f.publish('s', mkEv(8, 'b')); f.publish('s', mkEv(9, 'c')); f.publish('s', mkEv(10, 'd'))   // inside the 33ms window: all merged
  f.publish('s', { type: 'queue', queue: { sessionId: 's', revision: 1, items: [] } })        // barrier flushes the merged one first
  const tail = out.slice(3)
  assert.equal(tail.length, 2); assert.equal((tail[0] as any).event.text, 'bcd'); assert.equal((tail[0] as any).event.seq, 10); assert.equal((tail[0] as any).event.coalescedFromSeq, 8); assert.equal(tail[1]?.type, 'queue')
  backlog = 1000; f.publish('s', mkEv(11))
  await new Promise<void>((r) => setTimeout(r, 50)) // let the 20ms coalescing timer fire
    assert.equal(closed, 'slow_consumer'); assert.equal(f.stats.slowConsumers, 1); assert.equal(f.subscribers, 0)
})
