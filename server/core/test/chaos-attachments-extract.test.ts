/**
 * Chaos concurrency & TOCTOU race tests for:
 *  1. Content-addressed attachments: concurrent upload/dedupe vs expiry GC, rollback atomicity,
 *     stream abort temp-file cleanup, verifyAndPin TOCTOU, and read-vs-purge ENOENT handling.
 *  2. Extraction pipeline: multi-source concurrent claimWindow, NULL-subject buildWindows dedupe,
 *     strict AA_MONITOR_WORKER_CONCURRENCY enforcement across ticks & concurrent workers,
 *     worker-session archive-vs-retry races under device offline/online flaps, and start/stop timer leak.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, type Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { makeEnv, stopShared, sleep, type Env } from './helpers.ts'
import { AttachmentStore, purgeExpiredAttachments } from '../src/attachments/store.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows, claimWindow, completeWindow, requeueStaleWindows, type WindowRow } from '../src/extract/windows.ts'
import { ExtractionWorker } from '../src/extract/worker.ts'
import { archiveWindowSession, openWindowSession, sweepWindowSessions, type WorkerSessionDeps } from '../src/extract/worker-session.ts'
import { TaskService } from '../src/chief/tasks.ts'
import type { Hub } from '../src/hub/hub.ts'
import type { Db } from '../src/db/pool.ts'

function listFilesRecursive(dir: string): string[] {
  const out: string[] = []
  let entries: Dirent[]
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const full = join(dir, String(e.name))
    if (e.isDirectory()) out.push(...listFilesRecursive(full))
    else if (e.isFile()) out.push(full)
  }
  return out
}

const T0 = Date.parse('2026-11-20T01:00:00.000Z')
after(async () => { await stopShared() })

test('chaos attachments: 40 concurrent identical/distinct uploads + HTTP streams vs expiry GC, verifyAndPin & reads', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aa-chaos-att-'))
  const env = await makeEnv({
    AA_DATA_DIR: dataDir,
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
  }, { tokenizer: false })
  try {
    const store = new AttachmentStore({ db: env.db, cfg: env.cfg })
    const now = Date.now()
    const expiredAt = now - 10 * 86_400_000

    // Seed 6 expired attachments (3 sharing hot payload H0, 3 distinct payloads)
    const hotPayload = Buffer.from('HOT_SHARED_ATTACHMENT_PAYLOAD_'.repeat(128))
    const hotSha = createHash('sha256').update(hotPayload).digest('hex')
    const expiredStore = new AttachmentStore({ db: env.db, cfg: env.cfg, now: () => expiredAt })
    const seededExpired: string[] = []
    for (let i = 0; i < 3; i++) {
      const s = await expiredStore.save({ data: hotPayload, name: `old-hot-${String(i)}.txt`, mediaType: 'text/plain' })
      seededExpired.push(s.id)
    }
    for (let i = 0; i < 3; i++) {
      const s = await expiredStore.save({ data: Buffer.from(`old-unique-${String(i)}-${'x'.repeat(256)}`), name: `old-u-${String(i)}.txt`, mediaType: 'text/plain' })
      seededExpired.push(s.id)
    }

    // Create a session for verifyAndPin
    const dev = await env.pairDevice('att-chaos-dev')
    await env.db.query(
      `INSERT INTO sessions(id, device_id, agent_id, title, state, started_by, writes, created_at, last_at)
       VALUES ('ses_att_chaos', $1, 'agent-1', 'att', 'idle', 'you', false, $2, $2)`,
      [dev.deviceId, now],
    )

    // Race: 20 identical-SHA uploads (10 HTTP stream + 10 save()), 20 distinct uploads, 12 concurrent purges, concurrent reads & pins
    const savedIds: string[] = []
    const httpStatuses: number[] = []
    const errors: unknown[] = []

    const hotUploads = Array.from({ length: 20 }, (_, i) => async () => {
      if (i % 2 === 0) {
        const res = await fetch(`${env.base}/api/v1/attachments`, {
          method: 'POST',
          headers: {
            authorization: `Bearer admin-token-for-tests-0123456789abcdef`,
            'content-type': 'text/plain',
            'x-attachment-name': `hot-http-${String(i)}.txt`,
          },
          body: hotPayload,
        })
        httpStatuses.push(res.status)
        if (res.status !== 201) throw new Error(`unexpected upload status ${res.status}: ${await res.text()}`)
        const json = await res.json() as { attachment: { id: string; sha256: string } }
        assert.equal(json.attachment.sha256, hotSha)
        savedIds.push(json.attachment.id)
      } else {
        const saved = await store.save({ data: hotPayload, name: `hot-save-${String(i)}.txt`, mediaType: 'text/plain' })
        savedIds.push(saved.id)
      }
    })

    const distinctUploads = Array.from({ length: 20 }, (_, i) => async () => {
      const payload = Buffer.from(`distinct-payload-${String(i)}-${'Z'.repeat(512)}`)
      const saved = await store.save({ data: payload, name: `distinct-${String(i)}.txt`, mediaType: 'text/plain' })
      savedIds.push(saved.id)
      // Immediately read via HTTP
      const r = await fetch(`${env.base}/api/v1/attachments/${saved.id}`, {
        headers: { authorization: `Bearer admin-token-for-tests-0123456789abcdef` },
      })
      httpStatuses.push(r.status)
      assert.equal(r.status, 200)
      const buf = Buffer.from(await r.arrayBuffer())
      assert.deepEqual(buf, payload)
    })

    const purgeStorm = Array.from({ length: 12 }, () => async () => {
      await sleep(Math.floor(Math.random() * 10))
      await purgeExpiredAttachments(env.db, dataDir, now)
    })

    const pinStorm = Array.from({ length: 6 }, (_, i) => async () => {
      await sleep(5 + i * 3)
      const snap = savedIds.slice(0, 6)
      if (snap.length === 0) return
      const ordered = i % 2 === 0 ? [...snap] : [...snap].reverse()
      await store.verifyAndPin('ses_att_chaos', ordered.map((id) => ({
        id,
        name: 'f.txt',
        kind: 'file' as const,
        mediaType: 'text/plain',
        size: hotPayload.length,
        ref: `/api/v1/attachments/${id}`,
      })))
    })

    const results = await Promise.allSettled([
      ...hotUploads.map((fn) => fn()),
      ...distinctUploads.map((fn) => fn()),
      ...purgeStorm.map((fn) => fn()),
      ...pinStorm.map((fn) => fn()),
    ])
    for (const r of results) {
      if (r.status === 'rejected') errors.push(r.reason)
    }
    assert.deepEqual(errors, [], `concurrent attachment chaos produced errors: ${errors.map((e) => String(e)).join('; ')}`)
    assert.ok(httpStatuses.every((s) => s === 200 || s === 201), `unexpected HTTP statuses: ${httpStatuses.join(',')}`)

    // Final purge sweep to clear any expired rows
    await purgeExpiredAttachments(env.db, dataDir, now)

    // Verify DB <-> Disk exact bijection:
    // 1) Every surviving DB row has a valid blob with exact byte size and sha256
    const dbRows = (await env.db.query<{ id: string; sha256: string; size_bytes: number }>(`SELECT id, sha256, size_bytes FROM attachments`)).rows
    assert.equal(dbRows.length, 40, `expected all 40 fresh uploads to survive GC, got ${dbRows.length}`)
    const dbShas = new Set<string>()
    for (const row of dbRows) {
      dbShas.add(row.sha256)
      const p = store.blobPath(row.sha256)
      const st = statSync(p)
      assert.equal(st.size, row.size_bytes, `blob size mismatch for ${row.id}`)
      const actualSha = createHash('sha256').update(readFileSync(p)).digest('hex')
      assert.equal(actualSha, row.sha256, `blob sha256 mismatch for ${row.id}`)
    }

    // 2) Zero orphan blobs and zero leftover .tmp files on disk
    const diskFiles = listFilesRecursive(store.rootDir)
    const tmpFiles = diskFiles.filter((f) => f.includes('.tmp') || f.includes('.incoming-'))
    assert.deepEqual(tmpFiles, [], `leftover temp files on disk: ${tmpFiles.join(', ')}`)
    assert.equal(diskFiles.length, dbShas.size, `disk blob count (${diskFiles.length}) must equal unique DB sha256 count (${dbShas.size})`)
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('chaos attachments TOCTOU: stream abort temp cleanup, purge rollback atomicity, verifyAndPin vs purge, and GET ENOENT -> 404', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aa-chaos-att-toctou-'))
  const env = await makeEnv({
    AA_DATA_DIR: dataDir,
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'false',
  }, { tokenizer: false })
  t.after(async () => {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const store = new AttachmentStore({ db: env.db, cfg: env.cfg })

  await t.test('aborted saveStream leaves zero .incoming-*.tmp files', async () => {
    for (let i = 0; i < 30; i++) {
      async function* immediatelyFailingStream(): AsyncGenerator<Uint8Array> {
        throw new Error('client-aborted-immediately')
      }
      await assert.rejects(
        store.saveStream({ stream: immediatelyFailingStream(), name: `abort-${String(i)}.txt`, mediaType: 'text/plain' }),
        /client-aborted-immediately/,
      )
    }
    await sleep(80)
    const leakedTmps = listFilesRecursive(store.rootDir).filter((f) => f.includes('.incoming-') || f.includes('.tmp'))
    assert.deepEqual(leakedTmps, [], `aborted saveStream leaked ${leakedTmps.length} temp file(s): ${leakedTmps.join(', ')}`)
  })

  await t.test('purgeExpiredAttachments rollback never unlinks surviving DB blobs', async () => {
    const oldAt = Date.now() - 10 * 86_400_000
    const oldStore = new AttachmentStore({ db: env.db, cfg: env.cfg, now: () => oldAt })
    const a1 = await oldStore.save({ data: Buffer.from('rollback-blob-1'), name: 'r1.txt', mediaType: 'text/plain' })
    const a2 = await oldStore.save({ data: Buffer.from('rollback-blob-2'), name: 'r2.txt', mediaType: 'text/plain' })

    // Force Phase-1 transaction to fail right after DELETE (or on 2nd check) so Postgres rolls back the DELETE
    const faultDb: Db = Object.assign(Object.create(Object.getPrototypeOf(env.db)), env.db, {
      tx: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
        return env.db.tx(async (tx) => {
          const origQuery = tx.query.bind(tx)
          let sawDelete = false
          const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
            query: async (sql: string, params?: unknown[]) => {
              const res = await origQuery(sql, params)
              if (sql.includes('DELETE FROM attachments')) {
                sawDelete = true
                throw new Error('injected-tx-rollback-after-delete')
              }
              return res
            },
          })
          const out = await fn(wrappedTx)
          void sawDelete
          return out
        })
      },
    })
    await assert.rejects(purgeExpiredAttachments(faultDb, dataDir, Date.now()), /injected-tx-rollback-after-delete/)
    for (const att of [a1, a2]) {
      const row = await store.get(att.id)
      assert.ok(row, `DB row ${att.id} must survive rolled-back purge`)
      assert.equal(store.blobExists(row!.sha256), true, `DB row ${att.id} survived rollback but its blob was unlinked from disk!`)
    }
  })

  await t.test('verifyAndPin rejects E_NOT_FOUND when attachment purged between SELECT and UPDATE', async () => {
    const pinTarget = await store.save({ data: Buffer.from('pin-race-payload'), name: 'pin.txt', mediaType: 'text/plain' })
    const dev = await env.pairDevice('pin-dev')
    await env.db.query(
      `INSERT INTO sessions(id, device_id, agent_id, title, state, started_by, writes, created_at, last_at)
       VALUES ('ses_pin_race', $1, 'agent-1', 'pin', 'idle', 'you', false, $2, $2)`,
      [dev.deviceId, Date.now()],
    )
    // Even if the row somehow vanished inside the same transaction between SELECT and UPDATE, rowCount guard MUST throw E_NOT_FOUND
    const raceDb: Db = Object.assign(Object.create(Object.getPrototypeOf(env.db)), env.db, {
      tx: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
        return env.db.tx(async (tx) => {
          const origQuery = tx.query.bind(tx)
          const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
            query: async (sql: string, params?: unknown[]) => {
              const res = await origQuery(sql, params)
              if (sql.includes('SELECT id, sha256 FROM attachments WHERE id = ANY')) {
                await origQuery(`DELETE FROM attachments WHERE id=$1`, [pinTarget.id])
              }
              return res
            },
          })
          return fn(wrappedTx)
        })
      },
    })
    const raceStore = new AttachmentStore({ db: raceDb, cfg: env.cfg })
    await assert.rejects(
      raceStore.verifyAndPin('ses_pin_race', [{
        id: pinTarget.id,
        name: 'pin.txt',
        kind: 'file',
        mediaType: 'text/plain',
        size: 16,
        ref: pinTarget.ref,
      }]),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_NOT_FOUND',
      'verifyAndPin must throw E_NOT_FOUND when attachment was purged between SELECT and UPDATE',
    )
  })

  await t.test('GET /api/v1/attachments/:id returns 404 (not 500) on blob ENOENT race', async () => {
    const ghost = await store.save({ data: Buffer.from('ghost-read-payload'), name: 'ghost.txt', mediaType: 'text/plain' })
    const origBlobExists = AttachmentStore.prototype.blobExists
    AttachmentStore.prototype.blobExists = function (sha: string) {
      if (sha === ghost.sha256) {
        try { unlinkSync(this.blobPath(sha)) } catch { /* already gone */ }
        return true
      }
      return origBlobExists.call(this, sha)
    }
    try {
      const getRes = await fetch(`${env.base}/api/v1/attachments/${ghost.id}`, {
        headers: { authorization: `Bearer admin-token-for-tests-0123456789abcdef` },
      })
      assert.equal(getRes.status, 404, `ENOENT during GET read stream must return 404, got ${getRes.status}`)
    } finally {
      AttachmentStore.prototype.blobExists = origBlobExists
    }
  })
})

