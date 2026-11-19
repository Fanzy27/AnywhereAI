/** F2 follow-ups: doc_written on the timeline, token scopes, identical-body skip, _module.md validation, commit rate limit, jieba search. */
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, openSse, ADMIN, type Env } from './helpers.ts'
import { commit, ApprovalStore, getDoc, searchDocs, type DocDeps, type CommitInput, type CommitResult } from '../src/docs/index.ts'
import { parseModule, checkAgainstModule } from '../src/docs/module.ts'
import { joinTokens, loadJiebaTokenizer } from '../src/docs/tokenize.ts'
import { RateLimiter } from '../src/util/ratelimit.ts'
import { loadConfig } from '../src/config.ts'
import { ProtocolError } from '@anywhereai/protocol'

let env: Env
let clock = 1_800_000_000_000
before(async () => { env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '1000' }, { docNow: () => clock }) })
after(async () => { await env.close() })

const approvals = new ApprovalStore()
const deps = (): DocDeps => ({ db: env.db, log: env.core.hub.log, approvals })
const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-11-01\n---\n# ${title}\n${extra}\n`
const human = (over: Partial<CommitInput> & Pick<CommitInput, 'writes'>): CommitInput => ({ session: 'ui', lang: 'en', source: 'human', description: 'f2', ...over })
const must = (r: CommitResult) => { assert.ok(r.ok, JSON.stringify(r)); return r }
const failed = (r: CommitResult) => { assert.equal(r.ok, false, 'expected a failed commit: ' + JSON.stringify(r)); return r as Extract<CommitResult, { ok: false }> }
const issuesOf = (r: Extract<CommitResult, { ok: false }>) => r.issues.flatMap((p) => p.issues)
const csCount = async () => (await env.db.query<{ n: number }>('SELECT count(*)::bigint AS n FROM changesets')).rows[0]!.n
const post = (token: string, body: unknown) => env.http('POST', '/api/v1/docs/commit', { token, body })

// ── 2. doc_written on the session timeline ─────────────────────────────────────────────────────────────────────────
test('doc_written: a commit appends a durable-seq event to the writer session timeline; catch-up after a disconnect delivers it exactly once', async () => {
  const p = await env.pairDevice('tl'); const d = new TestDevice(env, p.token, 'tl'); await d.connect()
  const sid = 'tl-s'
  await d.upsertSession(sid)
  await d.append(sid, [ev(sid, 'notice', 1)])                                           // seq 1 (device event)
  const c1 = await openSse(`${env.base}/api/v1/sessions/${sid}/stream`, ADMIN)
  await waitFor(() => c1.msgs.some((m) => m.type === 'subscribed'))
  const r1 = await post(ADMIN, { session: sid, lang: 'en', writes: [{ path: 'tl/a', body: note('A') }] })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  await waitFor(() => c1.msgs.some((m) => m.type === 'event' && m.event.kind === 'doc_written'))
  const live = c1.msgs.find((m) => m.type === 'event' && m.event.kind === 'doc_written').event
  assert.equal(live.seq, 2); assert.equal(live.path, 'tl/a'); assert.equal(live.revision, 1); assert.equal(live.change, 'create'); assert.equal(live.changesetId, r1.body.changeset_id)
  assert.equal(live.sessionId, sid); assert.deepEqual(live.agentPath, [])
  const seenSeq = live.seq as number
  c1.abort()                                                                              // client disconnects
  // while disconnected: a device event and two more document writes (one a delete, one an update)
  await d.append(sid, [ev(sid, 'notice', 2)])
  assert.equal((await post(ADMIN, { session: sid, lang: 'en', writes: [{ path: 'tl/a', body: note('A2'), base_revision: 1 }] })).status, 200)
  assert.equal((await post(ADMIN, { session: sid, lang: 'en', writes: [], deletes: [{ path: 'tl/a' }] })).status, 200)
  // catch-up through the REST cursor and through an SSE resume
  const after = await env.http('GET', `/api/v1/sessions/${sid}/events?after=seq:${String(seenSeq)}`)
  assert.equal(after.status, 200)
  const evs = after.body.events as { seq: number; kind: string; change?: string; revision?: number }[]
  assert.deepEqual(evs.map((e) => [e.seq, e.kind]), [[3, 'notice'], [4, 'doc_written'], [5, 'doc_written']])
  assert.deepEqual(evs.slice(1).map((e) => [e.change, e.revision]), [['update', 2], ['delete', 3]])
  const c2 = await openSse(`${env.base}/api/v1/sessions/${sid}/stream?after=seq:${String(seenSeq)}`, ADMIN)
  await waitFor(() => c2.msgs.some((m) => m.type === 'subscribed'))
  const got = c2.msgs.filter((m) => m.type === 'event').map((m) => m.event.seq)
  assert.deepEqual(got, [3, 4, 5], 'every missed event once, in order, no duplicate of seq 2')
  // a new write while resumed arrives live exactly once
  assert.equal((await post(ADMIN, { session: sid, lang: 'en', writes: [{ path: 'tl/b', body: note('B') }] })).status, 200)
  await waitFor(() => c2.msgs.some((m) => m.type === 'event' && m.event.seq === 6))
  assert.deepEqual(c2.msgs.filter((m) => m.type === 'event').map((m) => m.event.seq), [3, 4, 5, 6])
  c2.abort()
  assert.equal((await env.store.getMeta(sid))?.lastSeq, 6)
  // revert goes through the same path with change=revert; a label that is not a hub session has no timeline and is skipped without error
  const r = await env.http('POST', '/api/v1/docs/revert/' + String(r1.body.changeset_id), { body: { session: sid } })
  assert.equal(r.status, 409, 'tl/a was edited and deleted after this changeset: revert is blocked (no event)')
  assert.equal((await post(ADMIN, { session: 'ui-no-such-session', lang: 'en', writes: [{ path: 'tl/c', body: note('C') }] })).status, 200)
  assert.equal((await env.store.getMeta('ui-no-such-session')), undefined)
  const b = await env.http('POST', '/api/v1/docs/commit', { body: { session: sid, lang: 'en', writes: [{ path: 'tl/d', body: note('D') }] } })
  const rv = await env.http('POST', '/api/v1/docs/revert/' + String(b.body.changeset_id), { body: { session: sid } })
  assert.equal(rv.status, 200, JSON.stringify(rv.body))
  const last = (await env.http('GET', `/api/v1/sessions/${sid}/events?after=seq:6`)).body.events as { seq: number; kind: string; change: string; path: string }[]
  assert.deepEqual(last.map((e) => [e.seq, e.kind, e.change, e.path]), [[7, 'doc_written', 'create', 'tl/d'], [8, 'doc_written', 'revert', 'tl/d']])
  d.close(); await waitFor(() => !env.hub.isOnline(p.deviceId))
})

