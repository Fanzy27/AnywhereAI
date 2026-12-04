import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { defaultNavText, serializeWorkbench, DEFAULT_LAYOUT, guideHash } from '@anywhereai/docs'
import { sha256hex } from '../src/util/ids.ts'
import { makeEnv, type Env } from './helpers.ts'
import { commit, revert, markGuideRead, hasReadGuides, getDoc, listDocs, getRevisions, searchDocs, ApprovalStore, type DocDeps, type DocWrittenEvent, type CommitInput, type CommitResult, type CommitChanged } from '../src/docs/index.ts'
import { readChangesetDocs } from '../src/docs/history.ts'

let env: Env
let events: DocWrittenEvent[] = []
const approvals = new ApprovalStore()
const deps = (): DocDeps => ({ db: env.db, log: env.core.hub.log, emit: (e) => { events.push(e) }, approvals })
before(async () => { env = await makeEnv() })
after(async () => { await env.close() })

const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-11-01\n---\n# ${title}\n${extra}\n`
const human = (over: Partial<CommitInput> & Pick<CommitInput, 'writes'>): CommitInput => ({ session: 'ui', lang: 'en', source: 'human', description: 'test', ...over })
const agent = (session: string, over: Partial<CommitInput> & Pick<CommitInput, 'writes'>): CommitInput => ({ session, lang: 'en', source: 'agent', description: 'agent test', ...over })
const must = (r: CommitResult): CommitChanged => { assert.ok(r.ok, JSON.stringify(r)); assert.ok(r.changeset_id !== undefined, 'expected a commit that wrote something: ' + JSON.stringify(r)); return r as CommitChanged }
const failed = (r: CommitResult) => { assert.equal(r.ok, false, 'expected a failed commit'); return r as Extract<CommitResult, { ok: false }> }
const codes = (r: Extract<CommitResult, { ok: false }>) => r.issues.flatMap((p) => p.issues.map((i) => i.code))
const docCount = async () => (await env.db.query<{ n: number }>('SELECT count(*)::bigint AS n FROM documents')).rows[0]!.n
const csCount = async () => (await env.db.query<{ n: number }>('SELECT count(*)::bigint AS n FROM changesets')).rows[0]!.n

test('migration creates the document tables, indexes and the FTS trigger', async () => {
  const t = (await env.db.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`)).rows.map((r) => r.table_name)
  for (const n of ['documents', 'document_revisions', 'changesets', 'changeset_docs', 'guide_receipts']) assert.ok(t.includes(n), n)
  const idx = (await env.db.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename='documents'`)).rows.map((r) => r.indexdef).join('\n')
  assert.match(idx, /USING gin \(fts\)/)
  assert.match(idx, /text_pattern_ops/)
  assert.equal((await env.db.query(`SELECT 1 FROM pg_trigger WHERE tgname='documents_fts_trg'`)).rowCount, 1)
})

test('commit happy path: revisions increment, rows + changeset written, doc_written emitted, FTS updated', async () => {
  events = []
  const r1 = must(await commit(human({ writes: [{ path: 'notes/alpha', body: note('Alpha', 'zebra crossing') }], description: 'first' }), deps()))
  assert.deepEqual(r1.revisions, [{ path: 'notes/alpha', revision: 1 }])
  const r2 = must(await commit(human({ writes: [{ path: 'notes/alpha', body: note('Alpha', 'giraffe crossing'), base_revision: 1 }] }), deps()))
  assert.deepEqual(r2.revisions, [{ path: 'notes/alpha', revision: 2 }])
  const d = await getDoc(env.db, 'notes/alpha')
  assert.equal(d?.revision, 2); assert.match(d!.body, /giraffe/); assert.equal(d?.session, 'ui'); assert.equal(d?.lang, 'en')
  const revs = await getRevisions(env.db, 'notes/alpha')
  assert.deepEqual(revs.revisions.map((x) => [x.revision, x.change_type, x.prev_revision]), [[2, 'update', 1], [1, 'create', null]])
  assert.equal((await getDoc(env.db, 'notes/alpha', { revision: 1 }))?.body.includes('zebra'), true)
  // Undo data references the revisions instead of copying their text (migration 0073); resolved it is the same text.
  const raw = (await env.db.query('SELECT prev_body, next_body, prev_rev, next_rev FROM changeset_docs WHERE changeset_id=$1', [r2.changeset_id])).rows[0]!
  assert.deepEqual([raw.prev_body, raw.next_body, Number(raw.prev_rev), Number(raw.next_rev)], [null, null, 1, 2])
  const cd = (await readChangesetDocs(env.db, r2.changeset_id))[0]!
  assert.match(cd.prev_body!, /zebra/); assert.match(cd.next_body!, /giraffe/)
  assert.deepEqual(events.map((e) => [e.kind, e.session, e.sessionId, e.path, e.revision, e.change, e.changesetId === r1.changeset_id || e.changesetId === r2.changeset_id]),
    [['doc_written', 'ui', 'ui', 'notes/alpha', 1, 'create', true], ['doc_written', 'ui', 'ui', 'notes/alpha', 2, 'update', true]])
  // FTS reflects the latest body only
  assert.equal((await searchDocs(env.db, 'giraffe')).hits[0]?.path, 'notes/alpha')
  assert.equal((await searchDocs(env.db, 'zebra')).hits.length, 0)
})

