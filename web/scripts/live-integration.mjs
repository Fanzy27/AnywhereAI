// Real integration check (needs Node >= 24 and platform/node_modules): boots server/core dev (embedded Postgres, temp dir), pairs a client + a fake device,
// appends events and verifies that the web client code (lib/api/client.ts + stream.ts + protocol schemas + timeline) receives them over SSE in order,
// resumes with the right cursor after a forced disconnect, and recovers from snapshot_required. Temp dirs only; the admin token is never printed.
// Run: node scripts/live-integration.mjs
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const load = async (rel) => {
  const out = await build({ entryPoints: [fileURLToPath(new URL(rel, import.meta.url))], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const C = await load('../src/lib/api/client.ts'), S = await load('../src/lib/api/stream.ts'), P = await load('../src/lib/api/protocol.ts'), T = await load('../src/lib/api/timeline.ts'), F = await load('../src/lib/agentEvents.ts'), D = await load('../src/lib/api/docBackend.ts'), ATT = await load('../src/lib/api/attachments.ts'), AUT = await load('../src/lib/api/autonomy.ts'), EXT = await load('../src/lib/api/extraction.ts'), CMD = await load('../src/features/command/commandModel.ts'), WD = await load('../src/lib/api/weeklyDigest.ts')
const proto = await P.loadProtocol()
const Nav = await load('../../packages/docs/src/navDoc.ts')

const port = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }) })
const coreDir = fileURLToPath(new URL('../../server/core/', import.meta.url))
const child = spawn(process.execPath, ['src/dev.ts'], { cwd: coreDir, env: { ...process.env, AA_PORT: String(port), AA_HOST: '127.0.0.1', AA_LOG_LEVEL: 'silent', AA_DEV_KEEP: '', AA_PUSH_ALLOW_LOOPBACK: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const deviceAnswers = []
  const deliveredMessages = []
  ws.onmessage = (m) => { const f = JSON.parse(m.data)
    if (f.type === 'request' && f.method === 'node.session.send') {
      deliveredMessages.push(f.params)
      if (f.params.attachments?.length) {
        ws.send(JSON.stringify({ type: 'response', id: f.id, ok: true, result: { sessionId: f.params.sessionId, inputId: f.params.inputId, landed: 'prompt', queued: false } }))
      } else {
        ws.send(JSON.stringify({ type: 'response', id: f.id, ok: false, error: { code: 'E_INPUT_REJECTED', message: 'no deliver handler' } }))
      }
      return
    }
    if (f.type === 'request' && f.method === 'node.session.answer') { deviceAnswers.push(f.params); ws.send(JSON.stringify({ type: 'response', id: f.id, ok: true, result: { accepted: true } })); void rpc('core.events.append', { sessionId: f.params.sessionId, events: [{ sessionId: f.params.sessionId, agentPath: [], receivedAt: Date.now(), source: { streamId: 'ans', seq: 1000 + deviceAnswers.length, index: 0 }, kind: 'app_resolved', requestId: f.params.requestId, by: f.params.by, ...(f.params.decision ? { decision: f.params.decision } : {}), ...(f.params.optionId ? { optionId: f.params.optionId } : {}) }] }); return }
    if (f.type === 'response') { const p = pend.get(f.id); pend.delete(f.id); f.ok ? p.res(f.result) : p.rej(Object.assign(new Error(f.error.message), { code: f.error.code })) } }
  const rpc = (method, params) => new Promise((res, rej) => {
    const i = 'd' + id++, timer=setTimeout(()=>{pend.delete(i);rej(new Error('test device RPC timeout: '+method))},10000)
    pend.set(i, { res:v=>{clearTimeout(timer);res(v)}, rej:e=>{clearTimeout(timer);rej(e)} })
    ws.send(JSON.stringify({ type: 'request', id: i, method, params }))
  })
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

  // answering a pending request (lib/api/answers.ts against the real endpoint): late-joiner snapshot summary, idempotent replay, read-scope 403, event-driven resolution
  const AN = await load('../src/lib/api/answers.ts')
  await append([draft('app_request', { requestId: 'rq_it_1', type: 'can_use_tool', requestKind: 'approval', action: 'rm -rf build', options: [{ id: 'allow', kind: 'allow_once', name: 'Allow' }, { id: 'deny', kind: 'deny', name: 'Deny' }] }), draft('app_request', { requestId: 'rq_it_2', type: 'weird', requestKind: 'unknown' })])
  const snapP = proto.SnapshotResponseSchema.parse(await web.get(`/api/v1/sessions/${SID}/snapshot`))
  const cards = AN.pendingCards(snapP.pendingRequestDetails ?? [], new Set())
  assert.deepEqual(cards.map((c) => [c.id, c.kind]), [['rq_it_1', 'approval'], ['rq_it_2', 'unknown']]); ok('late joiner: snapshot pendingRequestDetails → real approval card + generic card for the unknown kind')
  const rtl = T.projectAll(proto, snapP.events); assert.equal(F.foldEvents(rtl.events).pendingApproval?.id, 'rq_it_1'); assert.equal(F.foldEvents(rtl.events).pendingUnknown?.id, 'rq_it_2')
  const ro = await adminClient.post('/api/v1/pairing', { role: 'client', label: 'web-ro', scope: 'read' })
  const roPair = await new C.HubClient({ hub: () => ({ url: base, token: 'x' }) }).post('/api/v1/pair', pairParams(ro.pairingCode, 'web-ro', 'web'), { auth: false })
  const webRo = new C.HubClient({ hub: () => ({ url: base, token: roPair.deviceToken }) })
  await assert.rejects(AN.submitAnswer(webRo, SID, 'rq_it_1', { decision: 'allow_once', optionId: 'allow' }, AN.newAnswerKey()), (e) => AN.classifyAnswerError(e).kind === 'forbidden'); assert.equal(deviceAnswers.length, 0); ok('read-scope token → 403 mapped to "forbidden"; the device was never called')
  const key = AN.newAnswerKey()
  const a1 = await AN.submitAnswer(web, SID, 'rq_it_1', { decision: 'allow_once', optionId: 'allow' }, key); assert.equal(a1.accepted, true)
  const a2 = await AN.submitAnswer(web, SID, 'rq_it_1', { decision: 'allow_once', optionId: 'allow' }, key); assert.equal(a2.accepted, true); assert.equal(deviceAnswers.length, 1); ok('answer accepted; a replay with the same idempotency key does not reach the device again')
  assert.deepEqual([deviceAnswers[0].requestId, deviceAnswers[0].by, deviceAnswers[0].decision, deviceAnswers[0].optionId], ['rq_it_1', 'user', 'allow_once', 'allow'])
  { const t0 = Date.now(); while ((await web.get(`/api/v1/sessions/${SID}/snapshot`)).pendingRequests?.includes('rq_it_1')) { if (Date.now() - t0 > 8000) throw new Error('app_resolved never landed'); await sleep(50) } }
  await assert.rejects(AN.submitAnswer(web, SID, 'rq_it_1', { decision: 'allow_once', optionId: 'allow' }, AN.newAnswerKey()), (e) => AN.classifyAnswerError(e).kind === 'conflict'); ok('answering an already-resolved request with a NEW key → E_CONFLICT mapped to "conflict" (refetch)')
  const snapR = proto.SnapshotResponseSchema.parse(await web.get(`/api/v1/sessions/${SID}/snapshot`))
  assert.ok(!(snapR.pendingRequestDetails ?? []).some((d) => d.id === 'rq_it_1')); assert.equal(F.foldEvents(T.projectAll(proto, snapR.events).events).nodes.find((x) => x.k === 'approval' && x.id === 'rq_it_1').state, 'allow_once'); ok('resolution is the timeline app_resolved event: the snapshot no longer lists it and the fold shows decision allow_once')

  // docs: commit with base_revision, stale base, validation issues, approval, revert
  const http = D.createHttpBackend(web)
  const body = (t) => `---\ntype: note\ncreated: 2026-11-18\n---\n\n# ${t}\n`
  const P = 'projects/it/nested'
  const c1 = await http.commit({ path: P, body: body('one'), lang: 'en' }); assert.equal(c1.ok, true); assert.equal(c1.revisions[0].revision, 1)
  const c2 = await http.commit({ path: P, body: body('two'), baseRevision: 1, lang: 'en' }); assert.equal(c2.ok, true)
  const stale = await http.commit({ path: P, body: body('three'), baseRevision: 1, lang: 'en' }); assert.equal(stale.ok, false); assert.equal(stale.code, 'E_CONFLICT'); assert.ok(stale.issues.flatMap((i) => i.issues).some((i) => i.code === 'E_STALE_BASE')); ok('docs: commit rev1→rev2; stale base_revision → E_CONFLICT + E_STALE_BASE issue')
  const bad = await http.commit({ path: 'bad', body: 'no frontmatter here', lang: 'en' }); assert.equal(bad.ok, false); const iss = bad.issues.flatMap((i) => i.issues)[0]; assert.ok(iss.code && typeof iss.line === 'number' && iss.expected && iss.fix); ok('docs: invalid body → structured issue {code,line,expected,fix} (' + iss.code + ')')
  const got = await http.get(P); assert.equal(got.revision, 2); assert.equal(got.body, body('two')); assert.equal((await http.list()).some((d) => d.path === P), true); ok('docs: list/get return the committed revision')
  const rv = await http.revert(c2.changesetId); assert.equal(rv.ok, true); assert.equal((await http.get(P)).body, body('one')); ok('docs: revert by changeset id restores the previous body')
  const NAV = Nav.defaultNavText('en')
  const nav = await http.commit({ path: 'system/nav', body: NAV, lang: 'en' })
  assert.equal(nav.ok, false); assert.equal(nav.code, 'E_APPROVAL_REQUIRED')
  const { token } = await http.approve([{ path: 'system/nav', body: NAV }]); assert.ok(token)
  const again = await http.commit({ path: 'system/nav', body: NAV, lang: 'en', approvalToken: token })
  assert.equal(again.ok, true); assert.equal((await http.get('system/nav')).body, NAV)
  ok('docs: valid system/nav requires approval → /docs/approvals → persisted recommit')

  // Iteration 2: SessionMeta.lastPreview
  const sessList = await web.get('/api/v1/sessions')
  const itSess = sessList.sessions.find((s) => s.id === SID)
  assert.ok(itSess && itSess.lastPreview === 'Hello world', 'SessionMeta.lastPreview populated: ' + itSess?.lastPreview)
  assert.equal(Mp.mapSession(itSess).lastPreview, 'Hello world')
  ok('Iteration 2: SessionMeta.lastPreview returned by GET /sessions and mapped')

  // Iteration 2: attachment upload -> attachment-only message -> authenticated download
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const uploaded = await ATT.uploadAttachment(new Blob([pngBytes], { type: 'image/png' }), {
    name: '截图 test.png',
    kind: 'image',
    mediaType: 'image/png',
    sessionId: SID,
    client: web,
  })
  assert.ok(uploaded.id.startsWith('att_') && uploaded.ref === `/api/v1/attachments/${uploaded.id}`)
  const sendAttRes = await web.post(`/api/v1/sessions/${SID}/messages`, {
    text: '',
    when: 'now',
    inputId: crypto.randomUUID(),
    attachments: [uploaded],
  })
  assert.equal(sendAttRes.landed, 'prompt')
  const lastDelivered = deliveredMessages.at(-1)
  assert.ok(lastDelivered?.attachments?.length === 1 && lastDelivered.attachments[0].ref === uploaded.ref)
  const dlOk = await fetch(web.urlOf(uploaded.ref), { headers: { authorization: `Bearer ${web.connection().token}` } })
  assert.equal(dlOk.status, 200)
  assert.deepEqual(Buffer.from(await dlOk.arrayBuffer()), pngBytes)
  const dlNoAuth = await fetch(web.urlOf(uploaded.ref))
  assert.equal(dlNoAuth.status, 401)
  ok('Iteration 2: attachment upload, attachment-only message delivery, and authenticated download')

  // Iteration 2: Web Push VAPID key, subscribe, list, patch, test delivery, delete
  const pushReceived = []
  const pushServer = createHttpServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      pushReceived.push({ headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(201)
      res.end('ok')
    })
  })
  await new Promise((r) => pushServer.listen(0, '127.0.0.1', r))
  const pushPort = pushServer.address().port
  try {
    const { publicKey } = await web.get('/api/v1/push/vapid-public-key')
    assert.ok(typeof publicKey === 'string' && publicKey.length >= 80)
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    const p256dh = ecdh.getPublicKey(null, 'uncompressed').toString('base64url')
    const auth = randomBytes(16).toString('base64url')
    const subRes = await web.post('/api/v1/push/subscriptions', {
      endpoint: `http://127.0.0.1:${pushPort}/push/sub1`,
      keys: { p256dh, auth },
      label: 'IT Browser',
      kinds: { waiting_user: true, proposal: false },
    })
    assert.ok(subRes.subscription.id.startsWith('psub_'))
    const listed = await web.get('/api/v1/push/subscriptions')
    assert.ok(listed.subscriptions.some((s) => s.id === subRes.subscription.id))
    const patched = await web.patch(`/api/v1/push/subscriptions/${subRes.subscription.id}`, { kinds: { waiting_user: true, proposal: true } })
    assert.equal(patched.subscription.kinds.proposal, true)
    const testRes = await web.post('/api/v1/push/test', { subscriptionId: subRes.subscription.id })
    assert.equal(testRes.sent, 1)
    assert.equal(testRes.failed, 0)
    assert.equal(pushReceived.length, 1)
    assert.match(String(pushReceived[0].headers.authorization), /^vapid t=/)
    assert.equal(pushReceived[0].headers['content-encoding'], 'aes128gcm')
    const delRes = await web.delete(`/api/v1/push/subscriptions/${subRes.subscription.id}`)
    assert.equal(delRes.removed, true)
    ok('Iteration 2: Web Push VAPID key, subscribe, list, patch, test delivery, delete')
  } finally {
    await new Promise((r) => pushServer.close(r))
  }

  // Iteration 3: autonomy summary, device/agent chief-tier endpoints (with full vs read scope), and extraction inbox confirmations
  const autSum = await AUT.fetchAutonomySummary(7, web)
  assert.equal(autSum.windowDays, 7)
  assert.equal(autSum.calibration.approvalRate, null)
  const fakeAutDev = autSum.devices.find((d) => d.deviceId === fake.id)
  assert.ok(fakeAutDev && fakeAutDev.agents.some((a) => a.agentId === 'agent-1'))
  await assert.rejects(AUT.updateDeviceChiefTier(fake.id, 'act', webRo), (e) => e.code === 'E_FORBIDDEN')
  const devTierRes = await AUT.updateDeviceChiefTier(fake.id, 'act', adminClient)
  assert.equal(devTierRes.tier, 'act')
  const agTierRes = await AUT.updateAgentDeviceTier(fake.id, 'agent-1', 'read', adminClient)
  assert.equal(agTierRes.tier, 'read')
  assert.equal(agTierRes.inherited, false)
  const autAfter = await AUT.fetchAutonomySummary(7, web)
  const fakeAutAfter = autAfter.devices.find((d) => d.deviceId === fake.id)
  assert.equal(fakeAutAfter.chiefTier, 'act')
  assert.equal(fakeAutAfter.agents.find((a) => a.agentId === 'agent-1')?.tier, 'read')
  assert.equal(fakeAutAfter.agents.find((a) => a.agentId === 'agent-1')?.inherited, false)
  await AUT.updateAgentDeviceTier(fake.id, 'agent-1', null, adminClient)
  const autInherited = await AUT.fetchAutonomySummary(7, web)
  assert.equal(autInherited.devices.find((d) => d.deviceId === fake.id)?.agents.find((a) => a.agentId === 'agent-1')?.inherited, true)
  const extInbox = EXT.parseExtractionInbox(await web.get('/api/v1/extraction/inbox'))
  assert.ok(Array.isArray(extInbox.confirmations))
  ok('Iteration 3: autonomy/summary + per-device/agent chief-tier + E_FORBIDDEN + extraction/inbox confirmations')

  // Iteration 6: global search, batch-decide, and weekly digest + export/revert
  const iter6Doc = await http.commit({
    path: 'knowledge/iter6-search-probe',
    body: `---\ntype: note\ncreated: 2026-11-18\n---\n\n# Iter6 Search Probe\n\n## 核心结论\nUnique iter6_global_anchor_phrase.\n`,
    lang: 'zh',
  })
  assert.equal(iter6Doc.ok, true)
  const sealedIter6 = await http.commit({
    path: 'sealed/iter6-secret',
    body: `---\ntype: note\ncreated: 2026-11-18\nzone: sealed\n---\n\n# Iter6 Sealed\n\niter6_global_anchor_phrase sealed.\n`,
    lang: 'zh',
  })
  assert.equal(sealedIter6.ok, true)

  const gRes = await CMD.globalSearch('iter6_global_anchor_phrase', { limitPerType: 8 }, web)
  assert.ok(gRes.docs.some((d) => d.path === 'knowledge/iter6-search-probe'))
  assert.equal(gRes.docs.some((d) => d.path === 'sealed/iter6-secret'), false)
  assert.ok(['hybrid', 'fts', 'substring'].includes(gRes.docsMode))
  ok('Iteration 6: GET /api/v1/search/global returns non-sealed docs and excludes sealed/')

  await assert.rejects(
    webRo.post('/api/v1/candidates/batch-decide', { ids: ['cand_missing_1'], action: 'approve' }),
    (e) => e instanceof C.ApiError && e.code === 'E_FORBIDDEN',
  )
  const batchMissing = EXT.parseCandidateBatchResponse(
    await web.post('/api/v1/candidates/batch-decide', { ids: ['cand_missing_1'], action: 'approve', allowDocPatchAppend: true }),
  )
  assert.equal(batchMissing.failedCount, 1)
  assert.equal(batchMissing.results[0]?.error?.code, 'E_NOT_FOUND')
  ok('Iteration 6: POST /api/v1/candidates/batch-decide enforces write scope & returns per-item results')

  const wdBefore = await WD.fetchWeeklyDigest({ days: 7 }, web)
  assert.ok(wdBefore.summary.docsTouched >= 1)
  assert.equal(wdBefore.recentHighlights.some((h) => h.paths.some((p) => p.startsWith('sealed/'))), false)
  const wdExp = await WD.exportWeeklyDigest({ days: 7, lang: 'zh' }, web)
  assert.equal(wdExp.ok, true)
  assert.ok(wdExp.path.startsWith('journal/'))
  if (wdExp.changesetId) {
    const rev = await http.revert(wdExp.changesetId)
    assert.equal(rev.ok, true)
  }
  ok('Iteration 6: GET /api/v1/digest/weekly & POST /api/v1/digest/weekly/export + revert')

  ws.close()
  console.log(`\n${n} integration checks passed`)
} catch (e) { console.error('FAILED:', e); process.exitCode = 1 } finally { await stop() }
