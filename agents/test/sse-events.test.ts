import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SseParser, subscribe, type SseMessage } from '../src/sse.ts'
import { formatWake, isChiefDelivery, parseHubEvent, WakeQueue } from '../src/events.ts'
import type { HubClient } from '../src/hub-client.ts'

test('SseParser: chunk splits, CRLF, multi-line data, comments, id and retry', () => {
  const p = new SseParser()
  const got: SseMessage[] = []
  for (const chunk of [': hi\r\n\r\nid: 7\r\nevent: wake\r\nda', 'ta: one\r\ndata: two\r\n', '\r\nretry: 1500\n\ndata: x\n\n']) got.push(...p.push(chunk))
  assert.deepEqual(got, [{ id: '7', event: 'wake', data: 'one\ntwo' }, { id: undefined, event: 'message', data: 'x' }])
  assert.equal(p.lastEventId, '7')
  assert.equal(p.retryMs, 1500)
})

test('parseHubEvent: json, text, keep-alive and unknown shapes', () => {
  assert.equal(parseHubEvent({ id: undefined, event: 'ping', data: '{}' }), undefined)
  assert.equal(parseHubEvent({ id: undefined, event: 'message', data: '' }), undefined)
  assert.deepEqual(parseHubEvent({ id: '1', event: 'message', data: JSON.stringify({ type: 'session_completed', session: 's1', summary: 'done' }) }), { id: '1', type: 'session_completed', text: 'session=s1 · done', sessionId: 's1' })
  assert.deepEqual(parseHubEvent({ id: undefined, event: 'stuck', data: 'plain words' }), { id: undefined, type: 'stuck', text: 'plain words' })
  assert.equal(parseHubEvent({ id: undefined, event: 'message', data: JSON.stringify({ kind: 'heartbeat' }) }), undefined)
  const big = parseHubEvent({ id: undefined, event: 'message', data: 'z'.repeat(5000) })
  assert.ok(big !== undefined && big.text.length < 1300)
})

test('WakeQueue merges a burst into one message and dedupes ids', async () => {
  const out: string[] = []
  const q = new WakeQueue(20, (text) => out.push(text))
  assert.equal(q.add({ id: 'a', type: 't', text: 'one' }), true)
  assert.equal(q.add({ id: 'a', type: 't', text: 'one again' }), false)
  q.add({ id: 'b', type: 't', text: 'two' })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(out.length, 1)
  assert.match(out[0] as string, /x2/)
  assert.equal(formatWake([{ id: undefined, type: 'x', text: 'y' }]).split('\n')[0], '[Anywhere hub event]')
})

test('receipt replay dedupes stable intent but different actors sharing a request id remain distinct', () => {
  const batches: string[]=[]
  const q=new WakeQueue(1000,text=>batches.push(text))
  const receipt={id:'1',type:'turn_done',text:'delivery',receipt:true,requestId:'same-request',recipientSessionId:'chief',sessionId:'worker',deliveryId:'intent-1'}
  assert.equal(q.add(receipt),true)
  assert.equal(q.add({...receipt,id:'2'}),false)
  assert.equal(q.add({...receipt,id:'3',deliveryId:'intent-2'}),true)
  q.flush();assert.equal(batches.length,1);assert.match(batches[0]!,/x2/)
  q.dispose()
})

const streamOf = (text: string): Response => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })

test('subscribe: reconnects with backoff and resumes with Last-Event-ID, stops on abort', async () => {
  const connects: Array<string | undefined> = []
  const hub: HubClient = {
    fetchBoard: () => { throw new Error('unused') },
    nextWake: async () => ({}),
    ackWake: async () => {},
    dailyRun: async () => ({}),
    userTimezone: async () => undefined,
    async openEvents(_signal, lastId) {
      connects.push(lastId)
      if (connects.length === 1) return streamOf('id: 5\ndata: {"type":"a"}\n\n')
      if (connects.length === 2) return new Response('nope', { status: 503 })
      return streamOf('id: 6\ndata: {"type":"b"}\n\n')
    },
  }
  const delays: number[] = []
  const abort = new AbortController()
  const seen: string[] = []
  await subscribe({
    hub, backoffInitialMs: 10, backoffMaxMs: 40,
    sleep: async (ms) => { delays.push(ms); if (delays.length >= 3) abort.abort() },
    onMessage: (m) => seen.push(m.data),
  }, abort.signal)
  assert.deepEqual(connects, [undefined, '5', '5'])
  assert.equal(seen.length, 2)
  assert.deepEqual(delays, [10, 20, 10], 'backoff doubles on consecutive failures and resets after data')
})

test('dispatch wake retains the worker delivery and recipient identity', () => {
  const e = parseHubEvent({ id:undefined,event:'message', data:JSON.stringify({kind:'turn_done',sessionId:'worker',summary:'finished',replySummary:'Delivered result',details:{receipt:true,replyTo:'chief',recipientSessionId:'chief',requestId:'task-request'}}) })
  assert.ok(e)
  assert.match(e.text,/Delivered result/)
  assert.equal(e.recipientSessionId,'chief')
  assert.equal(e.receipt,true)
  assert.equal(e.requestId,'task-request')
  assert.equal(isChiefDelivery(e,['chief']),true)
  assert.equal(isChiefDelivery({...e,requestId:undefined},['chief']),false)
})
