/**
 * Load test: 20k events over 50 sessions through the real WebSocket link, plus snapshot / catch-up reads and live SSE fan-out lag. Own work.
 * Run: `npm run bench -w @anywhereai/core` (boots its own embedded Postgres 16 via scripts/with-pg.ts). fsync is off in the embedded DB, so absolute
 * numbers are optimistic for production disks; relative shape (batch size, concurrency) is what to read from this.
 */
import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, type SessionEventDraft } from '@anywhereai/protocol'
import { startEmbedded, createDatabase } from '../src/db/embedded.ts'
import { Db, runMigrations } from '../src/db/pool.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { AuthService } from '../src/auth/service.ts'
import { SessionStore } from '../src/store/sessions.ts'
import { Fanout } from '../src/hub/fanout.ts'
import { Hub } from '../src/hub/hub.ts'
import { buildServer } from '../src/http/server.ts'
import { loadConfig } from '../src/config.ts'
import { nodeHello } from '../test/helpers.ts'

const ADMIN = 'admin-load-test-token-0123456789abcdef'
const SESSIONS = 50, EVENTS = 20_000, BATCH = 50, INFLIGHT = 8
let url = process.env['AA_TEST_PG_URL']
let own: Awaited<ReturnType<typeof startEmbedded>> | undefined
if (!url) { own = await startEmbedded(); url = own.url }
const log = createRootLogger({ level: 'warn' })
const db = new Db(await createDatabase(url, 'ld' + randomBytes(4).toString('hex')), log)
await runMigrations(db)
const cfg = loadConfig({ AA_DATA_DIR: '/tmp/aa-load', AA_ADMIN_TOKEN: ADMIN, AA_PORT: '0', AA_HEARTBEAT_MS: '60000', AA_RPC_TIMEOUT_MS: '30000', AA_LOG_LEVEL: 'warn' })
const auth = new AuthService(db, log, { adminToken: ADMIN, pairingCodeTtlSec: 600, serverVersion: PROTOCOL_VERSION })
const store = new SessionStore(db, log, { catchupMaxEvents: cfg.AA_CATCHUP_MAX_EVENTS })
const fanout = new Fanout({ coalesceMs: cfg.AA_COALESCE_MS, maxBacklog: cfg.AA_STREAM_MAX_BACKLOG, maxBuffered: 5_000 })
const hub = new Hub({ db, log, cfg, auth, store, fanout, serverVersion: PROTOCOL_VERSION })
const app = await buildServer({ hub, log, cfg })
await app.listen({ host: '127.0.0.1', port: 0 })
const port = (app.server.address() as { port: number }).port

const code = await auth.createPairingCode({ kind: 'admin' }, {})
const paired = await auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'l', name: 'load', platform: 'linux', os: {}, app: { name: 'a', version: '1' } }, client: { kind: 'node', version: '1' } }, '127.0.0.1')
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/link`)
await new Promise<void>((r, j) => { ws.once('open', () => r()); ws.once('error', j) })
const pending = new Map<string, { resolve(v: any): void; reject(e: any): void }>()
ws.on('message', (m) => { const f = JSON.parse(m.toString()); const p = pending.get(f.id); if (!p) return; pending.delete(f.id); f.ok ? p.resolve(f.result) : p.reject(new Error(f.error.code)) })
let n = 0
const rpc = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => { const id = 'r' + String(n++); pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ type: 'request', id, method, params })) })
await rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: paired.deviceToken, client: { kind: 'node', version: '1' }, node: nodeHello('load') })
const ids = Array.from({ length: SESSIONS }, (_, i) => 'load-' + String(i))
for (const id of ids) await rpc('core.session.upsert', { session: { id, agentId: 'agent-1', title: id, state: 'idle', startedBy: 'device', writes: false } })

const pct = (a: number[], q: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0 }
const mk = (sid: string, i: number): SessionEventDraft => (i % 10 === 0
  ? { sessionId: sid, agentPath: [], receivedAt: Date.now(), source: { streamId: 's', seq: i, index: 0 }, kind: 'tool_call_started', callId: 'c' + String(i), tool: 'bash', input: '{"command":"ls -la"}' }
  : { sessionId: sid, agentPath: [], receivedAt: Date.now(), source: { streamId: 's', seq: i, index: 0 }, kind: 'text_delta', text: 'lorem ipsum dolor sit amet '.repeat(4), messageId: 'm' + String(Math.floor(i / 20)) }) as unknown as SessionEventDraft

// SSE subscriber on 5 sessions measures commit -> delivery lag
const lags: number[] = []
const sseAbort = new AbortController()
for (const sid of ids.slice(0, 5)) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/sessions/${sid}/stream`, { headers: { authorization: 'Bearer ' + ADMIN }, signal: sseAbort.signal })
  void (async () => { const dec = new TextDecoder(); let buf = ''
    try { for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) { buf += dec.decode(c, { stream: true }); let i: number; while ((i = buf.indexOf('\n\n')) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const d = b.split('\n').find((l) => l.startsWith('data: ')); if (d) { const m = JSON.parse(d.slice(6)); if (m.type === 'event') lags.push(Date.now() - m.event.receivedAt) } } } } catch { /* aborted */ } })()
}