test('doc_written sink failure is swallowed: the document is committed anyway', async () => {
  const r = await commit(human({ writes: [{ path: 'tl/sinkfail', body: note('S') }] }), { ...deps(), emit: () => { throw new Error('boom') } })
  assert.ok(r.ok); assert.ok(await getDoc(env.db, 'tl/sinkfail'))
  const r2 = await commit(human({ writes: [{ path: 'tl/sinkfail2', body: note('S') }] }), { ...deps(), emit: async () => { throw new Error('boom async') } })
  assert.ok(r2.ok)
})

// ── 3. token scopes ──────────────────────────────────────────────────────────────────────────────────────────────
test('scopes: read cannot commit / deliver / pair; write can commit (device = agent) and deliver; only full (or admin) may pair; default is write', async () => {
  const body = { session: 'sc-s', lang: 'en', writes: [{ path: 'sc/one', body: note('S') }] }
  const rd = await env.pairDevice('sc-r', 'device', 'read'), wr = await env.pairDevice('sc-w', 'device', 'write'), df = await env.pairDevice('sc-d', 'device')
  const crd = await env.pairDevice('sc-cr', 'client', 'read'), cwr = await env.pairDevice('sc-cw', 'client', 'write'), cfu = await env.pairDevice('sc-cf', 'client', 'full')
  const scopeOf = async (dev: string) => (await env.db.query<{ scope: string }>('SELECT scope FROM device_tokens WHERE device_id=$1', [dev])).rows[0]!.scope
  assert.deepEqual([await scopeOf(rd.deviceId), await scopeOf(wr.deviceId), await scopeOf(df.deviceId), await scopeOf(cfu.deviceId)], ['read', 'write', 'write', 'full'])

  // commit (HTTP)
  const a = await post(rd.token, body); assert.equal(a.status, 403); assert.equal(a.body.error.code, 'E_FORBIDDEN'); assert.equal(a.body.error.details.requiredScope, 'write')
  assert.equal((await post(crd.token, body)).status, 403, 'a read CLIENT token cannot commit either')
  assert.equal(await getDoc(env.db, 'sc/one'), null)
  await env.http('POST', '/api/v1/docs/guides/mark-read', { token: wr.token, body: { sessionId: 'sc-s', session: 'sc-s', guidePath: 'AGENTS.md' } })
  await env.http('POST', '/api/v1/docs/guides/mark-read', { token: df.token, body: { sessionId: 'sc-s', session: 'sc-s', guidePath: 'AGENTS.md' } })
  const w = await post(wr.token, body); assert.equal(w.status, 200, JSON.stringify(w.body)); assert.equal(w.body.ok, true)
  const wAgent = await post(wr.token, { ...body, session: 'system', writes: [{ path: 'sc/two', body: note('S') }] })
  assert.equal(wAgent.status, 403, 'write scope does not grant system-session / system-source rights')
  assert.equal((await post(df.token, { ...body, writes: [{ path: 'sc/three', body: note('S') }] })).status, 200, 'default scope write can commit')
  assert.equal((await post(cwr.token, { ...body, session: 'sc-c', writes: [{ path: 'sc/four', body: note('S') }] })).status, 200)
  assert.equal((await env.http('POST', '/api/v1/docs/revert/cs_x', { token: crd.token, body: {} })).status, 403)
  assert.equal((await env.http('POST', '/api/v1/docs/approvals', { token: crd.token, body: { session: 'x', items: [{ path: 'system/home', body: null }] } })).status, 403)
  // reads stay open for every scope
  for (const t of [rd.token, crd.token]) assert.equal((await env.http('GET', '/api/v1/docs/' + encodeURIComponent('sc/one'), { token: t })).status, 200)

  // deliver (HTTP, client tokens): read refused before anything else, write passes the scope check (then fails on the missing session/device)
  const dev = await env.pairDevice('sc-node'); const node = new TestDevice(env, dev.token, 'sc-node'); await node.connect()
  await node.upsertSession('sc-del')
  node.handlers.set('node.session.send', (p: { sessionId: string; inputId: string }) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
  const dr = await env.http('POST', '/api/v1/sessions/sc-del/messages', { token: crd.token, body: { text: 'hi' } })
  assert.equal(dr.status, 403); assert.equal(dr.body.error.code, 'E_FORBIDDEN')
  assert.equal((await env.http('POST', '/api/v1/sessions/sc-del/messages', { token: cwr.token, body: { text: 'hi' } })).status, 202)
  assert.equal((await env.http('POST', '/api/v1/sessions/sc-del/messages', { token: cfu.token, body: { text: 'hi2' } })).status, 202)
  assert.equal((await env.http('POST', '/api/v1/sessions/sc-del/stop', { token: crd.token, body: {} })).status, 403)
  assert.equal((await env.http('POST', '/api/v1/sessions/sc-del/archive', { token: crd.token, body: {} })).status, 403)
  assert.equal((await env.http('GET', '/api/v1/sessions/sc-del', { token: crd.token })).status, 200, 'read tokens may still look')
  node.close()

  // pairing.create over HTTP
  assert.equal((await env.http('POST', '/api/v1/pairing', { token: crd.token, body: {} })).status, 403)
  const pw = await env.http('POST', '/api/v1/pairing', { token: cwr.token, body: {} })
  assert.equal(pw.status, 403); assert.equal(pw.body.error.code, 'E_FORBIDDEN')
  const pf = await env.http('POST', '/api/v1/pairing', { token: cfu.token, body: { scope: 'read' } })
  assert.equal(pf.status, 200, JSON.stringify(pf.body)); assert.equal(pf.body.scope, 'read')
  const pa = await env.http('POST', '/api/v1/pairing', { body: {} }); assert.equal(pa.status, 200); assert.equal(pa.body.scope, 'write', 'default scope is write')
  assert.equal((await env.http('POST', '/api/v1/pairing', { body: { scope: 'root' } })).status, 400)
  // the code mints a token with exactly that scope
  const paired = await env.http('POST', '/api/v1/pair', { token: null, body: { protocolVersions: ['1.0'], pairingCode: pf.body.pairingCode, device: { id: 'x', name: 'x', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } }, client: { kind: 'node', version: '0' } } })
  assert.equal(paired.status, 200); assert.equal(paired.body.scope, 'read')
  assert.equal((await env.db.query<{ scope: string }>('SELECT scope FROM device_tokens WHERE id=$1', [paired.body.tokenId])).rows[0]!.scope, 'read')
  assert.equal((await post(paired.body.deviceToken, body)).status, 403, 'the new read token cannot commit')
  // revoke needs full
  assert.equal((await env.http('POST', `/api/v1/devices/${wr.deviceId}/revoke`, { token: cwr.token })).status, 403)
  assert.equal((await env.http('POST', `/api/v1/devices/${df.deviceId}/revoke`, { token: cfu.token })).status, 200)
  // service level: a read principal cannot mint codes even when a caller forgets the check
  await assert.rejects(env.auth.createPairingCode({ kind: 'token', role: 'device', deviceId: rd.deviceId, tokenId: 't', scope: 'write' }, {}), (e: ProtocolError) => e.code === 'E_FORBIDDEN')
})