test('E_GUIDE_UNREAD: agent write is rejected until the guide chain is read (and again when the guide changes)', async () => {
  const guide = `---\ntype: guide\ncreated: 2026-11-01\n---\n# Rules\nBe nice.\n`
  must(await commit(human({ writes: [{ path: 'AGENTS.md', body: guide }, { path: 'notes/AGENTS.md', body: guide.replace('Be nice', 'Notes rules') }] }), deps()))
  const w = [{ path: 'notes/beta', body: note('Beta') }]
  const r = failed(await commit(agent('ag-1', { writes: w }), deps()))
  assert.equal(r.code, 'E_GUIDE_UNREAD')
  const issue = r.issues[0]!.issues[0]!
  assert.equal(issue.code, 'E_GUIDE_UNREAD'); assert.equal(typeof issue.line, 'number'); assert.ok(issue.params['paths']); assert.ok(issue.expected && issue.fix)
  assert.match(String(issue.params['paths']), /AGENTS\.md, notes\/AGENTS\.md/)
  assert.equal(await getDoc(env.db, 'notes/beta'), null)
  assert.deepEqual((await hasReadGuides('ag-1', ['AGENTS.md', 'notes/AGENTS.md'], env.db)), { read: false, missing: ['AGENTS.md', 'notes/AGENTS.md'] })
  await markGuideRead('ag-1', 'ag-1', 'AGENTS.md', env.db)
  assert.equal(failed(await commit(agent('ag-1', { writes: w }), deps())).code, 'E_GUIDE_UNREAD', 'the nearer guide is still unread')
  await markGuideRead('ag-1', 'ag-1', 'notes/AGENTS.md', env.db)
  assert.deepEqual((await hasReadGuides('ag-1', ['AGENTS.md', 'notes/AGENTS.md'], env.db)), { read: true, missing: [] })
  must(await commit(agent('ag-1', { writes: w }), deps()))
  // the guide changes: the old receipt no longer counts
  const cur = (await getDoc(env.db, 'notes/AGENTS.md'))!
  must(await commit(human({ writes: [{ path: 'notes/AGENTS.md', body: cur.body + 'More.\n', base_revision: cur.revision }] }), deps()))
  assert.equal(failed(await commit(agent('ag-1', { writes: [{ path: 'notes/beta', body: note('Beta 2') }] }), deps())).code, 'E_GUIDE_UNREAD')
  // human writes are not guide-checked; non-guide paths are rejected by markGuideRead
  must(await commit(human({ writes: [{ path: 'notes/gamma', body: note('Gamma') }] }), deps()))
  await assert.rejects(markGuideRead('ag-1', 'ag-1', 'notes/beta', env.db), /AGENTS\.md/)
  assert.equal(guideHash('x').length > 0, true)
})

async function readAll(sid: string) { await markGuideRead(sid, sid, 'AGENTS.md', env.db) }

