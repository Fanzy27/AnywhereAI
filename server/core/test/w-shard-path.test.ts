import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import { commit } from '../src/docs/commit.ts'

let env: Env
let clientToken: string
let deviceToken: string

before(async () => {
  env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '500' })
  clientToken = (await env.pairDevice('shard-cli', 'client', 'write')).token
  deviceToken = (await env.pairDevice('shard-dev', 'device', 'write')).token
})

after(async () => {
  await env.close()
  await stopShared()
})

test('agent write to mis-sharded journal path is still rejected with E_SHARD_PATH', async () => {
  const r = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: {
      session: 'agent:test',
      lang: 'zh',
      writes: [{
        path: 'journal/2026-11-28',
        base_revision: 0,
        body: '---\ntype: daily\ncreated: 2026-11-28\n---\n# 2026-11-28\n\n## 今日重点\n\n## 记录\n',
      }],
    },
  })
  assert.equal(r.status, 422)
  assert.equal(r.body.code, 'E_SHARD_PATH')
})

test('human write to mis-sharded journal/ and calendar/ succeeds HTTP 200 with W_SHARD_PATH warning', async () => {
  const jRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'zh',
      writes: [{
        path: 'journal/2026-11-28',
        base_revision: 0,
        body: '---\ntype: daily\ncreated: 2026-11-28\n---\n# 2026-11-28\n\n## 今日重点\n\n## 记录\n',
      }],
    },
  })
  assert.equal(jRes.status, 200)
  assert.equal(jRes.body.ok, true)
  assert.ok(jRes.body.changeset_id)
  assert.equal(jRes.body.warnings.length, 1)
  assert.equal(jRes.body.warnings[0].path, 'journal/2026-11-28')
  assert.equal(jRes.body.warnings[0].warnings[0].code, 'W_SHARD_PATH')
  assert.equal(jRes.body.warnings[0].warnings[0].params.expected, 'journal/2026/11/2026-11-28')

  const cRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'calendar/november',
        base_revision: 0,
        body: '---\ntype: calendar\ncreated: 2026-11-01\nmonth: 2026-11\n---\n# November\n',
      }],
    },
  })
  assert.equal(cRes.status, 200)
  assert.equal(cRes.body.ok, true)
  assert.equal(cRes.body.warnings[0].warnings[0].code, 'W_SHARD_PATH')
  assert.equal(cRes.body.warnings[0].warnings[0].params.expected, 'calendar/2026-11')
})

test('user _module.md shard: YYYY/MM emits non-blocking W_SHARD_PATH for human and sync writes', async () => {
  const modRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'notes/_module.md',
        base_revision: 0,
        body: '---\ntype: module\ncreated: 2026-11-01\nshard: YYYY/MM\n---\n# Notes Module\n\n## fields\n- topic: string\n',
      }],
    },
  })
  assert.equal(modRes.status, 200)
  assert.equal(modRes.body.ok, true)

  const badDoc = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'notes/2026-11-28-idea',
        base_revision: 0,
        body: '---\ntype: note\ncreated: 2026-11-28\n---\n# Idea\n',
      }],
    },
  })
  assert.equal(badDoc.status, 200)
  assert.equal(badDoc.body.ok, true)
  assert.equal(badDoc.body.warnings[0].warnings[0].code, 'W_SHARD_PATH')
  assert.equal(badDoc.body.warnings[0].warnings[0].params.expected, 'notes/2026/11/2026-11-28-idea')

  const syncBad = await commit({
    session: 'vault-sync',
    lang: 'en',
    source: 'sync',
    description: 'sync test',
    docScope: [],
    writes: [{
      path: 'notes/sync-note',
      base_revision: 0,
      body: '---\ntype: note\ncreated: 2026-11-28\n---\n# Sync Note\n',
    }],
    deletes: [],
  }, { db: env.db, log: env.core.hub.log })
  assert.equal(syncBad.ok, true)
  if (syncBad.ok) {
    assert.equal(syncBad.warnings?.[0]?.warnings[0]?.code, 'W_SHARD_PATH')
  }

  const goodDoc = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'notes/2026/11/2026-11-28-good',
        base_revision: 0,
        body: '---\ntype: note\ncreated: 2026-11-28\n---\n# Good\n',
      }],
    },
  })
  assert.equal(goodDoc.status, 200)
  assert.equal(goodDoc.body.ok, true)
  assert.equal(goodDoc.body.warnings, undefined)
})
