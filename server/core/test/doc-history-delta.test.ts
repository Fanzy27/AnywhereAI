/**
 * Migration 0073: document history stored as reverse deltas, undo data as revision references (`docs/history.ts`).
 * Checks that every revision reads back byte-identical after packing, that undo works for new rows, packed old rows and
 * after packing, that damaged history is detected instead of returned, and reports the storage saving.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'
import { commit } from '../src/docs/commit.ts'
import { revert } from '../src/docs/revert.ts'
import { getDoc, getRevisions } from '../src/docs/query.ts'
import { purgeRetention } from '../src/maint/retention.ts'
import {
  applyReverseDelta, encodeReverseDelta, packDocumentHistory, readChangesetDocs, readRevisionBody, HistoryCorruptError, MAX_CHAIN,
} from '../src/docs/history.ts'

let env: Env
/** `String.prototype.isWellFormed` is ES2024; the project targets an older lib. */
const isWellFormed = (t: string): boolean => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t)
before(async () => { env = await makeEnv() })
after(async () => { await env.close() })

const deps = (): { db: Env['db']; log: Env['core']['hub']['log'] } => ({ db: env.db, log: env.core.hub.log })
const note = (text: string): string => `---\ntype: note\ncreated: 2026-11-20\n---\n# History\n\n${text}\n`
/** Copied undo text that differs from what the referenced revision holds. */
const LEGACY = note('legacy copied text')

async function write(path: string, body: string, base: number): Promise<string> {
  const r = await commit({ session: 'ui', lang: 'en', source: 'human', description: 't', writes: [{ path, body, base_revision: base }] }, deps())
  assert.equal(r.ok, true, JSON.stringify(r))
  return (r as { changeset_id: string }).changeset_id
}

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}

test('reverse delta round-trips random edits, including surrogate pairs and empty strings', () => {
  const r = rng(7)
  const alphabet = ['a', 'b', ' ', '\n', '中', '文', '😀', '👍🏽', '\r\n', '#']
  // Strings are edited as arrays of whole characters, so every version is well-formed text.
  const rand = (n: number): string[] => Array.from({ length: n }, () => alphabet[Math.floor(r() * alphabet.length)]!)
  for (let i = 0; i < 3_000; i++) {
    const newerChars = rand(Math.floor(r() * 60))
    let olderChars = newerChars
    const edits = 1 + Math.floor(r() * 3)
    for (let k = 0; k < edits; k++) {
      const at = Math.floor(r() * (olderChars.length + 1))
      const del = Math.floor(r() * 4)
      olderChars = [...olderChars.slice(0, at), ...rand(Math.floor(r() * 5)), ...olderChars.slice(at + del)]
    }
    const newer = newerChars.join('')
    const older = olderChars.join('')
    const d = encodeReverseDelta(older, newer)
    assert.equal(applyReverseDelta(newer, d), older, `case ${String(i)}`)
    // The stored middle is always well-formed (no lone surrogates at the cut points).
    const mid = (JSON.parse(d) as [number, number, number, string])[3]
    assert.ok(isWellFormed(mid), `case ${String(i)}: middle splits a surrogate pair`)
  }
  assert.throws(() => applyReverseDelta('abc', JSON.stringify([1, 2, 2, 'x'])), /does not fit/)
  assert.throws(() => applyReverseDelta('abc', '{"v":2}'), /unknown delta format/)
})

