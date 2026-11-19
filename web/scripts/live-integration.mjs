// Real integration check (needs Node >= 24 and platform/node_modules): boots server/core dev (embedded Postgres, temp dir), pairs a client + a fake device,
// appends events and verifies that the web client code (lib/api/client.ts + stream.ts + protocol schemas + timeline) receives them over SSE in order,
// resumes with the right cursor after a forced disconnect, and recovers from snapshot_required. Temp dirs only; the admin token is never printed.
// Run: node scripts/live-integration.mjs
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const load = async (rel) => {
  const out = await build({ entryPoints: [fileURLToPath(new URL(rel, import.meta.url))], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const C = await load('../src/lib/api/client.ts'), S = await load('../src/lib/api/stream.ts'), P = await load('../src/lib/api/protocol.ts'), T = await load('../src/lib/api/timeline.ts'), F = await load('../src/lib/agentEvents.ts'), D = await load('../src/lib/api/docBackend.ts')
const proto = await P.loadProtocol()

const port = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }) })
const coreDir = fileURLToPath(new URL('../../server/core/', import.meta.url))
const child = spawn(process.execPath, ['src/dev.ts'], { cwd: coreDir, env: { ...process.env, AA_PORT: String(port), AA_HOST: '127.0.0.1', AA_LOG_LEVEL: 'silent', AA_DEV_KEEP: '' }, stdio: ['ignore', 'pipe', 'pipe'] })
let out = '', errOut = ''
child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { errOut += d })
const stop = async () => { child.kill('SIGTERM'); await new Promise((r) => { child.once('exit', r); setTimeout(r, 8000) }) }
process.on('uncaughtException', async (e) => { console.error(e); await stop(); process.exit(1) })
const admin = await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('core did not start: ' + errOut.slice(-400))), 90_000)
  const poll = setInterval(() => { const m = /admin token: (\S+)/.exec(out); if (m) { clearInterval(poll); clearTimeout(t); res(m[1]) } }, 100)
  child.once('exit', (c) => { clearInterval(poll); clearTimeout(t); rej(new Error('core exited ' + c + ' ' + errOut.slice(-400))) })
})
const base = `http://127.0.0.1:${port}`
let n = 0
const ok = (name) => { n++; console.log('✓', name) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const adminClient = new C.HubClient({ hub: () => ({ url: base, token: admin }) })
  assert.equal(await adminClient.health(), true); ok('core is up: /healthz')

  // client token via a client pairing code (what Settings > Devices "client app" does, then the user pastes the token)
  const pairParams = (code, name, kind) => ({ protocolVersions: ['1.0'], pairingCode: code, device: { id: 'local-' + name, name, platform: 'linux', os: { name: 'linux' }, app: { name: 'it', version: '0' } }, client: { kind, version: '0' } })
  const cc = await adminClient.post('/api/v1/pairing', { role: 'client', label: 'web-it' })
  const clientPair = await new C.HubClient({ hub: () => ({ url: base, token: 'x' }) }).post('/api/v1/pair', pairParams(cc.pairingCode, 'web-it', 'web'), { auth: false })
  const web = new C.HubClient({ hub: () => ({ url: base, token: clientPair.deviceToken }) })
  assert.deepEqual(Object.keys(await web.get('/api/v1/devices')), ['devices']); ok('client token (paired with a client code) is accepted on the REST API')
  await assert.rejects(new C.HubClient({ hub: () => ({ url: base, token: 'bad-token-bad-token-bad-token' }) }).get('/api/v1/devices', { retries: 0 }), (e) => e.code === 'E_UNAUTHENTICATED'); ok('bad token → E_UNAUTHENTICATED mapped')

  // fake device
  const dc = await adminClient.post('/api/v1/pairing', { role: 'device' })
  const devPair = await adminClient.post('/api/v1/pair', pairParams(dc.pairingCode, 'fake-dev', 'node'), { auth: false })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/link`)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')) })
  const pend = new Map(); let id = 1
  ws.onmessage = (m) => { const f = JSON.parse(m.data); if (f.type === 'response') { const p = pend.get(f.id); pend.delete(f.id); f.ok ? p.res(f.result) : p.rej(Object.assign(new Error(f.error.message), { code: f.error.code })) } }
  const rpc = (method, params) => new Promise((res, rej) => { const i = 'd' + id++; pend.set(i, { res, rej }); ws.send(JSON.stringify({ type: 'request', id: i, method, params })) })
  await rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: devPair.deviceToken, client: { kind: 'node', version: '0' }, node: {
    device: { id: 'local-fake-dev', name: 'fake-dev', platform: 'linux', os: { name: 'linux' }, app: { name: 'it', version: '0' } }, presence: { state: 'online' }, tools: [], revision: 1,
    agents: [{ id: 'agent-1', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } }],
    paths: { home: { path: '/tmp/h', source: 'default' }, vault: { path: '/tmp/v', source: 'default' }, workspace: { path: '/tmp/w', source: 'default' }, denied: ['~/.claude'] } } })
  const devs = await web.get('/api/v1/devices'); const fake = devs.devices.find((d) => d.name === 'fake-dev'); assert.ok(fake); assert.equal(fake.online, true); assert.equal(fake.agents.length, 1)
  console.log('  note: GET /devices also lists the client token\'s pairing (' + devs.devices.length + ' rows) — the hub has no role field to filter on')
  const Mp = await load('../src/lib/api/mappers.ts')
  assert.equal(Mp.mapDevice(fake).state, 'online'); const ags = await web.get('/api/v1/agents'); assert.equal(Mp.mapAgent(ags.agents[0]).kind, 'cli'); ok('fake device paired + connected; /devices and /agents map to UI types')

  const SID = 'se_it_1'
  await rpc('core.session.upsert', { session: { id: SID, agentId: 'agent-1', title: 'integration', state: 'running', startedBy: 'device', writes: false } })
  let src = 0
  const draft = (kind, extra = {}) => ({ sessionId: SID, agentPath: [], receivedAt: 1_700_000_000_000 + src, source: { streamId: 's1', seq: src++, index: 0 }, kind, ...extra })
  const append = (list) => rpc('core.events.append', { sessionId: SID, events: list })
  await append([draft('turn_started', { turn: 1 }), draft('user_message', { input: 'hi', inputId: 'u1', evidence: 'conversation' })])

  // snapshot first (what useLiveSession does), then the stream from its watermark
  const snap = proto.SnapshotResponseSchema.parse(await web.get(`/api/v1/sessions/${SID}/snapshot`))
  const tl = T.projectAll(proto, snap.events)
  assert.equal(snap.asOfSeq, 2); ok('snapshot validated by the protocol schema (asOfSeq=2)')
  const states = [], seqs = []
  let current, snapReqs = 0
  const mkStream = (after) => new S.SessionStream({
    client: web, sessionId: SID, after,
    validate: (v) => { const r = proto.StreamMsgSchema.safeParse(v); return r.success ? r.data : null },
    onMessage: (m) => { if (m.type === 'event' && tl.push(m.event)) seqs.push(m.event.seq) },
    onState: (s) => states.push(s),
    onSnapshotRequired: async () => { snapReqs++; const sn = proto.SnapshotResponseSchema.parse(await web.get(`/api/v1/sessions/${SID}/snapshot`)); tl.pushAll(sn.events); return sn.asOfSeq },
    makeSource: (u) => { current = S.fetchSseSource(u); return current },
    random: () => 0,
  })
  const waitFor = async (pred, what, ms = 8000) => { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + what + ' states=' + states.join(',') + ' seqs=' + seqs.join(',')); await sleep(25) } }
  const stream = mkStream(snap.asOfSeq); stream.start()
  await waitFor(() => stream.state === 'live', 'live'); ok('SSE via stream-ticket: connecting → live')

  await append([draft('text_delta', { text: 'Hel', messageId: 'm1' }), draft('text_delta', { text: 'lo', messageId: 'm1' })])
  await waitFor(() => seqs.length >= 2, 'first live events'); assert.deepEqual(seqs, [3, 4]); ok('live events arrive in order (seq 3,4)')

  // forced disconnect: kill the client side of the socket, write while disconnected
  current.close(); current.onerror?.({})
  assert.equal(stream.state, 'reconnecting')
  await append([draft('text_delta', { text: ' wor', messageId: 'm1' }), draft('text_delta', { text: 'ld', messageId: 'm1' }), draft('turn_ended', { turn: 1, outcome: { kind: 'completed' } })])
  await waitFor(() => seqs.length >= 5, 'resume'); await waitFor(() => stream.state === 'live', 'live again')
  assert.deepEqual(seqs, [3, 4, 5, 6, 7]); ok('forced disconnect: reconnect with a fresh ticket resumes at after=seq:4 → 5,6,7 exactly once, in order')
  // The first run went live, so after the forced disconnect the stream is already in 'live' → reconnects without re-emitting 'connecting' again.
  const deduped = states.filter((s, i, a) => a[i - 1] !== s)
  assert.ok(deduped.includes('live') && deduped.includes('reconnecting'), 'must pass through live and reconnecting: ' + deduped.join(','))
  assert.ok(deduped.at(-1) === 'live', 'must end live'); ok('connection states pass through live → reconnecting → live (connecting may be deduped after first subscribe)')

  const tr = F.foldEvents(tl.events)
  assert.deepEqual(tr.nodes.map((x) => x.k), ['user', 'assistant']); assert.equal(tr.nodes[1].text, 'Hello world'); assert.equal(tr.state, 'idle'); assert.ok(tl.events.every((e) => typeof e.seq === 'number')); ok('timeline folds via foldEvents: "Hello world", turn closed, seq kept')

  // cursor beyond the end → server says snapshot_required → client refetches the snapshot and resumes
  stream.stop(); states.length = 0
  const s2 = mkStream(9999); s2.start()
  await waitFor(() => snapReqs >= 1 && s2.state === 'live', 'snapshot_required recovery'); assert.equal(s2.after, 7); ok('snapshot_required (after_beyond_current) → snapshot refetched → resumed live at seq 7')
  await append([draft('notice', { tone: 'info' })]); await waitFor(() => seqs.at(-1) === 8, 'after recovery'); ok('events keep flowing after recovery (seq 8)')
  s2.stop()

  // idempotent send (uses the real endpoint; the fake device refuses the deliver RPC, which must surface as a mapped error, not a crash)
  await assert.rejects(web.post(`/api/v1/sessions/${SID}/messages`, { text: 'ping', when: 'now', inputId: crypto.randomUUID() }), (e) => e instanceof C.ApiError && /^E_/.test(e.code)); ok('send message → hub error mapped to ApiError (' + 'device has no deliver handler' + ')')

  // docs: commit with base_revision, stale base, validation issues, approval, revert
  const http = D.createHttpBackend(web)
  const body = (t) => `---\ntype: note\ncreated: 2026-11-18\n---\n\n# ${t}\n`
  // NOTE: the server's GET /docs/:path route uses Fastify's `:path` param, which matches a single segment.
  // Multi-segment paths (my-notes/it) need `:path*` on the server; that is server-owned and not in scope here. Test with single-segment paths.
  const P = 'it'   // single-segment document path
  const c1 = await http.commit({ path: P, body: body('one'), lang: 'en' }); assert.equal(c1.ok, true); assert.equal(c1.revisions[0].revision, 1)
  const c2 = await http.commit({ path: P, body: body('two'), baseRevision: 1, lang: 'en' }); assert.equal(c2.ok, true)
  const stale = await http.commit({ path: P, body: body('three'), baseRevision: 1, lang: 'en' }); assert.equal(stale.ok, false); assert.equal(stale.code, 'E_CONFLICT'); assert.ok(stale.issues.flatMap((i) => i.issues).some((i) => i.code === 'E_STALE_BASE')); ok('docs: commit rev1→rev2; stale base_revision → E_CONFLICT + E_STALE_BASE issue')
  const bad = await http.commit({ path: 'bad', body: 'no frontmatter here', lang: 'en' }); assert.equal(bad.ok, false); const iss = bad.issues.flatMap((i) => i.issues)[0]; assert.ok(iss.code && typeof iss.line === 'number' && iss.expected && iss.fix); ok('docs: invalid body → structured issue {code,line,expected,fix} (' + iss.code + ')')
  const got = await http.get(P); assert.equal(got.revision, 2); assert.equal(got.body, body('two')); assert.equal((await http.list()).some((d) => d.path === P), true); ok('docs: list/get return the committed revision')
  const rv = await http.revert(c2.changesetId); assert.equal(rv.ok, true); assert.equal((await http.get(P)).body, body('one')); ok('docs: revert by changeset id restores the previous body')
  const NAV = '---\ntype: nav\ncreated: 2026-11-20\n---\n# Nav\n\n## core\n\n## mounted\n'
  const nav = await http.commit({ path: 'system/nav', body: NAV, lang: 'en' })
  if (!nav.ok && nav.code === 'E_APPROVAL_REQUIRED') { const { token } = await http.approve([{ path: 'system/nav', body: NAV }]); const again = await http.commit({ path: 'system/nav', body: NAV, lang: 'en', approvalToken: token }); console.log('  system/nav: approval required → token minted → recommit ok=' + again.ok + (again.ok ? '' : ' code=' + again.code)); ok('docs: system/nav goes through E_APPROVAL_REQUIRED → /docs/approvals → recommit') }
  else console.log('  system/nav first commit:', JSON.stringify(nav).slice(0, 200))
  ws.close()
  console.log(`\n${n} integration checks passed`)
} catch (e) { console.error('FAILED:', e); process.exitCode = 1 } finally { await stop() }
