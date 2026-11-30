import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@anywhereai/protocol'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Db } from '../src/db/pool.ts'
import { startEmbedded, createDatabase } from '../src/db/embedded.ts'
import { bootCore } from '../src/boot.ts'
import { ADMIN, TestDevice, ev, waitFor } from './helpers.ts'
import { inboxBus } from '../src/extract/inbox-bus.ts'
import { pruneSseReplay } from '../src/hub/sse-replay.ts'

interface RawSseFrame {
  id?: string
  event?: string
  data: any
}

async function openRawSse(url: string, token: string, headers: Record<string, string> = {}) {
  const ac = new AbortController()
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, ...headers },
    signal: ac.signal,
  })
  const frames: RawSseFrame[] = []
  let ended = false
  if (res.status === 200 && res.body) {
    const dec = new TextDecoder()
    let buf = ''
    void (async () => {
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true })
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const lines = block.split('\n')
            const idLine = lines.find((l) => l.startsWith('id: '))
            const evLine = lines.find((l) => l.startsWith('event: '))
            const dataLine = lines.find((l) => l.startsWith('data: '))
            if (!dataLine) continue
            frames.push({
              ...(idLine ? { id: idLine.slice(4).trim() } : {}),
              ...(evLine ? { event: evLine.slice(7).trim() } : {}),
              data: JSON.parse(dataLine.slice(6)),
            })
          }
        }
      } catch {
        /* aborted */
      }
      ended = true
    })()
  }
  return { status: res.status, frames, abort: () => ac.abort(), get ended() { return ended } }
}