test('scopes over the device WebSocket: core.pairing.create needs full; write/read get E_FORBIDDEN; the pairing code carries the requested scope', async () => {
  const mk = async (name: string, scope: 'read' | 'write' | 'full') => { const p = await env.pairDevice(name, 'device', scope); const d = new TestDevice(env, p.token, name); await d.connect(); return d }
  const [r, w, f] = [await mk('ws-r', 'read'), await mk('ws-w', 'write'), await mk('ws-f', 'full')]
  for (const d of [r, w]) await assert.rejects(d.rpc('core.pairing.create', {}), (e: { code?: string; details?: { requiredScope?: string } }) => e.code === 'E_FORBIDDEN' && e.details?.requiredScope === 'full')
  const code = await f.rpc('core.pairing.create', { label: 'child', scope: 'read' })
  assert.equal(code.scope, 'read'); assert.match(code.pairingCode, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/)
  const dflt = await f.rpc('core.pairing.create', {}); assert.equal(dflt.scope, 'write')
  await assert.rejects(f.rpc('core.pairing.create', { scope: 'god' }), (e: { code?: string }) => e.code === 'E_VALIDATION')
  const via = await env.auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: { id: 'c', name: 'c', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } }, client: { kind: 'node', version: '0' } }, '127.0.0.1')
  assert.equal(via.scope, 'read')
  // a read device can still do its own link job (hello/session reporting); scope gates the doc + deliver + pairing surfaces
  assert.equal((await r.upsertSession('ws-r-s')).session.id, 'ws-r-s')
  for (const d of [r, w, f]) d.close()
})

