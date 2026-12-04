/**
 * Deep QA & bug-regression tests for Core Open Ingest API & Sources Service:
 * - POST /api/v1/ingest/push (minimal payload, aliases, Idempotency-Key single+batch+omitted occurredAt, ?dryRun=true, conflicts, limits)
 * - POST /api/v1/ingest/events (strict contract, 409 E_CONFLICT full-batch atomic rollback, filtered last_event_at)
 * - POST /api/v1/ingest/import & POST /api/v1/sources/:id/import (normalized, ChatLab edge cases, malformed inputs)
 * - GET  /api/v1/ingest/config, POST /api/v1/ingest/catalog (2000 limit), POST /api/v1/ingest/heartbeat
 * - Auth & lifecycle: mode="selected" vs mode="all", paused 403, rotated token 401, 2 MB body limit
 *
 * Uses ONLY isolated temp dir under /tmp/aa-qa-sources/bridges and embedded PG via makeEnv().
 */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { makeEnv, stopShared, type Env } from './helpers.ts'

const QA_TMP_ROOT = '/tmp/aa-qa-sources/bridges'
mkdirSync(QA_TMP_ROOT, { recursive: true })

let env: Env
let tempDir: string

before(async () => {
  tempDir = await mkdtemp(join(QA_TMP_ROOT, 'core-ingest-'))
  env = await makeEnv({ AA_DATA_DIR: join(tempDir, 'data') })
})

after(async () => {
  await env?.close()
  await stopShared()
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

async function createBridgeSource(opts: {
  name: string
  kind?: string
  mode?: 'all' | 'selected'
  targets?: Array<{ id: string; kind: string; label: string; enabled: boolean; note: string }>
}) {
  const res = await env.http('POST', '/api/v1/sources', {
    body: {
      kind: opts.kind ?? 'webhook',
      name: opts.name,
      connectionMode: 'bridge',
      placement: 'bridge',
      provider: 'external_bridge',
      monitoring: {
        mode: opts.mode ?? 'all',
        targets: opts.targets ?? [],
      },
    },
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return { id: res.body.source.id as string, token: res.body.token as string }
}

test('ingest/push: minimal payload, all field aliases (content/body/sender/channel/chat/id), and Idempotency-Key works WITHOUT occurredAt for single & batch', async (t) => {
  const src = await createBridgeSource({ name: 'Push Aliases & Idempotency' })
  t.after(() => env.http('DELETE', `/api/v1/sources/${src.id}`))

  // 1) Minimal 1-field payload {"text": "..."}
  const min = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { text: 'Minimal one-field payload' },
  })
  assert.equal(min.status, 200, JSON.stringify(min.body))
  assert.equal(min.body.accepted, 1)

  // 2) All aliases: body + sender + chat + id (NO occurredAt)
  const aliased1 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { body: 'Aliased body text', sender: 'Bob', chat: 'Ops Chat', id: 'alias-ext-1' },
  })
  assert.equal(aliased1.status, 200, JSON.stringify(aliased1.body))
  assert.equal(aliased1.body.accepted, 1)
  assert.equal(aliased1.body.eventIds[0], 'alias-ext-1')

  // Wait > 5ms so Date.now() advances, then replay the EXACT same payload WITHOUT occurredAt -> MUST be duplicate, NOT 409!
  await new Promise((r) => setTimeout(r, 15))
  const aliasedReplay = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { body: 'Aliased body text', sender: 'Bob', chat: 'Ops Chat', id: 'alias-ext-1' },
  })
  assert.equal(aliasedReplay.status, 200, `expected 200 duplicate on omitted-occurredAt replay, got ${aliasedReplay.status}: ${JSON.stringify(aliasedReplay.body)}`)
  assert.equal(aliasedReplay.body.accepted, 0)
  assert.equal(aliasedReplay.body.duplicates, 1)

  // Replay with SAME id but MODIFIED text -> MUST STILL return 409 E_CONFLICT!
  const aliasedConflict = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { body: 'TAMPERED body text', sender: 'Bob', chat: 'Ops Chat', id: 'alias-ext-1' },
  })
  assert.equal(aliasedConflict.status, 409)
  assert.equal(aliasedConflict.body.error.code, 'E_CONFLICT')

  // 3) Single-event Idempotency-Key WITHOUT occurredAt (real-world retry 15ms later)
  const idem1 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    headers: { 'idempotency-key': 'retry-single-001' },
    body: { text: 'Webhook retry test without occurredAt' },
  })
  assert.equal(idem1.status, 200, JSON.stringify(idem1.body))
  assert.equal(idem1.body.accepted, 1)

  await new Promise((r) => setTimeout(r, 15))
  const idem2 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    headers: { 'idempotency-key': 'retry-single-001' },
    body: { text: 'Webhook retry test without occurredAt' },
  })
  assert.equal(idem2.status, 200, `Idempotency-Key retry without occurredAt failed: ${JSON.stringify(idem2.body)}`)
  assert.equal(idem2.body.accepted, 0)
  assert.equal(idem2.body.duplicates, 1)

  // 4) Multi-event batch Idempotency-Key WITHOUT occurredAt -> deduplicates entire batch on retry!
  const batchPayload = {
    events: [
      { content: 'Batch event A', sender: 'Alice', channel: 'Dev' },
      { body: 'Batch event B', sender: 'Carol', chat: 'Dev' },
    ],
  }
  const b1 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    headers: { 'idempotency-key': 'retry-batch-001' },
    body: batchPayload,
  })
  assert.equal(b1.status, 200, JSON.stringify(b1.body))
  assert.equal(b1.body.accepted, 2)

  await new Promise((r) => setTimeout(r, 15))
  const b2 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    headers: { 'idempotency-key': 'retry-batch-001' },
    body: batchPayload,
  })
  assert.equal(b2.status, 200, JSON.stringify(b2.body))
  assert.equal(b2.body.accepted, 0)
  assert.equal(b2.body.duplicates, 2)

  // Same batch Idempotency-Key with modified 2nd item -> 409 E_CONFLICT
  const bConflict = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    headers: { 'idempotency-key': 'retry-batch-001' },
    body: {
      events: [
        { content: 'Batch event A', sender: 'Alice', channel: 'Dev' },
        { body: 'Batch event B MODIFIED', sender: 'Carol', chat: 'Dev' },
      ],
    },
  })
  assert.equal(bConflict.status, 409)
  assert.equal(bConflict.body.error.code, 'E_CONFLICT')
})