test('core policy: agents may write CONTENT inside core dirs; structure stays locked (system/, AGENTS.md, type change, delete)', async () => {
  await readAll('ag-2')
  const w = [{ path: 'projects/p1', body: note('P1') }]
  must(await commit(agent('ag-2', { writes: w }), deps()))                                   // content in a core dir: allowed without any doc_scope
  assert.equal((await getDoc(env.db, 'projects/p1'))?.revision, 1)
  must(await commit(agent('ag-2', { writes: [{ path: 'projects/p1', body: note('P1', 'more'), base_revision: 1 }] }), deps()))   // modify
  must(await commit(agent('system', { writes: [{ path: 'projects/p-sys', body: note('S') }] }), deps()))
  // system/** is read-only for agents, whatever they ask for; AGENTS.md of core dirs too
  const sys = failed(await commit(agent('ag-2', { writes: [{ path: 'system/notes', body: note('X') }] }), deps()))
  assert.equal(sys.code, 'E_CORE_LOCKED'); assert.equal(sys.issues[0]!.issues[0]!.params['lock'], 'system')
  assert.equal(await getDoc(env.db, 'system/notes'), null)
  const guide = `---\ntype: guide\ncreated: 2026-11-01\n---\n# G\n`
  for (const path of ['projects/AGENTS.md', 'AGENTS.md', 'journal/AGENTS.md']) {
    const r = failed(await commit(agent('ag-2', { writes: [{ path, body: guide + path }] }), deps())); assert.equal(r.code, 'E_CORE_LOCKED', path)
  }
  // a core document's `type` cannot change; unchanged type is fine
  const t = failed(await commit(agent('ag-2', { writes: [{ path: 'projects/p1', body: '---\ntype: guide\ncreated: 2026-11-01\n---\n# P1\nmore\ntype change\n' }] }), deps()))
  assert.equal(t.code, 'E_CORE_LOCKED'); assert.equal(t.issues[0]!.issues[0]!.params['reason'], 'type_change')
  assert.equal(await fmType('projects/p1'), 'note')
  // human + system session may do all of it
  must(await commit(human({ writes: [{ path: 'projects/AGENTS.md', body: guide }] }), deps()))
  // agents never delete, in core dirs or elsewhere
  await markGuideRead('ag-2', 'ag-2', 'projects/AGENTS.md', env.db)
  const del = failed(await commit(agent('ag-2', { writes: [], deletes: [{ path: 'projects/p1' }] }), deps()))
  assert.deepEqual(codes(del), ['E_AGENT_DELETE']); assert.ok(await getDoc(env.db, 'projects/p1'))
  await markGuideRead('ag-2', 'ag-2', 'notes/AGENTS.md', env.db)
  assert.deepEqual(codes(failed(await commit(agent('ag-2', { writes: [], deletes: [{ path: 'notes/gamma' }] }), deps()))), ['E_AGENT_DELETE'])
  // doc_scope no longer matters (deprecated, ignored)
  must(await commit(agent('ag-2', { writes: [{ path: 'projects/other/p3', body: note('P3') }], docScope: ['projects/mine'] }), deps()))
})
const fmType = async (path: string) => /^type:\s*(.*)$/m.exec((await getDoc(env.db, path))!.body)?.[1]

test('agent can write a journal entry (sharded path); the flat legacy path and wrong shards are E_SHARD_PATH; humans keep the flat path', async () => {
  await readAll('ag-j')
  const daily = (d: string) => `---\ntype: daily\ncreated: ${d}\n---\n# ${d}\n\n## Focus\n\n## Notes\nwrote something\n`
  must(await commit(agent('ag-j', { writes: [{ path: 'journal/2026/11/2026-11-18', body: daily('2026-11-18') }] }), deps()))
  assert.ok(await getDoc(env.db, 'journal/2026/11/2026-11-18'))
  // modify the same entry
  const cur = (await getDoc(env.db, 'journal/2026/11/2026-11-18'))!
  must(await commit(agent('ag-j', { writes: [{ path: 'journal/2026/11/2026-11-18', body: cur.body + 'and more\n', base_revision: cur.revision }] }), deps()))
  // weekly / monthly shards accept spec §6.1 types (`review-week` / `review-month`); genuinely unknown types still get E_FM_TYPE in core dirs
  const rev = (type: string) => `---\ntype: ${type}\ncreated: 2026-11-22\n---\n# review\n`
  must(await commit(agent('ag-j', { writes: [{ path: 'journal/2026/2026-W47', body: rev('review-week') }, { path: 'journal/2026/2026-11', body: rev('review-month') }] }), deps()))
  assert.equal(failed(await commit(agent('ag-j', { writes: [{ path: 'journal/2026/2026-W48', body: rev('unknown-journal-type') }] }), deps())).issues[0]!.issues[0]!.code, 'E_FM_TYPE')
  // wrong: flat legacy, wrong month folder, bad week number, impossible date
  for (const [path, legacy] of [['journal/2026-11-18', 1], ['journal/2026/10/2026-11-18', 0], ['journal/2026/2026-W99', 0], ['journal/2026/02/2026-02-31', 0], ['journal/2026-W47', 1]] as const) {
    const r = failed(await commit(agent('ag-j', { writes: [{ path, body: daily('2026-11-18') }] }), deps()))
    assert.equal(r.code, 'E_SHARD_PATH', path)
    const i = r.issues[0]!.issues[0]!; assert.equal(i.code, 'E_SHARD_PATH'); assert.equal(i.params['legacy'], legacy, path); assert.ok(i.fix.includes('journal/'), path)
    assert.equal(await getDoc(env.db, path), null)
  }
  assert.equal(failed(await commit(agent('ag-j', { writes: [{ path: 'journal/2026/11/2026-11-18', body: daily('2026-11-18'), base_revision: 0 }] }), deps())).code, 'E_CONFLICT', 'existing doc: base check first')
  // non-date files in journal/ are not shard documents
  must(await commit(human({ writes: [{ path: 'journal/AGENTS.md', body: `---\ntype: guide\ncreated: 2026-11-01\n---\n# J\n` }] }), deps()))
  // human / system writes of the legacy flat path are accepted (read/redirect compatibility; spec: humans only warn)
  must(await commit(human({ writes: [{ path: 'journal/2026-11-17', body: daily('2026-11-17') }] }), deps()))
  assert.ok(await getDoc(env.db, 'journal/2026-11-17'))
  must(await commit(agent('system', { writes: [{ path: 'journal/2026/11/2026-11-19', body: daily('2026-11-19') }] }), deps()))
})