test('migration 0007: scope columns exist, constrained to read|write|full, default write', async () => {
  const cols = (await env.db.query<{ table_name: string; column_default: string }>(`SELECT table_name, column_default FROM information_schema.columns WHERE column_name='scope' AND table_name IN ('device_tokens','pairing_codes')`)).rows
  assert.equal(cols.length, 2); for (const c of cols) assert.match(c.column_default, /write/)
  await assert.rejects(env.db.query(`UPDATE device_tokens SET scope='root' WHERE false OR id = (SELECT id FROM device_tokens LIMIT 1)`), /scope/)
})

// ── 4. identical body ───────────────────────────────────────────────────────────────────────────────────────────
test('identical body: skipped with {ok:true, unchanged:[paths]}, no revision / changeset / event; mixed batches write only the changed docs', async () => {
  const sid = 'idem-s'
  const p = await env.pairDevice('idem'); const d = new TestDevice(env, p.token, 'idem'); await d.connect(); await d.upsertSession(sid)
  const events: string[] = []
  const dp: DocDeps = { ...deps(), emit: (e) => { events.push(`${e.path}@${String(e.revision)}`) } }
  const body = note('Same', 'x')
  must(await commit(human({ session: sid, writes: [{ path: 'idem/a', body }] }), dp))
  const cs0 = await csCount(); const seq0 = (await env.store.getMeta(sid))?.lastSeq
  events.length = 0
  const r = await commit(human({ session: sid, writes: [{ path: 'idem/a', body }] }), dp)
  assert.deepEqual(r, { ok: true, unchanged: ['idem/a'], revisions: [] })
  assert.equal(await csCount(), cs0); assert.deepEqual(events, []); assert.equal((await getDoc(env.db, 'idem/a'))?.revision, 1)
  assert.equal((await env.db.query('SELECT 1 FROM document_revisions WHERE path=$1', ['idem/a'])).rowCount, 1)
  // base_revision of a skipped write is still checked
  assert.equal(failed(await commit(human({ writes: [{ path: 'idem/a', body, base_revision: 5 }] }), dp)).code, 'E_CONFLICT')
  assert.deepEqual(await commit(human({ writes: [{ path: 'idem/a', body, base_revision: 1 }] }), dp), { ok: true, unchanged: ['idem/a'], revisions: [] })
  // mixed
  const m = must(await commit(human({ session: sid, writes: [{ path: 'idem/a', body }, { path: 'idem/b', body: note('B') }] }), dp))
  assert.deepEqual(m.ok && m.revisions, [{ path: 'idem/b', revision: 1 }]); assert.deepEqual(m.ok && m.unchanged, ['idem/a']); assert.deepEqual(events, ['idem/b@1'])
  // HTTP + timeline: no doc_written for the skipped write
  const h = await env.http('POST', '/api/v1/docs/commit', { body: { session: sid, lang: 'en', writes: [{ path: 'idem/a', body }] } })
  assert.equal(h.status, 200); assert.deepEqual(h.body, { ok: true, unchanged: ['idem/a'], revisions: [] })
  assert.equal((await env.store.getMeta(sid))?.lastSeq, seq0, 'the timeline did not move for the skipped write')
  // only whitespace differences are real changes
  must(await commit(human({ writes: [{ path: 'idem/a', body: body + '\n' }] }), dp))
  assert.equal((await getDoc(env.db, 'idem/a'))?.revision, 2)
  d.close()
})