test('ingest/push: 409 E_CONFLICT rolls back entire batch AND does NOT pollute catalog; out-of-range ISO occurredAt returns 400 (not 500)', async (t) => {
  const src = await createBridgeSource({ name: 'Push Conflict & Validation' })
  t.after(() => env.http('DELETE', `/api/v1/sources/${src.id}`))

  // Seed one event
  const seed = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { externalId: 'fixed-1', occurredAt: '2026-12-03T10:00:00Z', conversation: 'Room A', text: 'Original' },
  })
  assert.equal(seed.status, 200)

  // Send a batch with a brand-new subject "Phantom Room" + a conflicting modification to fixed-1
  const conflict = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: {
      events: [
        { externalId: 'phantom-new', occurredAt: '2026-12-03T10:01:00Z', conversation: 'Phantom Room', text: 'Must roll back' },
        { externalId: 'fixed-1', occurredAt: '2026-12-03T10:00:00Z', conversation: 'Room A', text: 'Modified -> conflict!' },
      ],
    },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'E_CONFLICT')

  // Verify neither phantom-new event nor Phantom Room catalog entry was persisted!
  const evs = await env.http('GET', `/api/v1/sources/${src.id}/events`)
  assert.equal(evs.body.events.length, 1)
  assert.equal(evs.body.events[0].externalId, 'fixed-1')

  const cat = await env.http('GET', `/api/v1/sources/${src.id}/catalog`)
  assert.equal(
    cat.body.subjects.some((s: { id: string }) => s.id.includes('Phantom Room')),
    false,
    'catalog must NOT be mutated by a rolled-back 409 batch',
  )

  // Intra-batch conflict (two items in the same batch share externalId with different text) -> atomic rollback
  const intraConflict = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: {
      events: [
        { externalId: 'intra-1', occurredAt: '2026-12-03T10:02:00Z', conversation: 'Intra Room', text: 'Version A' },
        { externalId: 'intra-1', occurredAt: '2026-12-03T10:02:00Z', conversation: 'Intra Room', text: 'Version B' },
      ],
    },
  })
  assert.equal(intraConflict.status, 409)
  assert.equal(intraConflict.body.error.code, 'E_CONFLICT')
  assert.equal((await env.http('GET', `/api/v1/sources/${src.id}/events`)).body.events.length, 1)

  // Both ?dryRun=true and body dryRun:true validate with zero DB writes (events or catalog)
  for (const [path, body] of [
    ['/api/v1/ingest/push?dryRun=true', { text: 'Dry query', conversation: 'Dry Query Room' }],
    ['/api/v1/ingest/push', { dryRun: true, text: 'Dry body', conversation: 'Dry Body Room' }],
  ] as const) {
    const dry = await env.http('POST', path, { token: src.token, body })
    assert.equal(dry.status, 200, JSON.stringify(dry.body))
    assert.equal(dry.body.dryRun, true)
    assert.equal(dry.body.wouldAccept, 1)
  }
  assert.equal((await env.http('GET', `/api/v1/sources/${src.id}/events`)).body.events.length, 1)
  const catAfterDry = await env.http('GET', `/api/v1/sources/${src.id}/catalog`)
  assert.equal(catAfterDry.body.subjects.some((s: { id: string }) => s.id.includes('Dry ')), false)

  // Out-of-range ISO date strings must return 400 E_VALIDATION (never 500 E_INTERNAL)
  for (const badTs of ['+100000-01-01T00:00:00Z', '-000001-01-01T00:00:00Z', 'not-a-date']) {
    const r = await env.http('POST', '/api/v1/ingest/push', {
      token: src.token,
      body: { text: 'Bad date test', occurredAt: badTs },
    })
    assert.equal(r.status, 400, `expected 400 for occurredAt=${badTs}, got ${r.status}: ${JSON.stringify(r.body)}`)
    assert.equal(r.body.error.code, 'E_VALIDATION')
  }
})

