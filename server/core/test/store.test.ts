import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, type Env } from './helpers.ts'

let env: Env, devId: string, token: string, dev: TestDevice
before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('s1'); devId = p.deviceId; token = p.token
  dev = new TestDevice(env, token, 's1'); await dev.connect()
})
after(async () => { dev.close(); await env.close() })

let n = 0
const newSession = async (extra: Record<string, unknown> = {}) => { const id = 'sess-' + String(++n); await dev.upsertSession(id, extra); return id }

test('append: hub assigns seq, duplicate source is idempotent (also inside one batch), returns lastSeq', async () => {
  const s = await newSession()
  const a = await dev.append(s, [ev(s, 'turn_started', 0), ev(s, 'text_delta', 1), ev(s, 'text_delta', 1, {}, 1)])
  assert.deepEqual(a, { lastSeq: 3, accepted: 3, duplicates: 0 })
  const b = await dev.append(s, [ev(s, 'text_delta', 1), ev(s, 'text_delta', 2), ev(s, 'text_delta', 2)])
  assert.deepEqual(b, { lastSeq: 4, accepted: 1, duplicates: 2 })
  const c = await dev.append(s, [ev(s, 'turn_started', 0), ev(s, 'text_delta', 1, {}, 1)])
  assert.deepEqual(c, { lastSeq: 4, accepted: 0, duplicates: 2 })
  const rows = (await env.db.query<{ seq: number }>(`SELECT seq FROM session_events WHERE session_id=$1 ORDER BY seq`, [s])).rows.map((r) => r.seq)
  assert.deepEqual(rows, [1, 2, 3, 4])
  // a different stream with the same (seq,index) is a different source
  const d = await dev.append(s, [ev(s, 'text_delta', 1, {}, 0, 'other-stream')])
  assert.equal(d.accepted, 1)
})

test('append: another device cannot write into / see a session it does not own', async () => {
  const s = await newSession()
  const p2 = await env.pairDevice('other'); const d2 = new TestDevice(env, p2.token, 'other'); await d2.connect()
  await assert.rejects(d2.append(s, [ev(s, 'notice', 0)]), (e: { code?: string }) => e.code === 'E_SESSION_NOT_FOUND')
  await assert.rejects(d2.rpc('core.events.after', { sessionId: s, after: 'seq:0' }), (e: { code?: string }) => e.code === 'E_SESSION_NOT_FOUND')
  await assert.rejects(d2.upsertSession(s), (e: { code?: string }) => e.code === 'E_SESSION_BOUND_ELSEWHERE')
  d2.close()
})

test('append: sessionId mismatch / unknown session / empty batch / bad event are rejected with structured errors', async () => {
  const s = await newSession()
  await assert.rejects(dev.append(s, [ev('someone-else', 'notice', 0)]), (e: { code?: string }) => e.code === 'E_VALIDATION')
  await assert.rejects(dev.append('nope', [ev('nope', 'notice', 0)]), (e: { code?: string }) => e.code === 'E_SESSION_NOT_FOUND')
  await assert.rejects(dev.rpc('core.events.append', { sessionId: s, events: [] }), (e: { code?: string }) => e.code === 'E_VALIDATION')
  const noSource = ev(s, 'notice', 0); delete (noSource as { source?: unknown }).source
  await assert.rejects(dev.append(s, [noSource]), (e: { code?: string }) => e.code === 'E_VALIDATION')
  await assert.rejects(dev.append(s, [{ ...ev(s, 'turn_ended', 0), outcome: 'bogus' } as never]), (e: { code?: string }) => e.code === 'E_VALIDATION')
})

test('seq is gapless and strictly monotonic under concurrent appends (many batches, same session)', async () => {
  const s = await newSession()
  const batches = Array.from({ length: 40 }, (_, b) => dev.append(s, Array.from({ length: 25 }, (_, i) => ev(s, 'text_delta', b * 25 + i))))
  const res = await Promise.all(batches)
  assert.equal(res.reduce((a, r) => a + r.accepted, 0), 1000)
  const rows = (await env.db.query<{ seq: number; source_seq: number }>(`SELECT seq, source_seq FROM session_events WHERE session_id=$1 ORDER BY seq`, [s])).rows
  assert.equal(rows.length, 1000)
  rows.forEach((r, i) => assert.equal(r.seq, i + 1))
  // arrival order of batches on one socket == frame order, so source order is preserved too
  rows.forEach((r, i) => assert.equal(r.source_seq, i))
  assert.equal((await env.store.getMeta(s))?.lastSeq, 1000)
})