// ── 5. _module.md ───────────────────────────────────────────────────────────────────────────────────────────────
const MODULE = `---
type: module
created: 2026-11-20
doc_type: book          # default type of this dir
---
# Books

## fields
- author: string {zh: 作者, hint: "only the author, no comma, ok"}
- status: enum ! {values: want|reading|done, default: want}
- rating: number {min: 1, max: 5, int: true}
- isbn: string {unique: true}
- tags: list {of: string}
`
const book = (extra: string, type = 'book') => `---\ntype: ${type}\ncreated: 2026-11-20\n${extra}---\n# Dune\n`
const approvedModule = (path: string, body: string, session = 'ui') => human({ session, writes: [{ path, body }], approvalToken: approvals.mint(session, [{ path, body }]).token })

test('module parser: tier detection, fields, options, structured errors', () => {
  const ok = parseModule('books/_module.md', MODULE)
  assert.deepEqual(ok.errors, []); assert.equal(ok.def?.tier, 'validating'); assert.equal(ok.def?.docType, 'book'); assert.equal(ok.def?.dir, 'books')
  assert.deepEqual(ok.def?.fields.map((f) => [f.key, f.type, f.required, f.unique]), [['author', 'string', false, false], ['status', 'enum', true, false], ['rating', 'number', false, false], ['isbn', 'string', false, true], ['tags', 'list', false, false]])
  assert.deepEqual(ok.def?.fields[1]?.values, ['want', 'reading', 'done']); assert.equal(ok.def?.fields[2]?.min, 1); assert.equal(ok.def?.fields[2]?.int, true)
  const hint = parseModule('x/_module.md', `---\ntype: module\ncreated: 2026-11-20\n---\n# X\n\n## fields\n- author: string {zh: 作者, default: me}\n- status: string {hint: "want|reading|done"}\n`)
  assert.equal(hint.def?.tier, 'hint'); assert.deepEqual(hint.errors, [])
  assert.equal(parseModule('x/_module.md', `---\ntype: module\ncreated: 2026-11-20\n---\n## fields\n- a: string\n\n## rules\n- r1: required-when a when b=c\n`).def?.tier, 'validating', 'a rules section makes it validating')
  const bad = parseModule('x/_module.md', `---\ntype: note\ncreated: 2026-11-20\n---\n## stuff\n## fields\n- Bad Key: string\n- id: string\n- a: wibble\n- a: string\n- a: string\n- e: enum\n- n: number {min: x}\n- z: string {color: red}\n`)
  assert.deepEqual(bad.errors.map((e) => e.code).sort(), ['E_FIELD_DUP', 'E_FIELD_OPT', 'E_FIELD_OPT', 'E_FIELD_OPT', 'E_FIELD_RESERVED', 'E_FIELD_TYPE', 'E_MODULE_FM', 'E_MODULE_LINE_FORMAT', 'E_MODULE_SECTION_UNKNOWN'])
  for (const e of bad.errors) assert.ok(e.expected && e.fix && typeof e.line === 'number')
  assert.equal(parseModule('x/_module.md', 'no frontmatter').errors[0]?.code, 'E_MODULE_FM')
  assert.ok(checkAgainstModule(hint.def!, 'x/doc', 'whatever').length === 0, 'hint tier never rejects')
})