test('agent cannot write system/home or system/nav even with an approval token (approval is for human/system writers)', async () => {
  await readAll('ag-h')
  const home = serializeWorkbench(DEFAULT_LAYOUT, undefined, 'en')
  const tok = approvals.mint('ag-h', [{ path: 'system/home', body: home + '\n' }])
  const r = failed(await commit(agent('ag-h', { writes: [{ path: 'system/home', body: home + '\n' }], approvalToken: tok.token }), deps()))
  assert.equal(r.code, 'E_CORE_LOCKED')
  assert.equal((await getDoc(env.db, 'system/home'))?.body === home + '\n', false)
})

test('E_STALE_BASE: base_revision mismatch is rejected (top-level E_CONFLICT) and nothing is written', async () => {
  must(await commit(human({ writes: [{ path: 'notes/s1', body: note('S1') }] }), deps()))
  must(await commit(human({ writes: [{ path: 'notes/s1', body: note('S1b'), base_revision: 1 }] }), deps()))
  const r = failed(await commit(human({ writes: [{ path: 'notes/s1', body: note('S1c'), base_revision: 1 }] }), deps()))
  assert.equal(r.code, 'E_CONFLICT')
  const i = r.issues[0]!.issues[0]!
  assert.equal(i.code, 'E_STALE_BASE'); assert.equal(i.params['current_revision'], 2); assert.ok(i.expected && i.fix)
  assert.match((await getDoc(env.db, 'notes/s1'))!.body, /S1b/)
  assert.equal(failed(await commit(human({ writes: [{ path: 'notes/s1', body: note('x'), base_revision: 0 }] }), deps())).code, 'E_CONFLICT', 'base 0 means must not exist')
  must(await commit(human({ writes: [{ path: 'notes/s2', body: note('S2'), base_revision: 0 }] }), deps()))
})

test('all-or-nothing: one bad document rejects the whole batch with structured issues', async () => {
  const before = { docs: await docCount(), cs: await csCount() }
  const r = failed(await commit(human({ writes: [
    { path: 'notes/ok1', body: note('Fine') },
    { path: 'notes/bad1', body: 'no frontmatter at all\n' },
    { path: 'notes/bad2', body: `---\ntype: note\ncreated: 2026-13-45\n---\ntext @due(2026-99-99)\n` },
  ] }), deps()))
  assert.equal(r.code, 'E_DOC_INVALID')
  assert.equal(await docCount(), before.docs); assert.equal(await csCount(), before.cs)
  assert.equal(await getDoc(env.db, 'notes/ok1'), null)
  assert.deepEqual(r.issues.map((p) => p.path).sort(), ['notes/bad1', 'notes/bad2'])
  for (const p of r.issues) for (const i of p.issues) {
    assert.deepEqual(Object.keys(i).sort(), ['code', 'expected', 'fix', 'line', 'params'])
    assert.equal(typeof i.line, 'number'); assert.ok(i.expected.length > 0 && i.fix.length > 0)
  }
  assert.ok(codes(r).includes('E_FM_MISSING') && codes(r).includes('E_DATE_FORMAT'))
  // unknown type is accepted outside core dirs, refused for agents inside them; raw script HTML is refused everywhere
  must(await commit(human({ writes: [{ path: 'books/b1', body: '---\ntype: book\ncreated: 2026-11-01\n---\nhi\n' }] }), deps()))
  const html = failed(await commit(human({ writes: [{ path: 'notes/h', body: note('H', '<script>alert(1)</script>\n`<script>` in code is fine\n') }] }), deps()))
  assert.deepEqual(codes(html), ['E_HTML_INJECTION']); assert.equal(html.issues[0]!.issues[0]!.line, 6)
  must(await commit(human({ writes: [{ path: 'notes/h2', body: note('H', '```\n<script>x</script>\n```\n<!-- agent: x @1d -->\n') }] }), deps()))
  failed(await commit(human({ writes: [{ path: 'notes/h3', body: note('H', '[x](javascript:alert(1))') }] }), deps()))
})