test('ingest: batch & field limits (500 events, 2 MB body, 2000 catalog subjects, 100k text, 500 title)', async (t) => {
  const src = await createBridgeSource({ name: 'Limits Test' })
  t.after(() => env.http('DELETE', `/api/v1/sources/${src.id}`))

  // 1) Title limit: 500 chars accepted, 501 chars rejected (400)
  const okTitle = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { title: 'T'.repeat(500), text: 'Valid 500-char title' },
  })
  assert.equal(okTitle.status, 200)
  const badTitle = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { title: 'T'.repeat(501), text: 'Too long title' },
  })
  assert.equal(badTitle.status, 400)
  assert.equal(badTitle.body.error.code, 'E_VALIDATION')

  // 2) Text limit: 100,000 chars accepted, 100,001 chars rejected (400)
  const okText = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { text: 'A'.repeat(100_000) },
  })
  assert.equal(okText.status, 200)
  const badText = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { text: 'A'.repeat(100_001) },
  })
  assert.equal(badText.status, 400)
  assert.equal(badText.body.error.code, 'E_VALIDATION')

  // 3) Batch count limit: 500 accepted, 501 rejected (400) on /ingest/push
  const ok500 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { events: Array.from({ length: 500 }, (_, i) => ({ externalId: `b500-${i}`, text: `item ${i}` })) },
  })
  assert.equal(ok500.status, 200)
  assert.equal(ok500.body.accepted, 500)

  const bad501 = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: { events: Array.from({ length: 501 }, (_, i) => ({ externalId: `b501-${i}`, text: `item ${i}` })) },
  })
  assert.equal(bad501.status, 400)

  // 4) 2 MB body limit -> 413 on /ingest/push
  const status413 = await new Promise<number>((resolve, reject) => {
    const req = request(
      env.base + '/api/v1/ingest/push',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + src.token,
          'content-type': 'application/json',
          'content-length': '2097153',
        },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode!)
      },
    )
    req.on('error', reject)
    req.end()
  })
  assert.equal(status413, 413)

  // 5) Catalog limit: 2000 subjects accepted on fresh source, 2001st rejected (400 E_VALIDATION)
  const catSrc = await createBridgeSource({ name: 'Catalog 2000 Limit' })
  t.after(() => env.http('DELETE', `/api/v1/sources/${catSrc.id}`))

  const subjects2000 = Array.from({ length: 2000 }, (_, i) => ({
    id: `feed:s-${i}`,
    kind: 'feed',
    label: `Subject ${i}`,
  }))
  const okCat = await env.http('POST', '/api/v1/ingest/catalog', {
    token: catSrc.token,
    body: { subjects: subjects2000 },
  })
  assert.equal(okCat.status, 200)
  assert.equal(okCat.body.discovered, 2000)

  // Adding 1 more distinct subject exceeds 2000 total -> 400 E_VALIDATION
  const overCat = await env.http('POST', '/api/v1/ingest/catalog', {
    token: catSrc.token,
    body: { subjects: [{ id: 'feed:s-2000', kind: 'feed', label: 'Subject 2000' }] },
  })
  assert.equal(overCat.status, 400)
  assert.equal(overCat.body.error.code, 'E_VALIDATION')
})