test('chaos extract: 16 concurrent claimWindow, NULL-subject buildWindows dedupe, strict concurrency cap, archive/retry races & start/stop timer', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aa-chaos-ext-'))
  const env = await makeEnv({
    AA_DATA_DIR: dataDir,
    AA_CONNECTORS_AUTOSTART: 'false',
    AA_EXTRACT_ENABLED: 'true',
    AA_MONITOR_MODE: 'bot',
    AA_MONITOR_WORKER_SESSIONS: 'true',
    AA_MONITOR_WORKER_CONCURRENCY: '2',
  }, { tokenizer: false })
  t.after(async () => {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const svc = new SourcesService(env.db)
  const now = T0 + 24 * 3600_000

  await t.test('concurrent buildWindows on NULL subject_id creates zero duplicates', async () => {
    const nullSrc = await svc.create({
      kind: 'webhook',
      name: 'null-subject-source',
      cloudAnalysis: true,
      monitoring: { mode: 'selected', targets: [{ id: 'wh-1', kind: 'group', label: 'wh', enabled: true, note: '' }] },
    })
    await env.db.query(
      `INSERT INTO source_events(source_id, external_id, subject_id, subject_kind, kind, occurred_at, received_at, actor, conversation, title, text, payload_hash)
       VALUES ($1, 'ns1', NULL, NULL, 'message', $2, $2, 'alice', 'c', '', 'hello 1', 'h-ns1'),
              ($1, 'ns2', NULL, NULL, 'message', $3, $3, 'bob', 'c', '', 'hello 2', 'h-ns2')`,
      [nullSrc.source.id, T0, T0 + 60_000],
    )
    const nowNull = T0 + 3600_000
    await Promise.all(Array.from({ length: 6 }, () => buildWindows(env.db, { idleMinutes: 10 }, nowNull)))
    const nullWins = (await env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE source_id=$1`, [nullSrc.source.id])).rows
    await env.db.query(`DELETE FROM source_windows WHERE source_id=$1`, [nullSrc.source.id])
    await env.db.query(`UPDATE information_sources SET cloud_analysis=false WHERE id=$1`, [nullSrc.source.id])
    assert.equal(nullWins.length, 1, `concurrent buildWindows on NULL subject_id created ${nullWins.length} duplicate windows`)
  })

  let keepIds: string[] = []
  await t.test('16 concurrent claimWindow callers racing 40 windows across 4 sources have zero double-claims', async () => {
    for (let s = 0; s < 4; s++) {
      const created = await svc.create({
        kind: 'wechat',
        name: `src-${String(s)}`,
        cloudAnalysis: true,
        monitoring: { mode: 'selected', targets: [{ id: `sub-${String(s)}`, kind: 'group', label: `Group ${String(s)}`, enabled: true, note: '' }] },
      })
      const events = Array.from({ length: 10 }, (_, k) => ({
        externalId: `ev-${String(s)}-${String(k)}`,
        occurredAt: new Date(T0 + k * 30 * 60_000).toISOString(),
        kind: 'message' as const,
        actor: 'u',
        conversation: `g-${String(s)}`,
        text: `window ${String(k)}`,
        subject: { id: `sub-${String(s)}`, kind: 'group' as const, label: `Group ${String(s)}` },
      }))
      await svc.ingest(created.source.id, { events })
    }
    const built = await buildWindows(env.db, { idleMinutes: 10 }, now)
    assert.equal(built.created, 40)

    const claimedIds: string[] = []
    await Promise.all(Array.from({ length: 16 }, async () => {
      while (true) {
        const w = await claimWindow(env.db, now, 60_000)
        if (!w) break
        claimedIds.push(w.id)
      }
    }))
    assert.equal(claimedIds.length, 40, `expected 40 claims, got ${claimedIds.length}`)
    assert.equal(new Set(claimedIds).size, 40, 'zero double-claims across 16 concurrent claimers')

    keepIds = claimedIds.slice(0, 8)
    await env.db.query(`DELETE FROM source_windows WHERE id <> ALL($1::text[])`, [keepIds])
    await env.db.query(`UPDATE source_windows SET state='closed', attempts=0, next_attempt_at=NULL WHERE id = ANY($1::text[])`, [keepIds])
  })

  const dev = await env.pairDevice('monitor-chaos-dev')
  await env.db.query(
    `UPDATE devices SET node_hello=$2 WHERE id=$1`,
    [dev.deviceId, JSON.stringify({
      device: { id: dev.deviceId, name: 'mon-dev', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
      presence: { state: 'online' },
      agents: [{ id: 'ag_monitor', name: '信息源Bot', kind: 'server-bot', engine: { runtime: 'dsh' }, state: 'idle' }],
      tools: [],
      revision: 1,
    })],
  )
  await env.db.query(
    `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ('ag_monitor', 'source_window_get', true, $1)`,
    [now],
  )

  let sessionSeq = 0
  let archiveOffline = false
  const openedSessions: string[] = []
  const archivedSessions: string[] = []
  const archivedStatus = new Map<string, boolean>()

  const fakeHub = Object.assign(Object.create(Object.getPrototypeOf(env.hub)), env.hub, {
    isOnline: (id: string) => id === dev.deviceId,
    openSession: async () => {
      const id = `ses_mon_chaos_${String(++sessionSeq)}`
      openedSessions.push(id)
      archivedStatus.set(id, false)
      await env.db.query(
        `INSERT INTO sessions(id, device_id, agent_id, title, state, started_by, writes, worker, created_at, last_at)
         VALUES ($1, $2, 'ag_monitor', 'mon', 'idle', 'chief', false, true, $3, $3)`,
        [id, dev.deviceId, now],
      )
      return { session: { id } }
    },
    deliver: async () => {
      await sleep(15)
      return { landed: 'prompt' }
    },
    archiveSession: async (sessionId: string) => {
      if (archiveOffline) throw new ProtocolError('E_DEVICE_OFFLINE', 'device offline')
      if (!archivedStatus.has(sessionId)) throw new ProtocolError('E_SESSION_NOT_FOUND', 'gone')
      archivedStatus.set(sessionId, true)
      archivedSessions.push(sessionId)
      return { archived: true }
    },
  }) as unknown as Hub
  const tasks = new TaskService(env.db)

  await t.test('AA_MONITOR_WORKER_CONCURRENCY=2 strictly enforced across maxWindows>cap, back-to-back ticks, and concurrent workers', async () => {
    const worker1 = new ExtractionWorker({ db: env.db, log: env.core.hub.log, cfg: env.cfg, hub: fakeHub, tasks, now: () => now })
    const worker2 = new ExtractionWorker({ db: env.db, log: env.core.hub.log, cfg: env.cfg, hub: fakeHub, tasks, now: () => now })

    const r1 = await worker1.runOnce({ maxWindows: 6 })
    const activeAfterR1 = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM source_windows WHERE state='processing'`)).rows[0]!.n)
    assert.equal(activeAfterR1, 2, `tick 1 with maxWindows=6 must enforce AA_MONITOR_WORKER_CONCURRENCY=2, got ${activeAfterR1} processing (run=${JSON.stringify(r1)})`)

    const r2 = await worker1.runOnce({ maxWindows: 3 })
    const activeAfterR2 = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM source_windows WHERE state='processing'`)).rows[0]!.n)
    assert.equal(r2.windows, 0, `tick 2 must claim 0 while 2/2 worker slots are busy, got ${r2.windows}`)
    assert.equal(activeAfterR2, 2, `active processing windows must stay capped at 2, got ${activeAfterR2}`)

    const procRows = (await env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE state='processing'`)).rows
    for (const w of procRows) await completeWindow(env.db, w.id, 'done', {}, now + 1000)

    await Promise.all([worker1.runOnce({ maxWindows: 4 }), worker2.runOnce({ maxWindows: 4 })])
    const activeAfterRace = Number((await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM source_windows WHERE state='processing'`)).rows[0]!.n)
    assert.ok(activeAfterRace <= 2, `concurrent workers exceeded AA_MONITOR_WORKER_CONCURRENCY=2: got ${activeAfterRace} active`)
  })

  await t.test('worker session archive-vs-retry under offline/online flaps and already-missing session convergence', async () => {
    const deps: WorkerSessionDeps = { db: env.db, hub: fakeHub, log: env.core.hub.log, cfg: env.cfg }
    const activeWin = (await env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE state='processing' LIMIT 1`)).rows[0]!
    const prevSesId = activeWin.session_id!

    // Sweep / archiveWindowSession must NOT archive an actively processing window!
    const procArchive = await archiveWindowSession(deps, activeWin.id)
    assert.equal(procArchive.archived, false, 'archiveWindowSession must not archive a window currently in processing state')

    // Mark stale and requeue -> offline archive defers -> online reopen archives old session first
    await env.db.query(`UPDATE source_windows SET next_attempt_at=$2 WHERE id=$1`, [activeWin.id, now - 1])
    assert.equal(await requeueStaleWindows(env.db, now), 1)

    archiveOffline = true
    const offRes = await archiveWindowSession(deps, activeWin.id)
    assert.equal(offRes.archived, false)
    assert.equal(offRes.error, 'E_DEVICE_OFFLINE')

    archiveOffline = false
    const newSesId = await openWindowSession(deps, activeWin, { agentId: 'ag_monitor', deviceId: dev.deviceId })
    assert.notEqual(newSesId, prevSesId)
    assert.ok(archivedSessions.includes(prevSesId), 'previous session must be archived before opening replacement')

    // Already-deleted session (E_SESSION_NOT_FOUND) must converge session_archived=true instead of retrying forever
    const doneWin = (await env.db.query<WindowRow>(`SELECT * FROM source_windows WHERE state='done' LIMIT 1`)).rows[0] ?? activeWin
    await env.db.query(`UPDATE source_windows SET state='done', session_id='ses_deleted_long_ago', session_archived=false WHERE id=$1`, [doneWin.id])
    const ghostRes = await archiveWindowSession(deps, doneWin.id)
    assert.equal(ghostRes.archived, true, 'already-missing session (E_SESSION_NOT_FOUND) must converge session_archived=true')
    await sweepWindowSessions(deps, now + 2000)
    const ghostRow = (await env.db.query<{ session_archived: boolean }>(`SELECT session_archived FROM source_windows WHERE id=$1`, [doneWin.id])).rows[0]!
    assert.equal(ghostRow.session_archived, true)
  })

  await t.test('ExtractionWorker.start() -> immediate stop() cancels startup timer', async () => {
    let tickRanAfterStop = false
    const timerWorker = new ExtractionWorker({ db: env.db, log: env.core.hub.log, cfg: env.cfg, hub: fakeHub, tasks, now: () => now })
    const origRunOnce = timerWorker.runOnce.bind(timerWorker)
    timerWorker.runOnce = async (o) => { tickRanAfterStop = true; return origRunOnce(o) }
    timerWorker.start()
    timerWorker.stop()
    await sleep(2_200)
    assert.equal(tickRanAfterStop, false, 'ExtractionWorker startup setTimeout fired AFTER stop()!')
  })
})