test('E_APPROVAL_REQUIRED for system/home and system/nav; a bound single-use token lets them through', async () => {
  const home = serializeWorkbench(DEFAULT_LAYOUT, undefined, 'en')
  const nav = defaultNavText('en')
  for (const [path, body] of [['system/home', home], ['system/nav', nav]] as const) {
    const r = failed(await commit(agent('system', { writes: [{ path, body }] }), deps()))
    assert.equal(r.code, 'E_APPROVAL_REQUIRED', path); assert.deepEqual(r.approvalPaths, [path])
    assert.equal(await getDoc(env.db, path), null)
    // token for another body / another session is useless
    const wrong = approvals.mint('system', [{ path, body: body + '\n<!-- other -->' }])
    assert.equal(failed(await commit(agent('system', { writes: [{ path, body }], approvalToken: wrong.token }), deps())).code, 'E_APPROVAL_REQUIRED')
    const otherSession = approvals.mint('someone-else', [{ path, body }])
    assert.equal(failed(await commit(agent('system', { writes: [{ path, body }], approvalToken: otherSession.token }), deps())).code, 'E_APPROVAL_REQUIRED')
    const ok = approvals.mint('system', [{ path, body }])
    must(await commit(agent('system', { writes: [{ path, body }], approvalToken: ok.token }), deps()))
    assert.equal(approvals.take(ok.token, 'system', [{ path, bodyHash: sha256hex(body) }]), false, 'token is single use')
    assert.equal((await getDoc(env.db, path))?.revision, 1)
  }
  // an unchanged body needs no approval; an agent session (not system) still hits the core lock first
  const same = await commit(agent('system', { writes: [{ path: 'system/nav', body: defaultNavText('en') }] }), deps())
  assert.deepEqual(same, { ok: true, unchanged: ['system/nav'], revisions: [] })
  await readAll('ag-3'); await markGuideRead('ag-3', 'ag-3', 'system/AGENTS.md', env.db)
  assert.equal(failed(await commit(agent('ag-3', { writes: [{ path: 'system/home', body: home + '\n' }] }), deps())).code, 'E_CORE_LOCKED')
})

test('revert: restores prev bodies in one transaction, records a revert changeset; E_NOT_FOUND / E_ALREADY_REVERTED / E_CONFLICT', async () => {
  events = []
  const c1 = must(await commit(human({ writes: [{ path: 'notes/r1', body: note('R1', 'one') }, { path: 'notes/r2', body: note('R2', 'one') }] }), deps()))
  const c2 = must(await commit(human({ writes: [{ path: 'notes/r1', body: note('R1', 'two') }, { path: 'notes/r3', body: note('R3', 'new') }] }), deps()))
    events = []
  const rv = await revert(c2.changeset_id, 'ui', deps())
  assert.ok(rv.ok, JSON.stringify(rv))
  assert.match((await getDoc(env.db, 'notes/r1'))!.body, /one/)
  assert.equal(await getDoc(env.db, 'notes/r3'), null, 'a document created by the changeset is removed')
  assert.equal((await getDoc(env.db, 'notes/r1'))?.revision, 3)
  assert.deepEqual((await getRevisions(env.db, 'notes/r3')).revisions.map((x) => [x.revision, x.change_type]), [[2, 'revert'], [1, 'create']])
  assert.deepEqual((await getRevisions(env.db, 'notes/r1')).revisions[0]!.change_type, 'revert')
  assert.equal(events.length, 2)
  const cs = (await env.db.query('SELECT reverts_id, reverted_at FROM changesets WHERE id IN ($1,$2) ORDER BY created_at', [c2.changeset_id, (rv.ok && rv.changeset_id)])).rows
  assert.ok(cs[0]!.reverted_at !== null); assert.equal(cs[1]!.reverts_id, c2.changeset_id)
  const again = await revert(c2.changeset_id, 'ui', deps())
  assert.deepEqual(again.ok ? null : again.code, 'E_ALREADY_REVERTED')
  const nf = await revert('cs_nope', 'ui', deps())
  assert.deepEqual(nf.ok ? null : nf.code, 'E_NOT_FOUND')
  // revert of a revert re-applies
  const rr = await revert((rv.ok ? rv.changeset_id : ''), 'ui', deps())
  assert.ok(rr.ok); assert.match((await getDoc(env.db, 'notes/r1'))!.body, /two/); assert.ok(await getDoc(env.db, 'notes/r3'))
  // a later edit blocks the revert instead of being overwritten
  must(await commit(human({ writes: [{ path: 'notes/r2', body: note('R2', 'later') }] }), deps()))
  const blocked = await revert(c1.changeset_id, 'ui', deps())
  assert.equal(blocked.ok, false); assert.equal(blocked.ok ? '' : blocked.code, 'E_CONFLICT'); assert.deepEqual(blocked.ok ? [] : blocked.paths, ['notes/r1', 'notes/r2'])  // r1 was re-applied by the revert-of-revert, r2 edited later
  assert.match((await getDoc(env.db, 'notes/r2'))!.body, /later/)
})