test('ingest: all-filtered batch must NOT corrupt lastEventAt to epoch 0; paused 403 & rotated token 401 across all ingest endpoints', async (t) => {
  const src = await createBridgeSource({
    name: 'Filtered Timestamp & Auth Lifecycle',
    mode: 'selected',
    targets: [{ id: 'feed:allowed', kind: 'feed', label: 'Allowed', enabled: true, note: '' }],
  })
  t.after(() => env.http('DELETE', `/api/v1/sources/${src.id}`))

  // Send only an unselected event -> accepted=0, filtered=1
  const filteredRes = await env.http('POST', '/api/v1/ingest/push', {
    token: src.token,
    body: {
      text: 'Not selected',
      subject: { id: 'feed:blocked', kind: 'feed', label: 'Blocked' },
    },
  })
  assert.equal(filteredRes.status, 200)
  assert.equal(filteredRes.body.accepted, 0)
  assert.equal(filteredRes.body.filtered, 1)

  // Source lastEventAt MUST remain null (NOT 0 / 1970-01-01!)
  const list = await env.http('GET', '/api/v1/sources')
  const view = list.body.sources.find((s: { id: string }) => s.id === src.id)
  assert.equal(view.lastEventAt, null, `expected lastEventAt=null after all-filtered batch, got ${view.lastEventAt}`)

  // Pause -> all write ingest endpoints return 403 E_FORBIDDEN; /ingest/config still readable with paused:true
  await env.http('PATCH', `/api/v1/sources/${src.id}`, { body: { paused: true } })
  const pausedCfg = await env.http('GET', '/api/v1/ingest/config', { token: src.token })
  assert.equal(pausedCfg.status, 200)
  assert.equal(pausedCfg.body.paused, true)
  for (const [path, body] of [
    ['/api/v1/ingest/push', { text: 'x' }],
    ['/api/v1/ingest/push?dryRun=true', { text: 'x' }],
    ['/api/v1/ingest/catalog', { subjects: [{ id: 'feed:x', kind: 'feed', label: 'X' }] }],
    ['/api/v1/ingest/heartbeat', { status: 'ok' }],
    ['/api/v1/ingest/events', { events: [{ externalId: 'e1', occurredAt: '2026-12-03T10:00:00Z', kind: 'message', text: 'x', subject: { id: 'feed:allowed', kind: 'feed', label: 'Allowed' } }] }],
  ] as const) {
    const r = await env.http('POST', path, { token: src.token, body })
    assert.equal(r.status, 403, `expected 403 on paused ${path}, got ${r.status}`)
    assert.equal(r.body.error.code, 'E_FORBIDDEN')
  }

  // Rotate token -> old token immediately returns 401 E_UNAUTHENTICATED on every ingest endpoint
  await env.http('PATCH', `/api/v1/sources/${src.id}`, { body: { paused: false } })
  const rot = await env.http('POST', `/api/v1/sources/${src.id}/token`, { body: {} })
  assert.equal(rot.status, 200)
  const newToken = rot.body.token as string
  assert.notEqual(newToken, src.token)

  for (const [method, path, body] of [
    ['GET', '/api/v1/ingest/config', undefined],
    ['POST', '/api/v1/ingest/push', { text: 'old tok' }],
    ['POST', '/api/v1/ingest/heartbeat', { status: 'ok' }],
  ] as const) {
    const r = await env.http(method, path, { token: src.token, ...(body ? { body } : {}) })
    assert.equal(r.status, 401, `old token must get 401 on ${path}`)
    assert.equal(r.body.error.code, 'E_UNAUTHENTICATED')
  }
  assert.equal((await env.http('GET', '/api/v1/ingest/config', { token: newToken })).status, 200)
})

