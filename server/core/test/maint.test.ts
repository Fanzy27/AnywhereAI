import { test, after, before, mock } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'
import { Maintenance } from '../src/maint/timers.ts'
import { TicketStore } from '../src/auth/tickets.ts'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'

let env: Env
before(async () => { env = await makeEnv() })
after(async () => { await env.close() })

const opts = { intervalMs: 1000, ticketSweepMs: 100, rawRetentionDays: 30, idempotencyTtlHours: 48, pairingRetentionHours: 24 }
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r)) }

test('timers: registered at start, fire on their interval (fake timers), never overlap, cleared on stop', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  try {
    const calls: Record<string, number> = { raw: 0, pairing: 0, tickets: 0, idem: 0 }
    let release!: () => void; let slow = false
    const stub = {
      db: { query: async () => { calls['idem']!++; return { rowCount: 3 } } },
      log: createRootLogger({ level: 'silent' }),
      store: { pruneRaw: async () => { calls['raw']!++; if (slow) await new Promise<void>((r) => { release = r }); return 1 } },
      auth: { purgeExpired: async () => { calls['pairing']!++; return 0 } },
      tickets: { sweep: () => { calls['tickets']!++; return 0 } },
    }
    const m = new Maintenance(stub as never, opts)
    assert.equal(m.active, 0)
    m.start(); m.start()                      // idempotent
    assert.equal(m.active, 4)
    mock.timers.tick(100); await flush()
    assert.equal(calls['tickets'], 1); assert.equal(calls['raw'], 0)
    for (let i = 0; i < 9; i++) { mock.timers.tick(100); await flush() }   // t=1000: the slow-class jobs fire once
    assert.deepEqual([calls['raw'], calls['pairing'], calls['idem']], [1, 1, 1])
    assert.equal(calls['tickets'], 10)
    slow = true
    mock.timers.tick(1000); await flush()     // starts a slow pruneRaw
    mock.timers.tick(1000); await flush()     // next tick while still running => skipped
    assert.equal(calls['raw'], 2, 'overlapping run was skipped')
    release(); await flush()
    m.stop(); assert.equal(m.active, 0)
    const before = { ...calls }
    mock.timers.tick(10_000); await flush()
    assert.deepEqual(calls, before, 'nothing fires after stop')
  } finally { mock.timers.reset() }
})

test('a failing job is logged and does not stop the others or throw', async () => {
  const logs: string[] = []
  const log = createRootLogger({ level: 'warn', destination: { write: (s: string) => { logs.push(s); return true } } as unknown as NodeJS.WritableStream })
  const m = new Maintenance({ db: { query: async () => ({ rowCount: 0 }) }, log, store: { pruneRaw: async () => { throw new Error('boom') } }, auth: { purgeExpired: async () => 2 }, tickets: { sweep: () => 0 } } as never, opts)
  const r = await m.runAll()
  assert.equal(r['pairingCodes'], 2); assert.equal(r['pruneRaw'], 0)
  assert.ok(logs.join('').includes('maintenance job failed'))
})

test('real jobs delete exactly the expired rows (raw > retention, pairing codes expired > retention, idempotency > ttl, expired tickets)', async () => {
  const now = Date.now()
  const p = await env.pairDevice('mt')
  await env.db.query(`INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, created_at, last_at) VALUES ('mt-s','a',$1,'t','idle','you',$2,$2)`, [p.deviceId, now])
  await env.db.query(`INSERT INTO event_raw(session_id, received_at, payload) VALUES ('mt-s',$1,'{}'),('mt-s',$2,'{}')`, [now - 31 * 86_400_000, now])
  const pc = (id: string, exp: number) => env.db.query(`INSERT INTO pairing_codes(id, hash, role, prefix, created_at, expires_at) VALUES ($1,$2,'device','abcd',$3,$4)`, [id, id.padEnd(64, '0'), now - 1000, exp])
  await pc('old', now - 25 * 3_600_000); await pc('recent', now - 3_600_000); await pc('live', now + 600_000)
  const idem = (k: string, at: number) => env.db.query(`INSERT INTO idempotency_keys(device_id, key, method, params_hash, response, created_at) VALUES ($1,$2,'core.ping','h',NULL,$3)`, [p.deviceId, k, at])
  await idem('old', now - 49 * 3_600_000); await idem('fresh', now - 3_600_000)
  let t = now; const tickets = new TicketStore(() => t)
  tickets.issue({ kind: 'admin' }, 's1', 1000); tickets.issue({ kind: 'admin' }, 's2', 60_000); t = now + 5000
  const m = new Maintenance({ db: env.db, log: env.hub.log, store: env.store, auth: env.auth, tickets }, opts)
  const r = await m.runAll()
  assert.equal(r['pruneRaw'], 1); assert.equal(r['pairingCodes'], 1); assert.equal(r['idempotencyKeys'], 1); assert.equal(r['streamTickets'], 1)
  assert.equal(tickets.size, 1)
  assert.deepEqual((await env.db.query(`SELECT id FROM pairing_codes WHERE id IN ('old','recent','live') ORDER BY id`)).rows.map((x) => x.id), ['live', 'recent'])
  assert.deepEqual((await env.db.query(`SELECT key FROM idempotency_keys`)).rows.map((x) => x.key), ['fresh'])
  assert.equal((await env.db.query(`SELECT count(*)::int AS n FROM event_raw WHERE session_id='mt-s'`)).rows[0]!.n, 1)
})

test('boot registers the timers and shutdown clears them; config has sane defaults and env overrides', async () => {
  assert.equal(env.maint.active, 11, 'sourceEvents, retention, docHistory, pruneRaw, pairingCodes, idempotencyKeys, streamTickets, reconcileSessions, attachments, ledgers, kernelOutbox')
  const e2 = await makeEnv({ AA_MAINT_INTERVAL_MS: '5000' })
  assert.equal(e2.maint.active, 11); await e2.close(); assert.equal(e2.maint.active, 0)
  const d = loadConfig({ AA_DATA_DIR: '/tmp/aa-x' })
  assert.deepEqual([d.AA_MAINT_INTERVAL_MS, d.AA_TICKET_SWEEP_MS, d.AA_RAW_RETENTION_DAYS, d.AA_IDEMPOTENCY_TTL_HOURS, d.AA_PAIRING_RETENTION_HOURS, d.AA_PGVECTOR], [3_600_000, 60_000, 30, 48, 24, false])
  assert.equal(d.AA_LEDGER_TTL_DAYS, 7, 'ledger TTL default 7 days')
  assert.equal(loadConfig({ AA_DATA_DIR: '/tmp/aa-x', AA_LEDGER_TTL_DAYS: '3' }).AA_LEDGER_TTL_DAYS, 3)
  const o = loadConfig({ AA_DATA_DIR: '/tmp/aa-x', AA_RAW_RETENTION_DAYS: '7', AA_PGVECTOR: '1' })
  assert.equal(o.AA_RAW_RETENTION_DAYS, 7); assert.equal(o.AA_PGVECTOR, true)
})