test('delete + recreate keeps revision numbers monotonic; reverting a delete restores the document', async () => {
  must(await commit(human({ writes: [{ path: 'notes/d1', body: note('D1') }] }), deps()))
  const del = must(await commit(human({ writes: [], deletes: [{ path: 'notes/d1', base_revision: 1 }] }), deps()))
  assert.equal(await getDoc(env.db, 'notes/d1'), null)
  assert.equal(failed(await commit(human({ writes: [], deletes: [{ path: 'notes/d1' }] }), deps())).code, 'E_DOC_NOT_FOUND')
  const rv = await revert(del.changeset_id, 'ui', deps())
  assert.ok(rv.ok); assert.equal((await getDoc(env.db, 'notes/d1'))?.revision, 3)
  must(await commit(human({ writes: [], deletes: [{ path: 'notes/d1' }] }), deps()))
  const re = must(await commit(human({ writes: [{ path: 'notes/d1', body: note('D1 again'), base_revision: 0 }] }), deps()))
  assert.deepEqual(re.revisions, [{ path: 'notes/d1', revision: 5 }])
})

test('FTS round trip: ASCII word search, ranking by path/body, prefix + lang filters, CJK substring fallback, tokenizer hook', async () => {
  must(await commit(human({ writes: [{ path: 'research/quokka', body: note('Quokka facts', 'The marsupial lives on Rottnest') }, { path: 'research/other', body: note('Other', 'nothing here') }] }), deps()))
  const hit = await searchDocs(env.db, 'marsupial')
  assert.equal(hit.mode, 'fts'); assert.deepEqual(hit.hits.map((h) => h.path), ['research/quokka']); assert.match(hit.hits[0]!.snippet, /marsupial/)
  assert.equal((await searchDocs(env.db, 'marsupial', { prefix: 'notes/' })).hits.length, 0)
  assert.equal((await searchDocs(env.db, 'marsupial', { lang: 'zh' })).hits.length, 0)
  must(await commit({ ...human({ writes: [{ path: 'research/zh1', body: note('中文笔记', '今天讨论了深度学习的训练细节') }] }), lang: 'zh' }, deps()))
  const zh = await searchDocs(env.db, '训练细节')
  assert.equal(zh.hits[0]?.path, 'research/zh1')   // fts hit or substring fallback: either way found
  // tokenizer hook fills fts_tokens (jieba later): a token that is NOT in the body becomes searchable
  must(await commit(human({ writes: [{ path: 'research/zh2', body: note('分词', '深度学习') }] }), { ...deps(), tokenize: (t) => t.includes('深度学习') ? '深度 学习 xenotoken' : '' }))
  assert.deepEqual((await searchDocs(env.db, 'xenotoken')).hits.map((h) => h.path), ['research/zh2'])
  assert.equal((await searchDocs(env.db, '100%')).hits.length, 0, 'LIKE wildcards in the query are escaped')
})

test('concurrent commits to the same path: exactly one wins, the others get E_CONFLICT', async () => {
  must(await commit(human({ writes: [{ path: 'notes/race', body: note('Race') }] }), deps()))
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => commit(human({ session: 'u' + String(i), writes: [{ path: 'notes/race', body: note('Race', 'writer ' + String(i)), base_revision: 1 }] }), deps())))
  const wins = rs.filter((r) => r.ok), losses = rs.filter((r) => !r.ok)
  assert.equal(wins.length, 1); assert.equal(losses.length, 5)
  for (const l of losses) assert.equal(failed(l).code, 'E_CONFLICT')
  assert.equal((await getDoc(env.db, 'notes/race'))?.revision, 2)
  assert.equal((await getRevisions(env.db, 'notes/race')).revisions.length, 2)
  // creation race (base 0)
  const cr = await Promise.all(Array.from({ length: 4 }, (_, i) => commit(human({ writes: [{ path: 'notes/race2', body: note('R', String(i)), base_revision: 0 }] }), deps())))
  assert.equal(cr.filter((r) => r.ok).length, 1)
  // overlapping multi-path batches in opposite order do not deadlock
  const ab = await Promise.all([
    commit(human({ writes: [{ path: 'notes/la', body: note('a') }, { path: 'notes/lb', body: note('b') }] }), deps()),
    commit(human({ writes: [{ path: 'notes/lb', body: note('b2') }, { path: 'notes/la', body: note('a2') }] }), deps()),
  ])
  assert.ok(ab.every((r) => r.ok))
})