test('X step: validating _module.md enforces required / enum / int+min+max / unique on documents under it; hint tier is informational', async () => {
  // writing a validating module needs approval (spec §8); human with a token passes
  assert.equal(failed(await commit(human({ writes: [{ path: 'books/_module.md', body: MODULE }] }), deps())).code, 'E_APPROVAL_REQUIRED')
  must(await commit(approvedModule('books/_module.md', MODULE), deps()))
  // valid
  must(await commit(human({ writes: [{ path: 'books/dune', body: book('status: reading\nrating: 4\nisbn: 111\nauthor: Herbert\n') }] }), deps()))
  // missing required
  const miss = failed(await commit(human({ writes: [{ path: 'books/m1', body: book('rating: 3\n') }] }), deps()))
  assert.equal(miss.code, 'E_DOC_INVALID'); const mi = issuesOf(miss)[0]!
  assert.equal(mi.code, 'E_FIELD_REQUIRED'); assert.equal(mi.params['field'], 'status'); assert.ok(mi.expected && mi.fix); assert.equal(await getDoc(env.db, 'books/m1'), null)
  // enum / int / min / max
  const cases: [string, string][] = [['status: abandoned\n', 'E_FIELD_VALUE'], ['status: done\nrating: 4.5\n', 'E_FIELD_VALUE'], ['status: done\nrating: 0\n', 'E_FIELD_VALUE'], ['status: done\nrating: 9\n', 'E_FIELD_VALUE'], ['status: done\nrating: lots\n', 'E_FIELD_VALUE']]
  for (const [fm, code] of cases) { const r = failed(await commit(human({ writes: [{ path: 'books/v1', body: book(fm) }] }), deps())); assert.equal(issuesOf(r)[0]!.code, code, fm); assert.ok(issuesOf(r)[0]!.line >= 2) }
  must(await commit(human({ writes: [{ path: 'books/edge', body: book('status: done\nrating: 5\nisbn: 222\n') }] }), deps()))
  // unique: against stored docs, within the batch, and re-saving the same doc is fine
  const dup = failed(await commit(human({ writes: [{ path: 'books/dune2', body: book('status: want\nisbn: 111\n') }] }), deps()))
  assert.equal(issuesOf(dup)[0]!.params['reason'], 'unique'); assert.equal(issuesOf(dup)[0]!.params['other'], 'books/dune')
  const batch = failed(await commit(human({ writes: [{ path: 'books/b1', body: book('status: want\nisbn: 333\n') }, { path: 'books/b2', body: book('status: want\nisbn: 333\n') }] }), deps()))
  assert.equal(batch.issues.length, 2)
  must(await commit(human({ writes: [{ path: 'books/dune', body: book('status: done\nrating: 5\nisbn: 111\n') }] }), deps()))
  // scope: type != doc_type, AGENTS.md and the module itself are exempt; descendants are covered; other dirs are untouched
  must(await commit(human({ writes: [{ path: 'books/loose', body: book('foo: bar\n', 'note') }] }), deps()))
  must(await commit(human({ writes: [{ path: 'books/AGENTS.md', body: `---\ntype: guide\ncreated: 2026-11-20\n---\n# Books guide\n` }] }), deps()))
  failed(await commit(human({ writes: [{ path: 'books/sci/deep', body: book('rating: 2\n') }] }), deps()))
  must(await commit(human({ writes: [{ path: 'movies/x', body: book('rating: 99\n') }] }), deps()))
  // sync writes are not rejected (spec §3.7: warn only)
  must(await commit({ ...human({ writes: [{ path: 'books/synced', body: book('status: wrong\n') }] }), source: 'sync' }, deps()))
  // agent writes are checked too; the nearest module wins
  await env.http('POST', '/api/v1/docs/guides/mark-read', { body: { sessionId: 'mod-ag', session: 'mod-ag', guidePath: 'AGENTS.md' } })
  await env.http('POST', '/api/v1/docs/guides/mark-read', { body: { sessionId: 'mod-ag', session: 'mod-ag', guidePath: 'books/AGENTS.md' } })
  const ag = failed(await commit({ session: 'mod-ag', lang: 'en', source: 'agent', writes: [{ path: 'books/ag1', body: book('status: nope\n') }], description: '' }, deps()))
  assert.equal(issuesOf(ag)[0]!.code, 'E_FIELD_VALUE')
  const nested = `---\ntype: module\ncreated: 2026-11-20\n---\n# Sci\n\n## fields\n- status: string\n`
  must(await commit(human({ writes: [{ path: 'books/sci/_module.md', body: nested }] }), deps()))
  must(await commit(human({ writes: [{ path: 'books/sci/deep', body: book('rating: 2\n') }] }), deps()))    // hint tier module nearer: no enforcement
  // a module written together with its documents applies to them (pending writes are seen)
  const both = failed(await commit(human({ writes: [{ path: 'fresh/_module.md', body: `---\ntype: module\ncreated: 2026-11-20\n---\n# F\n\n## fields\n- k: string !\n` }, { path: 'fresh/d', body: note('no k') }], approvalToken: approvals.mint('ui', [{ path: 'fresh/_module.md', body: `---\ntype: module\ncreated: 2026-11-20\n---\n# F\n\n## fields\n- k: string !\n` }]).token }), deps()))
  assert.equal(issuesOf(both).find((i) => i.params['field'] === 'k')?.code, 'E_FIELD_REQUIRED')
  // a broken _module.md is rejected with structured issues and nothing is written
  const brk = failed(await commit(human({ writes: [{ path: 'broken/_module.md', body: `---\ntype: module\ncreated: 2026-11-20\n---\n## fields\n- Bad: string\n` }] }), deps()))
  assert.equal(brk.code, 'E_DOC_INVALID'); assert.equal(issuesOf(brk)[0]!.code, 'E_MODULE_LINE_FORMAT')
  // core dir: a validating module is refused
  const core = failed(await commit(approvedModule('projects/_module.md', `---\ntype: module\ncreated: 2026-11-20\n---\n# P\n\n## fields\n- stage: enum {values: a|b}\n`), deps()))
  assert.ok(issuesOf(core).some((i) => i.code === 'E_MODULE_CORE_LOCKED'))
  // a hint-tier module in a core dir is fine and needs no approval
  must(await commit(human({ writes: [{ path: 'projects/_module.md', body: `---\ntype: module\ncreated: 2026-11-20\nextends: core\n---\n# P\n\n## fields\n- stage: string {hint: "free text"}\n` }] }), deps()))
  // hint tier does not reject: wrong-looking values are accepted
  must(await commit(human({ writes: [{ path: 'projects/h1', body: note('H', 'stage: whatever') }] }), deps()))
})

