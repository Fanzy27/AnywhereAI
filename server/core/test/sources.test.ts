/** Own real HTTP + embedded Postgres ingestion/security checks. No external account data. */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import { sourceView, type SourceRow } from '../src/sources/types.ts'
import { purgeExpiredSources } from '../src/sources/service.ts'
let env: Env, id: string, token: string, read: string
let temp: string
const message = {
  externalId: 'm-1',
  occurredAt: '2026-11-20T10:00:00Z',
  kind: 'message',
  actor: 'Test sender',
  conversation: 'Test thread',
  text: 'meeting tomorrow',
  subject: {id:'wechat:private:Test thread',kind:'person',label:'Test thread'},
}
before(async () => {
  temp = await mkdtemp(join(tmpdir(),'aa-sources-test-'))
  env = await makeEnv({AA_DATA_DIR:join(temp,'data')})
  read = (await env.pairDevice('src-read', 'client', 'read')).token
})
after(async () => {
  await env.close()
  await stopShared()
  if(temp)await rm(temp,{recursive:true,force:true})
})

const post = (path: string, body: unknown, tok?: string) =>
  env.http('POST', path, { body, ...(tok ? { token: tok } : {}) })
test('create empty source, token hashed only; import, replay, pagination and scope', async () => {
  const created = await post('/api/v1/sources', {
    kind: 'wechat',
    name: 'Export test',
    connectionMode: 'file',
    monitoring: { mode:'selected',targets:[{id:'wechat:private:Test thread',kind:'person',label:'Test thread',enabled:true,note:''},{id:'wechat:private:Identity test',kind:'person',label:'Identity test',enabled:true,note:''}]},
  })
  assert.equal(created.status, 201)
  id = created.body.source.id
  token = created.body.token
  assert.equal(created.body.source.state, 'inactive')
  const db = (
    await env.db.query<{ token_hash: string }>(
      'SELECT token_hash FROM information_sources WHERE id=$1',
      [id],
    )
  ).rows[0]
  assert.equal(db?.token_hash.length, 64)
  assert.ok(!db?.token_hash.includes(token))
  assert.equal(
    (await post('/api/v1/sources', { kind: 'email', name: 'blocked' }, read))
      .status,
    403,
  )
  assert.equal(
    (await env.http('GET', '/api/v1/sources', { token })).status,
    401,
  )
  const r = await post('/api/v1/ingest/events', { events: [message] }, token)
  assert.equal(r.body.accepted, 1)
  const replay = await post(
    '/api/v1/ingest/events',
    { events: [message] },
    token,
  )
  assert.equal(replay.body.duplicates, 1)
  const list = await env.http('GET', '/api/v1/sources', { token: read })
  assert.equal(list.body.sources[0].eventCount, 1)
  assert.equal(list.body.sources[0].state, 'fresh')
  assert.ok(!JSON.stringify(list.body).includes(token))
  await post(
    '/api/v1/ingest/events',
    { events: [{ ...message, externalId: 'm-2' }] },
    token,
  )
  const page = await env.http('GET', `/api/v1/sources/${id}/events?limit=1`, {
    token: read,
  })
  assert.equal(page.body.events.length, 1)
  assert.ok(page.body.nextCursor)
  const next = await env.http(
    'GET',
    `/api/v1/sources/${id}/events?before=${page.body.nextCursor}&limit=1`,
  )
  assert.equal(next.body.events[0].externalId, 'm-1')
})
test('conflicting same id rolls back entire batch; invalid data has issue shape; read and agent cannot mutate', async () => {
  const conflict = await post(
    '/api/v1/ingest/events',
    {
      events: [
        { ...message, externalId: 'rollback-new' },
        { ...message, text: 'changed' },
      ],
    },
    token,
  )
  assert.equal(conflict.status, 409)
  const all = await env.http('GET', `/api/v1/sources/${id}/events`)
  assert.equal(all.body.events.length, 2)
  const bad = await post(
    '/api/v1/ingest/events',
    { events: [{ ...message, occurredAt: 'garbage' }] },
    token,
  )
  assert.equal(bad.status, 400)
  assert.ok(Array.isArray(bad.body.error.details.issues))
  const pc = await env.auth.createPairingCode(
    { kind: 'admin' },
    { role: 'client', agent: true },
  )
  const p = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: pc.pairingCode,
      device: {
        id: 'source-chief',
        name: 'source-chief',
        platform: 'linux',
        os: { name: 'linux' },
        app: { name: 'test', version: '0' },
      },
      client: { kind: 'mcp', version: '0' },
    },
    '127.0.0.1',
  )
  assert.equal(
    (await env.http('GET', '/api/v1/sources', { token: p.deviceToken })).status,
    403,
  )
  const mcp = await post(
    '/api/v1/mcp',
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'sources_list', arguments: {} },
    },
    p.deviceToken,
  )
  assert.equal(mcp.status, 200)
  const health = mcp.body.result.structuredContent
  assert.equal(health.ok, true)
  assert.ok(health.sources.some((s: { id: string }) => s.id === id))
  const wire = JSON.stringify(health)
  assert.ok(!wire.includes(token))
  assert.ok(!wire.includes(message.text))
  assert.ok(!wire.includes('Export test'))
  assert.equal(
    (
      await post(
        `/api/v1/sources/${id}/import`,
        { format: 'normalized', events: [message] },
        read,
      )
    ).status,
    403,
  )
  assert.equal(
    (await post(`/api/v1/sources/${id}/token`, {}, read)).status,
    403,
  )
})
test('ChatLab actual string ids/seconds, duplicate import; null media rejected atomically', async () => {
  const data = {
    chatlab: { version: '0.0.2', generator: 'WeFlow' },
    meta: { name: 'Test thread', platform: 'wechat', type: 'private' },
    messages: [
      {
        sender: 'sender-test',
        timestamp: 1763632800,
        type: 0,
        content: 'an exported message',
        platformMessageId: '18446744073709551615',
      },
    ],
  }
  const r = await post(`/api/v1/sources/${id}/import`, {
    format: 'chatlab',
    data,
  })
  assert.equal(r.body.accepted, 1)
  assert.equal(
    (await post('/api/v1/ingest/import', { format: 'chatlab', data }, token))
      .body.duplicates,
    1,
  )
  const page = await env.http('GET', `/api/v1/sources/${id}/events`)
  assert.ok(page.body.events[0].externalId.endsWith('18446744073709551615'))
  assert.equal(page.body.events[0].occurredAt, '2025-11-20T10:00:00.000Z')
  const invalid = await post(`/api/v1/sources/${id}/import`, {
    format: 'chatlab',
    data: { ...data, messages: [{ ...data.messages[0], content: null }] },
  })
  assert.equal(invalid.status, 400)
})
test('pause/resume, authenticated heartbeat, error recovery and token rotation invalidate old token', async () => {
  await env.http('PATCH', `/api/v1/sources/${id}`, { body: { paused: true } })
  assert.equal(
    (await post('/api/v1/ingest/events', { events: [message] }, token)).status,
    403,
  )
  assert.equal(
    (await post('/api/v1/ingest/heartbeat', { status: 'ok' }, token)).status,
    403,
  )
  await env.http('PATCH', `/api/v1/sources/${id}`, { body: { paused: false } })
  await post(
    '/api/v1/ingest/heartbeat',
    { status: 'error', errorCode: 'E_EXPORT_JSON' },
    token,
  )
  assert.equal(
    (await env.http('GET', '/api/v1/sources')).body.sources[0].state,
    'error',
  )
  await post('/api/v1/ingest/heartbeat', { status: 'ok' }, token)
  assert.equal(
    (await env.http('GET', '/api/v1/sources')).body.sources[0].state,
    'fresh',
  )
  const rot = await post(`/api/v1/sources/${id}/token`, {})
  assert.notEqual(rot.body.token, token)
  assert.equal(
    (await post('/api/v1/ingest/heartbeat', { status: 'ok' }, token)).status,
    401,
  )
  token = rot.body.token
  assert.equal(
    (await post('/api/v1/ingest/heartbeat', { status: 'ok' }, token)).status,
    200,
  )
})
test('real retention purge uses received time; freshness based on heartbeat and logs contain no token/text', async () => {
  await env.db.query(
    'UPDATE source_events SET received_at=$2 WHERE source_id=$1 AND external_id=$3',
    [id, Date.now() - 31 * 86400000, 'm-1'],
  )
  assert.equal(await purgeExpiredSources(env.db), 1)
  const retainedReplay = await post(
    '/api/v1/ingest/events',
    { events: [message] },
    token,
  )
  assert.equal(retainedReplay.body.accepted, 0)
  assert.equal(retainedReplay.body.duplicates, 1)
  const source = (
    await env.db.query<SourceRow>(
      'SELECT * FROM information_sources WHERE id=$1',
      [id],
    )
  ).rows[0]!
  assert.equal(
    sourceView(
      {
        ...source,
        last_heartbeat_at: 1,
        last_received_at: 1,
        error_code: null,
      },
      Date.now(),
    ).state,
    'stale',
  )
  assert.equal(
    (await env.http('GET', `/api/v1/sources/${id}/events`)).body.events.length,
    2,
  )
  assert.ok(!env.logs.join('').includes(token))
  assert.ok(!env.logs.join('').includes(message.text))
  assert.equal(
    (
      await post(
        '/api/v1/ingest/events',
        { events: Array.from({ length: 501 }, () => message) },
        token,
      )
    ).status,
    400,
  )
  assert.equal(
    (
      await env.http(
        'GET',
        `/api/v1/sources/${id}/events?before=9999999999999999999`,
      )
    ).status,
    400,
  )
  // Real HTTP: advertise an oversized body so Core rejects it before upload, without an undici EPIPE race.
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(
      env.base + '/api/v1/ingest/events',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'content-length': '2100000',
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
  assert.equal(status, 413)
})

test('missing ChatLab identities fail; distinct identities preserve identical same-second messages', async () => {
  const record = {
    sender: 'test',
    timestamp: 1763632800,
    type: 0,
    content: 'identical text',
  }
  const data = {
    chatlab: { version: '0.0.2' },
    meta: { name: 'Identity test', platform: 'wechat', type: 'private' },
    messages: [record, record],
  }
  const bad = await post(`/api/v1/sources/${id}/import`, {
    format: 'chatlab',
    data,
  })
  assert.equal(bad.status, 400)
  assert.ok(
    bad.body.error.details.issues.some((i: { path: string }) =>
      i.path.includes('platformMessageId'),
    ),
  )
  const good = await post(`/api/v1/sources/${id}/import`, {
    format: 'chatlab',
    data: {
      ...data,
      messages: [
        { ...record, platformMessageId: 'same-second-1' },
        { ...record, platformMessageId: 'same-second-2' },
      ],
    },
  })
  assert.equal(good.body.accepted, 2)
})
test('deleting a source erases its raw events and revokes ingest identity, requires write scope', async () => {
  assert.equal(
    (await env.http('DELETE', `/api/v1/sources/${id}`, { token: read })).status,
    403,
  )
  assert.equal((await env.http('DELETE', `/api/v1/sources/${id}`)).status, 200)
  assert.equal(
    (
      await env.db.query('SELECT id FROM source_events WHERE source_id=$1', [
        id,
      ])
    ).rowCount,
    0,
  )
  assert.equal(
    (await post('/api/v1/ingest/heartbeat', { status: 'ok' }, token)).status,
    401,
  )
  assert.equal(
    (await env.http('GET', `/api/v1/sources/${id}/events`)).status,
    404,
  )
})