test('inputs are Zod-validated: traversal paths, duplicate paths, empty commits', async () => {
  for (const bad of ['../etc/passwd', '/abs', 'a//b', 'a/./b', 'a\\b', 'trailing/', '']) await assert.rejects(commit(human({ writes: [{ path: bad, body: note('x') }] }), deps()), (e: { code?: string }) => e.code === 'E_VALIDATION', bad)
  await assert.rejects(commit(human({ writes: [{ path: 'n/a', body: note('x') }, { path: 'n/a', body: note('y') }] }), deps()), (e: { code?: string }) => e.code === 'E_VALIDATION')
  await assert.rejects(commit(human({ writes: [] }), deps()), (e: { code?: string }) => e.code === 'E_VALIDATION')
})

test('listDocs: prefix, lang filter and keyset pagination; getDoc/getRevisions edge cases', async () => {
  for (const n of ['a', 'b', 'c', 'd', 'e']) must(await commit(human({ writes: [{ path: 'lst/' + n, body: note(n) }] }), deps()))
  must(await commit({ ...human({ writes: [{ path: 'lst/z', body: note('z') }] }), lang: 'zh' }, deps()))
  const p1 = await listDocs(env.db, { prefix: 'lst/', limit: 4 })
  assert.deepEqual(p1.docs.map((d) => d.path), ['lst/a', 'lst/b', 'lst/c', 'lst/d']); assert.equal(p1.nextCursor, 'lst/d')
  assert.ok(!('body' in p1.docs[0]!))
  const p2 = await listDocs(env.db, { prefix: 'lst/', limit: 4, after: p1.nextCursor! })
  assert.deepEqual(p2.docs.map((d) => d.path), ['lst/e', 'lst/z']); assert.equal(p2.nextCursor, null)
  assert.deepEqual((await listDocs(env.db, { prefix: 'lst/', lang: 'zh' })).docs.map((d) => d.path), ['lst/z'])
  assert.equal((await listDocs(env.db, { prefix: 'l%' })).docs.length, 0, 'prefix wildcards are escaped')
  assert.equal(await getDoc(env.db, 'lst/nope'), null)
  const rv = await getRevisions(env.db, 'notes/race', { limit: 1 })
  assert.equal(rv.revisions.length, 1); assert.equal(rv.nextBefore, 2)
})