// ── 6. commit rate limit ────────────────────────────────────────────────────────────────────────────────────────
test('rate limit: RateLimiter with an injected clock (sliding window, per key, retryAfterMs)', () => {
  let t = 1_000
  const rl = new RateLimiter(3, 60_000, () => t)
  rl.hit('a'); rl.hit('a'); t += 10_000; rl.hit('a')
  assert.throws(() => rl.hit('a'), (e: ProtocolError) => e.code === 'E_RATE_LIMITED' && (e.details as { retryAfterMs: number }).retryAfterMs === 50_000)
  rl.hit('b')                                                                           // other principal unaffected
  t += 50_000; rl.hit('a'); rl.hit('a')                                                 // the first two aged out
  assert.throws(() => rl.hit('a'), /rate limit/)
  t += 60_001; for (let i = 0; i < 3; i++) rl.hit('a')
})

test('rate limit: default is 120 commits/min per principal and is configurable via AA_DOC_WRITES_PER_MIN', async () => {
  assert.equal(loadConfig({ AA_DATA_DIR: '/tmp/aa-x' }).AA_DOC_WRITES_PER_MIN, 120)
  assert.equal(loadConfig({ AA_DATA_DIR: '/tmp/aa-x', AA_DOC_WRITES_PER_MIN: '7' }).AA_DOC_WRITES_PER_MIN, 7)
  assert.throws(() => loadConfig({ AA_DATA_DIR: '/tmp/aa-x', AA_DOC_WRITES_PER_MIN: '0' }), /AA_DOC_WRITES_PER_MIN/)
  let now = 1_900_000_000_000
  const e2 = await makeEnv({ AA_REST_RATE_PER_MIN: '5000' }, { docNow: () => now })           // default 120
  try {
    const a = await e2.pairDevice('rl-a', 'client'), b = await e2.pairDevice('rl-b', 'client')
    const send = (tok: string, i: number) => e2.http('POST', '/api/v1/docs/commit', { token: tok, body: { session: 'rl', lang: 'en', writes: [{ path: 'rl/x', body: `---\ntype: note\ncreated: 2026-11-01\n---\n# same ${i < 0 ? 'n' : ''}\n` }] } })
    for (let i = 0; i < 120; i++) { const r = await send(a.token, i); assert.equal(r.status, 200, `request ${i}: ${JSON.stringify(r.body)}`) }
    const over = await send(a.token, 0)
    assert.equal(over.status, 429); assert.equal(over.body.error.code, 'E_RATE_LIMITED'); assert.ok(over.body.error.details.retryAfterMs > 0)
    assert.equal((await send(b.token, 0)).status, 200, 'limit is per principal')
    assert.equal((await e2.http('POST', '/api/v1/docs/commit', { body: { session: 'rl', lang: 'en', writes: [{ path: 'rl/x', body: '---\ntype: note\ncreated: 2026-11-01\n---\n# same \n' }] } })).status, 200, 'admin has its own bucket')
    now += 30_000; assert.equal((await send(a.token, 0)).status, 429, 'still inside the window')
    now += 30_001; assert.equal((await send(a.token, 0)).status, 200, 'window slid: allowed again')
  } finally { await e2.close() }
})