test('ingest/import & sources/:id/import: ChatLab edge cases (empty groupId, long IDs, whitespace name return 400 not 500) and normalized/markdown chunked import', async (t) => {
  const src = await createBridgeSource({ name: 'Import Edge Cases', kind: 'meeting', mode: 'all' })
  t.after(() => env.http('DELETE', `/api/v1/sources/${src.id}`))

  // 1) ChatLab private chat with empty string groupId: "" -> falls back cleanly to meta.name
  const emptyGroupId = await env.http('POST', '/api/v1/ingest/import', {
    token: src.token,
    body: {
      format: 'chatlab',
      data: {
        chatlab: { version: '0.0.2' },
        meta: { platform: 'wechat', type: 'private', name: 'Alice', groupId: '' },
        messages: [
          { sender: 'u1', accountName: 'Alice', timestamp: 1764720000, type: 0, content: 'Hello from empty groupId', platformMessageId: 'msg-1' },
        ],
      },
    },
  })
  assert.equal(emptyGroupId.status, 200, `expected 200 for ChatLab private empty groupId, got ${emptyGroupId.status}: ${JSON.stringify(emptyGroupId.body)}`)
  assert.equal(emptyGroupId.body.accepted, 1)

  // 2) ChatLab with composite subject.id > 300 chars or externalId > 300 chars -> MUST return 400 E_VALIDATION (NEVER 500 E_INTERNAL!)
  const tooLongSubject = await env.http('POST', '/api/v1/ingest/import', {
    token: src.token,
    body: {
      format: 'chatlab',
      data: {
        chatlab: { version: '0.0.2' },
        meta: { platform: 'p'.repeat(100), type: 'private', name: 'A', groupId: 'g'.repeat(200) },
        messages: [
          { sender: 'u1', timestamp: 1764720000, type: 0, content: 'hi', platformMessageId: '1' },
        ],
      },
    },
  })
  assert.equal(tooLongSubject.status, 400, `expected 400 (not 500) for >300 subject.id, got ${tooLongSubject.status}: ${JSON.stringify(tooLongSubject.body)}`)
  assert.equal(tooLongSubject.body.error.code, 'E_VALIDATION')

  const tooLongExtId = await env.http('POST', '/api/v1/ingest/import', {
    token: src.token,
    body: {
      format: 'chatlab',
      data: {
        chatlab: { version: '0.0.2' },
        meta: { platform: 'p'.repeat(80), type: 'group', name: 'G', groupId: 'g'.repeat(150) },
        messages: [
          { sender: 'u1', timestamp: 1764720000, type: 0, content: 'hi', platformMessageId: 'm'.repeat(150) },
        ],
      },
    },
  })
  assert.equal(tooLongExtId.status, 400, `expected 400 (not 500) for >300 externalId, got ${tooLongExtId.status}: ${JSON.stringify(tooLongExtId.body)}`)
  assert.equal(tooLongExtId.body.error.code, 'E_VALIDATION')

  // 3) ChatLab with whitespace-only meta.name -> MUST return 400 E_VALIDATION (NEVER 500!)
  const blankName = await env.http('POST', '/api/v1/sources/preview', {
    body: {
      format: 'chatlab',
      data: {
        chatlab: { version: '0.0.2' },
        meta: { platform: 'wechat', type: 'private', name: '   ' },
      },
    },
  })
  assert.equal(blankName.status, 400, `expected 400 (not 500) for blank meta.name, got ${blankName.status}: ${JSON.stringify(blankName.body)}`)
  assert.equal(blankName.body.error.code, 'E_VALIDATION')

  // 4) Manual client import of chunked normalized meeting notes via POST /api/v1/sources/:id/import
  const chunk1 = '## 议题一\n' + '架构评审细节内容。'.repeat(400)
  const chunk2 = '## 议题二\n' + '排期与风险评审内容。'.repeat(400)
  const manualImport = await env.http('POST', `/api/v1/sources/${src.id}/import`, {
    body: {
      format: 'normalized',
      events: [
        {
          externalId: 'manual:q4-review:p1',
          occurredAt: '2026-12-03T10:00:00Z',
          kind: 'meeting',
          actor: '主持人',
          conversation: 'Q4 架构评审',
          title: 'Q4 架构评审 (1/2)',
          text: chunk1,
          subject: { id: 'meeting:q4-review', kind: 'meeting', label: 'Q4 架构评审' },
        },
        {
          externalId: 'manual:q4-review:p2',
          occurredAt: '2026-12-03T10:00:00Z',
          kind: 'meeting',
          actor: '主持人',
          conversation: 'Q4 架构评审',
          title: 'Q4 架构评审 (2/2)',
          text: chunk2,
          subject: { id: 'meeting:q4-review', kind: 'meeting', label: 'Q4 架构评审' },
        },
      ],
    },
  })
  assert.equal(manualImport.status, 200, JSON.stringify(manualImport.body))
  assert.equal(manualImport.body.accepted, 2)

  // Malformed format rejected with 400
  const badFormat = await env.http('POST', `/api/v1/sources/${src.id}/import`, {
    body: { format: 'unknown_format', data: {} },
  })
  assert.equal(badFormat.status, 400)
  assert.equal(badFormat.body.error.code, 'E_VALIDATION')
})
