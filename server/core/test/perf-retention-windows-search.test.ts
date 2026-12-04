/**
 * 2026-12-04 perf pass: bounded retention (document_changes bodies, acked wake text, token usage), the buildWindows
 * scan floor, and the Cmd+K session bucket matching digest replies through the `fts` index.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'
import { commit } from '../src/docs/commit.ts'
import { purgeRetention } from '../src/maint/retention.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows } from '../src/extract/windows.ts'

let env: Env
before(async () => { env = await makeEnv() })
after(async () => { await env.close() })

const DAY = 86_400_000
const note = (text: string): string => `---\ntype: note\ncreated: 2026-11-20\n---\n# Retention\n\n${text}\n`

test('retention drops superseded document_changes bodies only; /docs/changes skips them and keeps revisions intact', async () => {
  const write = async (path: string, body: string, base: number): Promise<void> => {
    const r = await commit({ session: 'ui', lang: 'en', source: 'human', description: 't', writes: [{ path, body, base_revision: base }] }, { db: env.db, log: env.core.hub.log })
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  await write('knowledge/ret-a', note('one'), 0)
  await write('knowledge/ret-a', note('two'), 1)
  await write('knowledge/ret-a', note('three'), 2)
  await write('knowledge/ret-b', note('only'), 0)
  const now = Date.now()
  await env.db.query(`UPDATE document_changes SET received_at = $1 WHERE path IN ('knowledge/ret-a','knowledge/ret-b')`, [now - 30 * DAY])

  const removed = await purgeRetention(env.db, now)
  assert.ok(removed >= 2)
  const rows = (await env.db.query<{ path: string; revision: number; body: string | null }>(
    `SELECT path, revision, body FROM document_changes WHERE path IN ('knowledge/ret-a','knowledge/ret-b') ORDER BY path, revision`)).rows
  assert.deepEqual(rows.map((r) => [r.path, r.revision, r.body === null]), [
    ['knowledge/ret-a', 1, true], ['knowledge/ret-a', 2, true], ['knowledge/ret-a', 3, false], ['knowledge/ret-b', 1, false],
  ])
  const revs = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM document_revisions WHERE path = 'knowledge/ret-a' AND body IS NOT NULL`)).rows[0]
  assert.equal(revs?.n, '3', 'document_revisions keep every body')

  const feed = await env.http('GET', '/api/v1/docs/changes', { query: { after: 0, limit: 500 } })
  assert.equal(feed.status, 200)
  const forA = (feed.body.changes as { path: string; revision: number; body: string | null }[]).filter((c) => c.path === 'knowledge/ret-a')
  assert.deepEqual(forA.map((c) => c.revision), [3], 'superseded compacted revisions are skipped, not sent as NULL bodies')
  assert.equal(forA[0]?.body, note('three'))
  assert.equal(await purgeRetention(env.db, now), 0, 'second sweep has nothing left to do')
})

test('retention blanks old acked wake text, keeps failed wakes retryable, deletes old token usage', async () => {
  const now = Date.now()
  const old = now - 40 * DAY
  await env.db.query(
    `INSERT INTO chief_wakes(kind, dedupe_key, text, status, available_at, created_at, acked_at) VALUES
       ('test_ret', 'ret:acked-old', 'old acked prompt', 'acked', $1, $1, $1),
       ('test_ret', 'ret:failed-old', 'old failed prompt', 'failed', $1, $1, NULL),
       ('test_ret', 'ret:acked-new', 'new acked prompt', 'acked', $2, $2, $2)`, [old, now])
  await env.db.query(
    `INSERT INTO system_token_usage(occurred_at, source, tokens_in) VALUES ($1, 'test-old', 1), ($2, 'test-new', 1)`, [now - 401 * DAY, now - DAY])
  await purgeRetention(env.db, now)
  const wakes = Object.fromEntries((await env.db.query<{ dedupe_key: string; text: string }>(
    `SELECT dedupe_key, text FROM chief_wakes WHERE kind = 'test_ret'`)).rows.map((r) => [r.dedupe_key, r.text]))
  assert.deepEqual(wakes, { 'ret:acked-old': '', 'ret:failed-old': 'old failed prompt', 'ret:acked-new': 'new acked prompt' })
  const usage = (await env.db.query<{ source: string }>(`SELECT source FROM system_token_usage WHERE source LIKE 'test-%' ORDER BY source`)).rows
  assert.deepEqual(usage.map((r) => r.source), ['test-new'])
})

test('buildWindows scan floor: later and still-open events are never skipped', async () => {
  const svc = new SourcesService(env.db)
  const created = await svc.create({ kind: 'wechat', name: 'Floor Source', cloudAnalysis: true, monitoring: { mode: 'selected', targets: ['ga', 'gb', 'gc'].map((g) => ({ id: `wechat:group:${g}`, kind: 'group', label: g, enabled: true })) } })
  const id = created.source.id
  const R = Date.now()
  const ev = (externalId: string, subject: string, at: number) => ({
    externalId, occurredAt: new Date(at).toISOString(), kind: 'message', actor: 'a', conversation: subject, text: externalId,
    subject: { id: `wechat:group:${subject}`, kind: 'group', label: subject },
  })
  // Subject A is long idle; subject B's tail is still open at the first build.
  await svc.ingest(id, { events: [ev('a1', 'ga', R - 3 * 3600_000), ev('a2', 'ga', R - 3 * 3600_000 + 1000), ev('b1', 'gb', R + 19 * 60_000)] })
  const t1 = R + 20 * 60_000
  assert.equal((await buildWindows(env.db, { idleMinutes: 10 }, t1)).created, 1)
  await svc.ingest(id, { events: [ev('a3', 'ga', R + 19 * 60_000)] })
  assert.equal((await buildWindows(env.db, { idleMinutes: 10 }, t1)).created, 0, 'a3 and b1 are still open')
  assert.equal((await buildWindows(env.db, { idleMinutes: 10 }, R + 2 * 3600_000)).created, 2)
  // Many settled events with a small scan budget: repeated ticks make progress and cover every event once.
  await svc.ingest(id, { events: Array.from({ length: 25 }, (_, i) => ev(`c${String(i)}`, 'gc', R - 5 * 3600_000 + i * 1000)) })
  for (let i = 0; i < 6; i++) await buildWindows(env.db, { idleMinutes: 10, scanEvents: 10 }, R + 3 * 3600_000)
  const wins = (await env.db.query<{ subject_id: string; event_count: number; from_event_id: string; to_event_id: string }>(
    `SELECT subject_id, event_count, from_event_id::text, to_event_id::text FROM source_windows WHERE source_id = $1 ORDER BY from_event_id`, [id])).rows
  const counts: Record<string, number> = {}
  for (const w of wins) counts[w.subject_id] = (counts[w.subject_id] ?? 0) + w.event_count
  assert.deepEqual(counts, { 'wechat:group:ga': 3, 'wechat:group:gb': 1, 'wechat:group:gc': 25 })
  const total = (await env.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM source_events WHERE source_id = $1`, [id])).rows[0]
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), Number(total?.n))
})

test('global search matches digest replies by word prefix through the fts index', async () => {
  const dev = await env.pairDevice('fts-dev', 'device')
  const reader = await env.pairDevice('fts-reader', 'client', 'read')
  const at = Date.now() - 3600_000
  await env.db.query(
    `INSERT INTO sessions(id, agent_id, device_id, title, cwd, state, started_by, writes, privacy, kind, worker, created_at, last_at)
     VALUES ('ses_fts_norm', 'claude-code', $2, 'Plain title', '/tmp/w', 'idle', 'you', false, 'normal', 'normal', false, $1, $1),
            ('ses_fts_priv', 'claude-code', $2, 'Other title', '/tmp/w', 'idle', 'you', false, 'private', 'normal', false, $1, $1)`, [at, dev.deviceId])
  await env.db.query(
    `INSERT INTO session_digest_entry(session_id, turn, query_summary, reply_summary, reply_text, outcome, started_at, ended_at)
     VALUES ('ses_fts_norm', 1, 'q', 'r', 'We migrated the zebrafinch protocol to version two', 'done', $1, $1),
            ('ses_fts_priv', 1, 'q', 'r', 'zebrafinch private notes', 'done', $1, $1)`, [at])
  for (const q of ['zebrafin', 'protocol zebrafinch']) {
    const r = await env.http('GET', '/api/v1/search/global', { query: { q }, token: reader.token })
    assert.equal(r.status, 200)
    const ids = (r.body.sessions as { id: string }[]).map((s) => s.id)
    assert.ok(ids.includes('ses_fts_norm'), `${q}: ${JSON.stringify(ids)}`)
    assert.equal(ids.includes('ses_fts_priv'), false, 'private digests stay hidden')
  }
})

test('DocEmbedder debounces re-embedding per path and flush() runs pending paths at once', async () => {
  const { DocEmbedder } = await import('../src/docs/embeddings.ts')
  const e = new DocEmbedder({ db: env.db, embedder: { configured: true, model: 'fake', dims: 3, embed: async () => [[0, 0, 0]] } as never, pgvectorEnabled: true, debounceMs: 40 })
  const calls: string[] = []
  e.embedDoc = async (p: string) => { calls.push(p); return true }
  for (let i = 0; i < 5; i++) e.enqueue(['knowledge/typing'])
  e.enqueue(['sealed/x'])
  assert.deepEqual(calls, [])
  await new Promise((r) => setTimeout(r, 120))
  await e.flush()
  assert.deepEqual(calls, ['knowledge/typing'], 'five autosaves inside the quiet period embed once; sealed paths never')
  e.enqueue(['knowledge/typing', 'knowledge/other'])
  await e.flush()
  assert.deepEqual(calls.slice(1).sort(), ['knowledge/other', 'knowledge/typing'])
})