test('seq stays gapless with two devices-worth of concurrent writers + hub-generated events on one session', async () => {
  const s = await newSession()
  const hubEv = (i: number) => ({ sessionId: s, agentPath: [], receivedAt: Date.now(), kind: 'notice', tone: 'info', text: 'h' + String(i) }) as never
  await Promise.all([
    ...Array.from({ length: 20 }, (_, b) => dev.append(s, [ev(s, 'text_delta', b)])),
    ...Array.from({ length: 20 }, (_, i) => env.store.append(null, s, [hubEv(i)])),
  ])
  const rows = (await env.db.query<{ seq: number }>(`SELECT seq FROM session_events WHERE session_id=$1 ORDER BY seq`, [s])).rows
  assert.deepEqual(rows.map((r) => r.seq), Array.from({ length: 40 }, (_, i) => i + 1))
})

test('snapshot asOfSeq is consistent with concurrent appends (events <= asOfSeq complete, none above)', async () => {
  const s = await newSession()
  let stop = false
  let k = 0
  const writer = (async () => { while (!stop) { await dev.append(s, [ev(s, 'text_delta', k++), ev(s, 'text_delta', k++)]) } })()
  try {
    for (let i = 0; i < 40; i++) {
      const snap = await env.store.snapshot(s, 500)
      const seqs = snap.events.map((e) => e.seq)
      assert.ok(seqs.every((q) => q <= snap.asOfSeq), 'event above watermark')
      if (snap.asOfSeq > 0) assert.equal(seqs[seqs.length - 1], snap.asOfSeq, 'window must end exactly at asOfSeq')
      for (let j = 1; j < seqs.length; j++) assert.equal(seqs[j], (seqs[j - 1] as number) + 1, 'window must be contiguous')
      assert.equal(snap.session.lastSeq, snap.asOfSeq)
      assert.equal(snap.cursor, 'seq:' + String(snap.asOfSeq))
      // and snapshot + after(asOfSeq) never loses or duplicates anything
      const rest = await env.store.eventsAfter(s, snap.asOfSeq, 500)
      if (rest.events.length > 0) assert.equal(rest.events[0]?.seq, snap.asOfSeq + 1)
    }
  } finally { stop = true; await writer }
})

test('events.after: catch-up pages, nextCursor/hasMore, and the three snapshotRequired reasons', async () => {
  const s = await newSession()
  await dev.append(s, Array.from({ length: 10 }, (_, i) => ev(s, 'text_delta', i)))
  const p1 = await env.store.eventsAfter(s, 0, 4)
  assert.deepEqual(p1.events.map((e) => e.seq), [1, 2, 3, 4]); assert.equal(p1.hasMore, true); assert.equal(p1.nextCursor, 'seq:4'); assert.equal(p1.snapshotRequired, false)
  const p2 = await env.store.eventsAfter(s, 4, 100)
  assert.deepEqual(p2.events.map((e) => e.seq), [5, 6, 7, 8, 9, 10]); assert.equal(p2.hasMore, false)
  const none = await env.store.eventsAfter(s, 10)
  assert.equal(none.events.length, 0); assert.equal(none.nextCursor, 'seq:10'); assert.ok(none.queue, 'queue replayed even when nothing new')
  const ahead = await env.store.eventsAfter(s, 11)
  assert.equal(ahead.snapshotRequired, true); assert.equal(ahead.snapshotRequiredReason, 'after_beyond_current')
  await env.store.resetSession(s)
  const before = await env.store.eventsAfter(s, 3)
  assert.equal(before.snapshotRequired, true); assert.equal(before.snapshotRequiredReason, 'before_reset')
  // too many events
  const t = await makeEnv({ AA_CATCHUP_MAX_EVENTS: '100' })
  try {
    const p = await t.pairDevice('tm'); const d = new TestDevice(t, p.token, 'tm'); await d.connect(); await d.upsertSession('big')
    for (let i = 0; i < 3; i++) await d.append('big', Array.from({ length: 50 }, (_, j) => ev('big', 'text_delta', i * 50 + j)))
    const r = await t.store.eventsAfter('big', 10, 50)
    assert.equal(r.snapshotRequired, true); assert.equal(r.snapshotRequiredReason, 'too_many_events')
    assert.equal((await t.store.eventsAfter('big', 60, 50)).snapshotRequired, false)
    d.close()
  } finally { await t.close() }
})