test('HTTP: commit / get (encoded path) / list / revisions / search / mark-read / approvals / revert with the right principals', async () => {
  const dev = await env.pairDevice('docs-dev', 'device')
  const cli = await env.pairDevice('docs-ui', 'client')
  const body = note('Http', 'platypus')
  // client token = human; no guide check
  const c = await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'en', writes: [{ path: 'http/one', body }], description: 'via http' } })
  assert.equal(c.status, 200, JSON.stringify(c.body)); assert.equal(c.body.ok, true); assert.deepEqual(c.body.revisions, [{ path: 'http/one', revision: 1 }])
  // a human cannot smuggle source/docScope: body fields are overridden (here: client commits with source=agent in body still acts as human)
  const c2 = await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'en', source: 'agent', writes: [{ path: 'projects/h1', body: note('H1') }] } })
  assert.equal(c2.status, 200, JSON.stringify(c2.body))
  // device token = agent: guide + core lock; cannot use the system session
  const d1 = await env.http('POST', '/api/v1/docs/commit', { token: dev.token, body: { session: 'dev-s', lang: 'en', writes: [{ path: 'http/two', body }] } })
  assert.equal(d1.status, 428, JSON.stringify(d1.body)); assert.equal(d1.body.code, 'E_GUIDE_UNREAD'); assert.equal(d1.body.ok, false)
  const mr = await env.http('POST', '/api/v1/docs/guides/mark-read', { token: dev.token, body: { sessionId: 'dev-s', session: 'dev-s', guidePath: 'AGENTS.md' } })
  assert.equal(mr.status, 200); assert.equal(mr.body.hash, guideHash((await getDoc(env.db, 'AGENTS.md'))!.body))
  const d2 = await env.http('POST', '/api/v1/docs/commit', { token: dev.token, body: { session: 'dev-s', lang: 'en', writes: [{ path: 'http/two', body }] } })
  assert.equal(d2.status, 200, JSON.stringify(d2.body))
  const d3 = await env.http('POST', '/api/v1/docs/commit', { token: dev.token, body: { session: 'system', lang: 'en', writes: [{ path: 'http/three', body }] } })
  assert.equal(d3.status, 403)
  const d4 = await env.http('POST', '/api/v1/docs/commit', { token: dev.token, body: { session: 'dev-s', lang: 'en', writes: [{ path: 'system/h2', body: note('H2') }] } })
  assert.equal(d4.status, 403); assert.equal(d4.body.code, 'E_CORE_LOCKED', 'a device token (agent) cannot write system/')
  for (const g of ['projects/AGENTS.md', 'journal/AGENTS.md']) await env.http('POST', '/api/v1/docs/guides/mark-read', { token: dev.token, body: { sessionId: 'dev-s', session: 'dev-s', guidePath: g } })
  const d5 = await env.http('POST', '/api/v1/docs/commit', { token: dev.token, body: { session: 'dev-s', lang: 'en', writes: [{ path: 'projects/h3', body: note('H3') }] } })
  assert.equal(d5.status, 200, JSON.stringify(d5.body)); assert.equal(d5.body.ok, true)
  const d6 = await env.http('POST', '/api/v1/docs/commit', { token: dev.token, body: { session: 'dev-s', lang: 'en', writes: [{ path: 'journal/2026-11-18', body: '---\ntype: daily\ncreated: 2026-11-18\n---\n# x\n\n## Focus\n\n## Notes\n' }] } })
  assert.equal(d6.status, 422); assert.equal(d6.body.code, 'E_SHARD_PATH')
  assert.equal((await env.http('POST', '/api/v1/docs/commit', { token: null, body: {} })).status, 401)
  assert.equal((await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'en', writes: [{ path: '../x', body }] } })).status, 400)
  const bad = await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'en', writes: [{ path: 'http/bad', body: 'x' }] } })
  assert.equal(bad.status, 422); assert.equal(bad.body.code, 'E_DOC_INVALID')
  const stale = await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'en', writes: [{ path: 'http/one', body, base_revision: 7 }] } })
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'E_CONFLICT')
  // reads (any principal), slash path encoded in one segment
  const g = await env.http('GET', '/api/v1/docs/' + encodeURIComponent('http/one'), { token: dev.token })
  assert.equal(g.status, 200); assert.equal(g.body.doc.path, 'http/one'); assert.equal(g.body.doc.revision, 1)
  assert.equal((await env.http('GET', '/api/v1/docs/' + encodeURIComponent('http/zzz'))).status, 404)
  assert.equal((await env.http('GET', '/api/v1/docs/' + encodeURIComponent('../x'))).status, 400)
  const l = await env.http('GET', '/api/v1/docs?prefix=http/&limit=1')
  assert.equal(l.status, 200); assert.equal(l.body.docs.length, 1); assert.equal(l.body.nextCursor, 'http/one')
  const h = await env.http('GET', '/api/v1/docs/' + encodeURIComponent('http/one') + '/revisions')
  assert.equal(h.status, 200); assert.equal(h.body.revisions[0].revision, 1)
  const s = await env.http('GET', '/api/v1/search?q=platypus')
  assert.equal(s.status, 200); assert.deepEqual(s.body.hits.map((x: { path: string }) => x.path).sort(), ['http/one', 'http/two'])
  assert.equal((await env.http('GET', '/api/v1/docs-search?q=platypus')).status, 200)
  assert.equal((await env.http('GET', '/api/v1/search')).status, 400)
  // approvals + revert are human-only
  const item = { path: 'system/home', body: serializeWorkbench(DEFAULT_LAYOUT, undefined, 'zh') }
  assert.equal((await env.http('POST', '/api/v1/docs/approvals', { token: dev.token, body: { session: 'system', items: [item] } })).status, 403)
  assert.equal((await env.http('POST', '/api/v1/docs/revert/' + String(c.body.changeset_id), { token: dev.token, body: {} })).status, 403)
  // human home write: needs approval, then passes with a minted token (home already exists from the approvals test: rewrite as zh)
  const need = await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'zh', writes: [item] } })
  assert.equal(need.status, 428); assert.equal(need.body.code, 'E_APPROVAL_REQUIRED')
  const tok = await env.http('POST', '/api/v1/docs/approvals', { token: cli.token, body: { session: 'ui', items: [item] } })
  assert.equal(tok.status, 200); assert.match(tok.body.token, /^apv_/)
  const okc = await env.http('POST', '/api/v1/docs/commit', { token: cli.token, body: { session: 'ui', lang: 'zh', approvalToken: tok.body.token, writes: [item] } })
  assert.equal(okc.status, 200, JSON.stringify(okc.body))
  // revert over HTTP
  const rv = await env.http('POST', '/api/v1/docs/revert/' + String(c.body.changeset_id), { token: cli.token, body: { session: 'ui' } })
  assert.equal(rv.status, 200, JSON.stringify(rv.body)); assert.equal(await getDoc(env.db, 'http/one'), null)
  assert.equal((await env.http('POST', '/api/v1/docs/revert/' + String(c.body.changeset_id), { token: cli.token, body: {} })).status, 409)
  assert.equal((await env.http('POST', '/api/v1/docs/revert/cs_missing', { token: cli.token, body: {} })).status, 404)
})