test('packing keeps every revision byte-identical, bounds chains and shrinks storage; undo still works', async () => {
  const path = 'notes/history-a'
  const r = rng(11)
  const paragraph = (i: number): string => `Paragraph ${String(i)}: ${'lorem ipsum dolor sit amet 中文内容 '.repeat(4)}\n`
  let text = Array.from({ length: 40 }, (_, i) => paragraph(i)).join('\n')
  const bodies: string[] = []
  const changesets: string[] = []
  for (let rev = 1; rev <= 120; rev++) {
    if (rev > 1) {
      if (rev % 17 === 0) {
        // An edit spread over the whole document (agent rewrite): little to share.
        text = text.split('\n').map((l) => l.replace(/lorem/g, `lorem${String(rev)}`)).join('\n')
      } else {
        // A LiveDoc-style local edit.
        const at = Math.floor(r() * text.length)
        text = text.slice(0, at) + `edit${String(rev)} 😀 ` + text.slice(at)
      }
    }
    const body = note(text)
    changesets.push(await write(path, body, rev - 1))
    bodies.push(body)
  }

  const size = async (): Promise<number> => Number((await env.db.query<{ n: string }>(
    `SELECT (SELECT COALESCE(sum(octet_length(body)), 0) FROM document_revisions WHERE path = $1)
          + (SELECT COALESCE(sum(octet_length(prev_body)) + sum(octet_length(next_body)), 0) FROM changeset_docs WHERE path = $1) AS n`,
    [path])).rows[0]!.n)
  const before = await size()

  // Rows written by commit already reference revisions instead of copying text.
  const copied = (await env.db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM changeset_docs WHERE path = $1 AND (prev_body IS NOT NULL OR next_body IS NOT NULL)`, [path])).rows[0]!.n
  assert.equal(copied, '0')

  const packed = await packDocumentHistory(env.db)
  assert.ok(packed.revisions >= 119, JSON.stringify(packed))
  const after = await size()
  const kinds = Object.fromEntries((await env.db.query<{ k: string; n: number }>(
    `SELECT body_kind AS k, count(*)::int AS n FROM document_revisions WHERE path = $1 GROUP BY body_kind`, [path])).rows.map((x) => [x.k, x.n]))
  // The same history before 0073: every revision in full in document_revisions and document_changes, plus before/after copies in changeset_docs.
  const bytes = (t: string): number => Buffer.byteLength(t, 'utf8')
  const all = bodies.reduce((a, b) => a + bytes(b), 0)
  const legacy = all * 3 + (all - bytes(bodies.at(-1)!))
  // The sync log keeps superseded copies for an hour (retention.ts); measure as the hourly sweep leaves it.
  await purgeRetention(env.db, Date.now() + 2 * 3_600_000)
  const nowAll = after + Number((await env.db.query<{ n: string }>(
    `SELECT COALESCE(sum(octet_length(body)), 0)::text AS n FROM document_changes WHERE path = $1`, [path])).rows[0]!.n)
  console.log(`[doc-history] all four places after the hourly sweep, uncompressed body bytes: before 0073 ${String(legacy)}, now ${String(nowAll)} (${(100 * (1 - nowAll / legacy)).toFixed(1)}% smaller)`)
  console.log(`[doc-history] 120 revisions of a ~${String(Math.round(bodies.at(-1)!.length / 1024))} KB note: stored body bytes ${String(before)} -> ${String(after)} (${(100 * (1 - after / before)).toFixed(1)}% smaller); kinds ${JSON.stringify(kinds)}`)
  assert.equal(kinds['full'], 1, 'only the newest revision stays full')
  assert.ok((kinds['rdelta'] ?? 0) >= 90, JSON.stringify(kinds))
  assert.ok(after < before / 5, `expected at least 5x smaller, got ${String(before)} -> ${String(after)}`)

  // Every revision reads back exactly, through all three readers.
  for (let rev = 1; rev <= 120; rev++) {
    const full = await readRevisionBody(env.db, path, rev)
    assert.equal(full?.body, bodies[rev - 1], `readRevisionBody ${String(rev)}`)
    assert.ok(full!.depth <= MAX_CHAIN, `chain depth ${String(full!.depth)}`)
    assert.equal((await getDoc(env.db, path, { revision: rev }))?.body, bodies[rev - 1], `getDoc ${String(rev)}`)
  }
  let cursor: number | undefined
  const listed = new Map<number, string>()
  for (;;) {
    const page = await getRevisions(env.db, path, { includeBody: true, limit: 37, ...(cursor === undefined ? {} : { before: cursor }) })
    for (const row of page.revisions) {
      listed.set(row.revision, row.body!)
      assert.equal(Object.hasOwn(row, 'body_kind'), false)
    }
    if (page.nextBefore === null) break
    cursor = page.nextBefore
  }
  assert.equal(listed.size, 120)
  for (let rev = 1; rev <= 120; rev++) assert.equal(listed.get(rev), bodies[rev - 1], `getRevisions ${String(rev)}`)

  // Undo data resolves through packed revisions; undoing the newest changeset restores revision 119.
  const cd = (await readChangesetDocs(env.db, changesets[60]!))[0]!
  assert.equal(cd.prev_body, bodies[59]); assert.equal(cd.next_body, bodies[60])
  const rv = await revert(changesets[119]!, 'ui', deps())
  assert.equal(rv.ok, true, JSON.stringify(rv))
  assert.equal((await getDoc(env.db, path))?.body, bodies[118])

  // Running again packs the previous newest revision and nothing else; history is still exact.
  await packDocumentHistory(env.db)
  assert.equal((await readRevisionBody(env.db, path, 120))?.body, bodies[119])
  assert.equal((await readRevisionBody(env.db, path, 121))?.body, bodies[118])
})

test('pre-0073 undo rows (copied text) are converted to references when the hashes match, and undo still works', async () => {
  const path = 'notes/history-b'
  await write(path, note('first version'), 0)
  const cs2 = await write(path, note('second version'), 1)
  // Simulate a row written before 0073: full copies, not yet packed.
  await env.db.query(
    `UPDATE changeset_docs SET prev_body = $3, next_body = $4, prev_rev = NULL, next_rev = NULL, packed = false WHERE changeset_id = $1 AND path = $2`,
    [cs2, path, note('first version'), note('second version')])
  // Another legacy row whose copied text does not match the revision (must be left as text).
  const cs3 = await write(path, note('third version'), 2)
  await env.db.query(
    `UPDATE changeset_docs SET prev_body = $3, next_body = $4, prev_rev = NULL, next_rev = NULL, packed = false WHERE changeset_id = $1 AND path = $2`,
    [cs3, path, LEGACY, note('third version')])

  const r = await packDocumentHistory(env.db)
  assert.ok(r.changesetDocs >= 2)
  const rows = (await env.db.query<{ changeset_id: string; prev_body: string | null; next_body: string | null; prev_rev: string | null; next_rev: string | null; packed: boolean }>(
    `SELECT changeset_id, prev_body, next_body, prev_rev, next_rev, packed FROM changeset_docs WHERE path = $1 AND changeset_id = ANY($2::text[])`, [path, [cs2, cs3]])).rows
  const row2 = rows.find((x) => x.changeset_id === cs2)!
  const row3 = rows.find((x) => x.changeset_id === cs3)!
  assert.deepEqual([row2.prev_body, row2.next_body, Number(row2.prev_rev), Number(row2.next_rev), row2.packed], [null, null, 1, 2, true])
  assert.deepEqual([row3.prev_body, row3.next_body, row3.prev_rev, Number(row3.next_rev), row3.packed], [LEGACY, null, null, 3, true])

  const rv = await revert(cs3, 'ui', deps())
  assert.equal(rv.ok, true, JSON.stringify(rv))
  assert.equal((await getDoc(env.db, path))?.body, LEGACY, 'undo uses the stored text exactly as before 0073')
  const docs = await readChangesetDocs(env.db, cs2)
  assert.deepEqual(docs, [{ path, prev_body: note('first version'), next_body: note('second version'), prev_agent_access: 'open' }])
})

test('damaged history is reported, never returned as text', async () => {
  const path = 'notes/history-c'
  const big = (s: string): string => note(`${s}\n${'filler line with enough text to be packed\n'.repeat(20)}`)
  await write(path, big('v1'), 0)
  await write(path, big('v2'), 1)
  await write(path, big('v3'), 2)
  await packDocumentHistory(env.db)
  const kinds = (await env.db.query<{ revision: number; body_kind: string }>(
    'SELECT revision, body_kind FROM document_revisions WHERE path = $1 ORDER BY revision', [path])).rows.map((x) => x.body_kind)
  assert.deepEqual(kinds, ['rdelta', 'rdelta', 'full'])
  assert.equal((await readRevisionBody(env.db, path, 1))?.body, big('v1'))

  // Tamper with the delta of revision 2: revision 1 (which chains through it) and revision 2 must both fail.
  await env.db.query(`UPDATE document_revisions SET body = $3 WHERE path = $1 AND revision = $2`, [path, 2, JSON.stringify([1, 0, 0, 'garbage'])])
  await assert.rejects(readRevisionBody(env.db, path, 2), HistoryCorruptError)
  await assert.rejects(readRevisionBody(env.db, path, 1), HistoryCorruptError)
  await assert.rejects(getDoc(env.db, path, { revision: 1 }), HistoryCorruptError)
  assert.equal((await readRevisionBody(env.db, path, 3))?.body, big('v3'), 'the newest revision is unaffected')
})

test('a revision whose stored text does not match its hash is left untouched', async () => {
  const path = 'notes/history-d'
  const body = note('x'.repeat(2_000))
  await write(path, body, 0)
  await write(path, note('y'.repeat(2_000)), 1)
  await env.db.query(`UPDATE document_revisions SET body_hash = 'deadbeef' WHERE path = $1 AND revision = 1`, [path])
  await packDocumentHistory(env.db)
  const row = (await env.db.query<{ body_kind: string; body: string }>(
    'SELECT body_kind, body FROM document_revisions WHERE path = $1 AND revision = 1', [path])).rows[0]!
  assert.deepEqual([row.body_kind, row.body], ['base', body])
})