// ── append: 20k events, batches of 50, 8 batches in flight over one socket ──
const perSession = EVENTS / SESSIONS
const work: { sid: string; from: number }[] = []
for (let from = 0; from < perSession; from += BATCH) for (const sid of ids) work.push({ sid, from })   // interleaves sessions
const lat: number[] = []
const t0 = performance.now()
let next = 0
await Promise.all(Array.from({ length: INFLIGHT }, async () => {
  for (;;) {
    const w = work[next++]; if (!w) return
    const s = performance.now()
    await rpc('core.events.append', { sessionId: w.sid, events: Array.from({ length: Math.min(BATCH, perSession - w.from) }, (_, k) => mk(w.sid, w.from + k)) })
    lat.push(performance.now() - s)
  }
}))
const ms = performance.now() - t0
console.log(`append   : ${EVENTS} events / ${SESSIONS} sessions, batch=${BATCH}, in-flight=${INFLIGHT}: ${ms.toFixed(0)} ms = ${Math.round(EVENTS / (ms / 1000))} events/s`)
console.log(`           batch latency ms p50=${pct(lat, 0.5).toFixed(1)} p95=${pct(lat, 0.95).toFixed(1)} p99=${pct(lat, 0.99).toFixed(1)}`)

// replay of the whole stream (device reconnect storm): everything is a duplicate
const t1 = performance.now()
let dups = 0
for (const sid of ids) for (let from = 0; from < perSession; from += BATCH) dups += (await rpc('core.events.append', { sessionId: sid, events: Array.from({ length: Math.min(BATCH, perSession - from) }, (_, k) => mk(sid, from + k)) })).duplicates
console.log(`replay   : ${EVENTS} duplicate events re-sent: ${(performance.now() - t1).toFixed(0)} ms, duplicates=${dups}, stored=${(await store.backlogStats()).events}`)

await new Promise((r) => setTimeout(r, 300))
console.log(`fan-out  : ${lags.length} events delivered to 5 SSE subscribers; commit->client lag ms p50=${pct(lags, 0.5)} p95=${pct(lags, 0.95)} p99=${pct(lags, 0.99)} (includes the 33ms coalescing window)`)

// ── reads ──
const snap: number[] = [], aft: number[] = []
for (const sid of ids) { let s = performance.now(); await store.snapshot(sid, 100); snap.push(performance.now() - s); s = performance.now(); await store.eventsAfter(sid, 0, 500); aft.push(performance.now() - s) }
console.log(`snapshot : 100-event window ms p50=${pct(snap, 0.5).toFixed(1)} p95=${pct(snap, 0.95).toFixed(1)} max=${Math.max(...snap).toFixed(1)}`)
console.log(`catch-up : events.after(0, limit 500) ms p50=${pct(aft, 0.5).toFixed(1)} p95=${pct(aft, 0.95).toFixed(1)} max=${Math.max(...aft).toFixed(1)}`)
const size = (await db.query<{ s: string }>(`SELECT pg_size_pretty(pg_database_size(current_database())) AS s`)).rows[0]?.s
console.log(`db size  : ${size} for ${EVENTS} events (${store.stats.appended} accepted, ${store.stats.duplicates} duplicates)`)

sseAbort.abort(); ws.close(); await hub.shutdown(); await app.close(); await db.close(); if (own) await own.stop()
process.exit(0)