test('SSE replay across Core restarts: zero missed events, monotonic IDs, live handoff dedupe, and pruned gap/reset', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-sse-replay-'))
  let pgStop: (() => Promise<void>) | undefined
  let url = process.env['AA_TEST_PG_URL']
  if (!url) {
    const pg = await startEmbedded()
    url = pg.url
    pgStop = pg.stop
  }
  const dbUrl = await createDatabase(url, 'sse_' + randomBytes(4).toString('hex'))
  const log = createRootLogger({ level: 'silent' })
  const cfg = loadConfig({
    AA_DATA_DIR: join(root, 'data'),
    AA_ADMIN_TOKEN: ADMIN,
    AA_PORT: '0',
    AA_HEARTBEAT_MS: '60000',
    AA_RPC_TIMEOUT_MS: '2000',
    AA_HELLO_TIMEOUT_MS: '2000',
    AA_MAINT_INTERVAL_MS: '3600000',
  })

  // ── Core #1 ──────────────────────────────────────────────────────────────────────────────────────
  const db1 = new Db(dbUrl, log)
  const core1 = await bootCore(cfg, log, db1, { tokenizer: false })
  const port1 = (core1.app.server.address() as { port: number }).port
  const base1 = `http://127.0.0.1:${String(port1)}`

  const pairCode = await core1.auth.createPairingCode({ kind: 'admin' }, { role: 'device', scope: 'write' })
  const paired = await core1.auth.pair({
    protocolVersions: [PROTOCOL_VERSION],
    pairingCode: pairCode.pairingCode,
    device: { id: 'local-sse-dev', name: 'sse-dev', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')

  const fakeEnv1 = { wsUrl: `ws://127.0.0.1:${String(port1)}/api/v1/link` } as any
  const dev1 = new TestDevice(fakeEnv1, paired.deviceToken, 'sse-dev')
  await dev1.connect()

  const clientSse1 = await openRawSse(`${base1}/api/v1/client/events`, ADMIN)
  const chiefSse1 = await openRawSse(`${base1}/api/v1/chief/events`, ADMIN)
  assert.equal(clientSse1.status, 200)
  assert.equal(chiefSse1.status, 200)

  await dev1.upsertSession('ses_replay_1')
  await dev1.append('ses_replay_1', [ev('ses_replay_1', 'user_message', 1, { input: 'first', evidence: 'conversation' })])
  core1.chief.events.emit({ kind: 'turn_done', sessionId: 'ses_replay_1', summary: 'chief-one' })
  core1.chief.events.emit({ kind: 'task_done', taskId: 'tsk_1', summary: 'chief-two' })

  await waitFor(() =>
    clientSse1.frames.some((f) => f.event === 'event' && f.data?.event?.kind === 'user_message') &&
    chiefSse1.frames.filter((f) => f.id !== undefined).length >= 2,
  )

  const clientLastId = Number(clientSse1.frames.at(-1)!.id)
  const chiefLastId = Number(chiefSse1.frames.at(-1)!.id)
  assert.ok(clientLastId >= 1)
  assert.ok(chiefLastId >= 2)

  clientSse1.abort()
  chiefSse1.abort()
  dev1.close()
  await core1.stop()

  // ── Core #2 (restart against same Postgres) ─────────────────────────────────────────────────────
  const db2 = new Db(dbUrl, log)
  const core2 = await bootCore(cfg, log, db2, { tokenizer: false })
  const port2 = (core2.app.server.address() as { port: number }).port
  const base2 = `http://127.0.0.1:${String(port2)}`

  let dev2: TestDevice | undefined
  const openHandles: Array<{ abort(): void }> = []
  try {
    // Emit events while SSE clients are disconnected.
    const fakeEnv2 = { wsUrl: `ws://127.0.0.1:${String(port2)}/api/v1/link` } as any
    dev2 = new TestDevice(fakeEnv2, paired.deviceToken, 'sse-dev')
    await dev2.connect()
    await dev2.append('ses_replay_1', [ev('ses_replay_1', 'notice', 2, { text: 'while-offline' })])
    inboxBus.emit()
    const c3 = core2.chief.events.emit({ kind: 'turn_done', sessionId: 'ses_replay_1', summary: 'chief-after-restart-1' })
    const c4 = core2.chief.events.emit({ kind: 'task_review', sessionId: 'ses_replay_1', taskId: 'tsk_2', summary: 'chief-after-restart-2' })
    assert.ok(c3.id > chiefLastId, `chief id must stay monotonic across restart (${c3.id} > ${chiefLastId})`)
    assert.equal(c4.id, c3.id + 1)

    // Reconnect using Last-Event-ID from Core #1 -> zero missed events!
    const clientSse2 = await openRawSse(`${base2}/api/v1/client/events`, ADMIN, { 'Last-Event-ID': String(clientLastId) })
    const chiefSse2 = await openRawSse(`${base2}/api/v1/chief/events`, ADMIN, { 'Last-Event-ID': String(chiefLastId) })
    openHandles.push(clientSse2, chiefSse2)
    assert.equal(clientSse2.status, 200)
    assert.equal(chiefSse2.status, 200)

    await waitFor(() =>
      clientSse2.frames.some((f) => f.event === 'event' && f.data?.event?.text === 'while-offline') &&
      clientSse2.frames.some((f) => f.event === 'inbox_changed') &&
      chiefSse2.frames.some((f) => f.data?.summary === 'chief-after-restart-2'),
    )

    // Ensure strict monotonic IDs and no duplicates on live handoff
    await dev2.append('ses_replay_1', [ev('ses_replay_1', 'notice', 3, { text: 'live-after-reconnect' })])
    core2.chief.events.emit({ kind: 'task_done', taskId: 'tsk_3', summary: 'chief-live-3' })
    await waitFor(() =>
      clientSse2.frames.some((f) => f.event === 'event' && f.data?.event?.text === 'live-after-reconnect') &&
      chiefSse2.frames.some((f) => f.data?.summary === 'chief-live-3'),
    )

    const cIds = clientSse2.frames.map((f) => Number(f.id))
    assert.ok(cIds.every((id) => Number.isFinite(id) && id > clientLastId))
    assert.equal(new Set(cIds).size, cIds.length, 'no duplicate client replay ids')
    for (let i = 1; i < cIds.length; i++) assert.ok(cIds[i]! > cIds[i - 1]!)

    const kIds = chiefSse2.frames.map((f) => Number(f.id))
    assert.deepEqual(kIds, [c3.id, c4.id, c4.id + 1])

    clientSse2.abort()
    chiefSse2.abort()

    // ── Pruning & explicit reset/gap ───────────────────────────────────────────────────────────────
    await core2.hub.sseReplay!.flush()
    const removed = await pruneSseReplay(core2.db, { maxAgeMs: 86_400_000, maxRowsPerKind: 1 })
    assert.ok(removed >= 2)

    // Stale cursor (1 < pruned_before_id) -> explicit reset / gap
    const clientGap = await openRawSse(`${base2}/api/v1/stream?after=0`, ADMIN)
    const chiefGap = await openRawSse(`${base2}/api/v1/chief/events?after=0`, ADMIN)
    openHandles.push(clientGap, chiefGap)
    await waitFor(() =>
      clientGap.frames.some((f) => f.event === 'reset' && f.data?.reason === 'pruned') &&
      chiefGap.frames.some((f) => f.event === 'gap'),
    )
    clientGap.abort()
    chiefGap.abort()

    // Polling ?wait=false reports gap: true too
    const pollRes = await fetch(`${base2}/api/v1/chief/events?wait=false&after=0`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(pollRes.status, 200)
    const pollJson = (await pollRes.json()) as { gap: boolean; events: unknown[] }
    assert.equal(pollJson.gap, true)

    // CORS preflight for cross-origin mobile/desktop WebViews must allow `last-event-id`
    const preflight = await fetch(`${base2}/api/v1/client/events`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://localhost',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization, last-event-id',
      },
    })
    assert.equal(preflight.status, 204)
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase()
    assert.ok(allowHeaders.includes('last-event-id'), `expected last-event-id in access-control-allow-headers, got: ${allowHeaders}`)

    // Cursor ahead of DB max -> reset with reason=cursor_ahead
    const aheadGap = await openRawSse(`${base2}/api/v1/client/events?after=9999999`, ADMIN)
    openHandles.push(aheadGap)
    await waitFor(() => aheadGap.frames.some((f) => f.event === 'reset' && f.data?.reason === 'cursor_ahead'))
    aheadGap.abort()
  } finally {
    for (const h of openHandles) h.abort()
    dev2?.close()
    await core2.stop()
    if (pgStop) await pgStop()
    await rm(root, { recursive: true, force: true })
  }
})