test('rate limit: a lower configured limit applies to commit, revert, approvals and mark-read of the same principal', async () => {
  let now = 2_000_000_000_000
  const e3 = await makeEnv({ AA_DOC_WRITES_PER_MIN: '4' }, { docNow: () => now })
  try {
    const c = await e3.pairDevice('rl-c', 'client')
    const body = (n: number) => ({ session: 'rl3', lang: 'en', writes: [{ path: 'rl3/x', body: `---\ntype: note\ncreated: 2026-11-01\n---\n# v${n}\n` }] })
    assert.equal((await e3.http('POST', '/api/v1/docs/commit', { token: c.token, body: body(1) })).status, 200)
    assert.equal((await e3.http('POST', '/api/v1/docs/commit', { token: c.token, body: body(2) })).status, 200)
    assert.equal((await e3.http('POST', '/api/v1/docs/approvals', { token: c.token, body: { session: 'rl3', items: [{ path: 'system/home', body: null }] } })).status, 200)
    assert.equal((await e3.http('POST', '/api/v1/docs/guides/mark-read', { token: c.token, body: { sessionId: 's', session: 's', guidePath: 'AGENTS.md' } })).status, 200)
    const r = await e3.http('POST', '/api/v1/docs/revert/cs_none', { token: c.token, body: {} })
    assert.equal(r.status, 429); assert.equal(r.body.error.code, 'E_RATE_LIMITED')
    assert.equal((await e3.http('GET', '/api/v1/docs?limit=1', { token: c.token })).status, 200, 'reads are not subject to the write limiter')
    now += 60_001
    assert.equal((await e3.http('POST', '/api/v1/docs/revert/cs_none', { token: c.token, body: {} })).status, 404)
  } finally { await e3.close() }
})

// ── 7. jieba ────────────────────────────────────────────────────────────────────────────────────────────────────
const jieba = loadJiebaTokenizer()
test('tokenizer: joinTokens is pure (dedupe, drop punctuation, lowercase)', () => {
  assert.equal(joinTokens((s) => s.split(/\s+/).concat(['，', ' ', 'ABC', 'abc', '。', '第3版']), 'x'), 'x abc 第3版')
})

test('nodejieba: a Chinese query matches a Chinese body by word via fts_tokens (FTS mode, not substring fallback)', { skip: jieba === undefined ? 'nodejieba is not available on this machine' : false }, async () => {
  const dp: DocDeps = { ...deps(), tokenize: jieba! }
  must(await commit(human({ writes: [
    { path: 'zh/exp1', body: note('实验计划', '先做小规模交叉实验，确认趋势后再扩大样本。') },
    { path: 'zh/exp2', body: note('验证', '交叉验证的结果见附录。') },
    { path: 'zh/other', body: note('杂记', '今天去公园散步。') }] }), dp))
  assert.match((await env.db.query<{ t: string }>(`SELECT fts_tokens AS t FROM documents WHERE path='zh/exp1'`)).rows[0]!.t, /小规模/)
  const hit = await searchDocs(env.db, '交叉实验', { tokenize: jieba })
  assert.equal(hit.mode, 'fts'); assert.deepEqual(hit.hits.map((h) => h.path), ['zh/exp1'], '"交叉实验" finds the doc containing both words, not the one that only has 交叉')
  assert.deepEqual((await searchDocs(env.db, '小规模', { tokenize: jieba })).hits.map((h) => h.path), ['zh/exp1'])
  assert.equal((await searchDocs(env.db, '小规模交叉实验', { tokenize: jieba })).hits[0]?.path, 'zh/exp1')
  assert.equal((await searchDocs(env.db, '散步', { tokenize: jieba })).mode, 'fts')
  assert.deepEqual((await searchDocs(env.db, '交叉', { tokenize: jieba })).hits.map((h) => h.path).sort(), ['zh/exp1', 'zh/exp2'])
  // without the tokenizer the same query is not a word match: the 'simple' parser keeps the CJK run as one token (substring fallback finds it only by accident of the literal)
  assert.equal((await searchDocs(env.db, '交叉实验')).mode, 'substring')
  // through HTTP: the server wires the tokenizer into commit and search
  const c = await post(ADMIN, { session: 'ui', lang: 'zh', writes: [{ path: 'zh/http', body: note('HTTP', '小规模交叉实验的第二轮。') }] }); assert.equal(c.status, 200)
  const s = await env.http('GET', '/api/v1/search?q=' + encodeURIComponent('交叉实验'))
  assert.equal(s.status, 200); assert.equal(s.body.mode, 'fts'); assert.deepEqual(s.body.hits.map((h: { path: string }) => h.path).sort(), ['zh/exp1', 'zh/http'])
  assert.equal((await env.http('GET', '/api/v1/search?q=' + encodeURIComponent('不存在的词语'))).body.hits.length, 0)
  // tokens follow edits and reverts
  must(await commit(human({ writes: [{ path: 'zh/exp1', body: note('实验计划', '改成了单变量对照。') }] }), dp))
  assert.deepEqual((await searchDocs(env.db, '交叉实验', { tokenize: jieba })).hits.map((h) => h.path), ['zh/http'], 'exp1 no longer matches; the other doc still does')
})