test('history pagination goes backwards, never advances the live cursor, and is stable while appends continue', async () => {
  const s = await newSession()
  await dev.append(s, Array.from({ length: 30 }, (_, i) => ev(s, 'text_delta', i)))
  const snap = await env.store.snapshot(s, 10)
  assert.deepEqual(snap.events.map((e) => e.seq), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]); assert.equal(snap.hasMoreBefore, true); assert.equal(snap.oldestOrderSeq, 21)
  const liveCursor = snap.cursor
  await dev.append(s, [ev(s, 'text_delta', 100)])
  const h1 = await env.store.history(s, snap.oldestOrderSeq as number, 10)
  assert.deepEqual(h1.events.map((e) => e.seq), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]); assert.equal(h1.hasMore, true); assert.equal(h1.nextBeforeOrderSeq, 11); assert.equal(h1.cursorAdvance, 'none')
  const h2 = await env.store.history(s, 11, 10)
  assert.deepEqual(h2.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); assert.equal(h2.hasMore, false); assert.equal(h2.nextBeforeOrderSeq, null)
  // reading history changed nothing about live state
  assert.equal((await env.store.getMeta(s))?.lastSeq, 31)
  assert.equal(liveCursor, 'seq:30')
  assert.equal((await env.store.eventsAfter(s, 30)).events[0]?.seq, 31)
  // over REST
  const r = await env.http('GET', `/api/v1/sessions/${s}/history?beforeOrderSeq=11&limit=5`)
  assert.equal(r.status, 200); assert.deepEqual(r.body.events.map((e: { seq: number }) => e.seq), [6, 7, 8, 9, 10]); assert.equal(r.body.cursorAdvance, 'none')
})

test('state is derived by the hub from events: running / waiting_user / idle / queued / archived', async () => {
  const s = await newSession()
  const st = async () => (await env.store.getMeta(s))?.state
  assert.equal(await st(), 'idle')
  await dev.append(s, [ev(s, 'turn_started', 0)]); assert.equal(await st(), 'running')
  await dev.append(s, [ev(s, 'app_request', 1)]); assert.equal(await st(), 'waiting_user')
  await dev.append(s, [ev(s, 'app_resolved', 2, { requestId: 'rq1', by: 'user' })]); assert.equal(await st(), 'running')
  await dev.append(s, [ev(s, 'turn_ended', 3, {outcome:{kind:'completed'}})]); assert.equal(await st(), 'idle')
  assert.equal((await env.store.getMeta(s))?.turnCount, 1)
  // sub-agent turns do not flip the root state
  await dev.append(s, [ev(s, 'turn_started', 4, { agentPath: ['sub1'] })]); assert.equal(await st(), 'idle')
  // queue via notification => queued
  dev.ws.send(JSON.stringify({ type: 'notification', method: 'core.queue.update', params: { sessionId: s, revision: 1, items: [{ inputId: crypto.randomUUID(), status: 'queued', position: 0 }] } }))
  await new Promise((r) => setTimeout(r, 150)); assert.equal(await st(), 'queued'); assert.equal((await env.store.getMeta(s))?.queued, 1)
  // an older revision is ignored
  dev.ws.send(JSON.stringify({ type: 'notification', method: 'core.queue.update', params: { sessionId: s, revision: 1, items: [] } }))
  await new Promise((r) => setTimeout(r, 100)); assert.equal((await env.store.getMeta(s))?.queued, 1)
  dev.ws.send(JSON.stringify({ type: 'notification', method: 'core.queue.update', params: { sessionId: s, revision: 2, items: [] } }))
  await new Promise((r) => setTimeout(r, 100)); assert.equal(await st(), 'idle')
  await env.store.archive(s); assert.equal(await st(), 'archived')
  await dev.append(s, [ev(s, 'turn_started', 9)]); assert.equal(await st(), 'archived', 'late events never un-archive')
})

test('write lease: second session in the same cwd gets E_WRITE_LEASE_TAKEN with holder; archive releases; read-only sessions never conflict', async () => {
  const a = await newSession({ cwd: '/work/proj', writes: true })
  assert.equal((await env.store.getMeta(a))?.writes, true)
  const b = 'sess-lease-b'
  await assert.rejects(dev.upsertSession(b, { cwd: '/work//proj/', writes: true }), (e: { code?: string; details?: { holder?: { sessionId?: string } } }) => e.code === 'E_WRITE_LEASE_TAKEN' && e.details?.holder?.sessionId === a)
  assert.equal(await env.store.getMeta(b), undefined, 'failed upsert must not leave a session behind')
  const ro = await newSession({ cwd: '/work/proj', writes: false })
  assert.equal((await env.store.getMeta(ro))?.writes, false)
  await assert.rejects(dev.upsertSession('sess-lease-c', { cwd: '/work/proj/../x', writes: true }), (e: { code?: string }) => e.code === 'E_VALIDATION')
  await env.store.archive(a)
  await dev.upsertSession(b, { cwd: '/work/proj', writes: true })
  assert.equal((await env.store.getMeta(b))?.writes, true)
  const active = (await env.db.query(`SELECT 1 FROM leases WHERE cwd='/work/proj' AND released_at IS NULL`)).rowCount
  assert.equal(active, 1)
})

test('event_raw retention prunes rows older than 30 days', async () => {
  const s = await newSession()
  await env.db.query(`INSERT INTO event_raw(session_id, received_at, payload) VALUES ($1,$2,'{}'),($1,$3,'{}')`, [s, Date.now() - 31 * 86400_000, Date.now()])
  assert.equal(await env.store.pruneRaw(), 1)
})
