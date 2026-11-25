// Live check of Codex's ASYNC question path (`request_user_input_async`) with the REAL CLI (own QA; no fakes).
// node (real codex app-server) -> core (embedded PG) -> REST: a native requestUserInput question must appear as an
// app_request with real options, the REST answer must reach Codex, and the turn must finish with the chosen value.
// Uses an isolated data dir; the user's ~/.codex auth is reused read-only (sessions/logs are wrote by codex itself).
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { DeviceNode } from '../node/src/node.ts'
import { createCodexAdapter } from '../node/src/adapters/codex.ts'
import { fileTokenStore } from '../node/src/link/token-store.ts'
import { resolveLocations } from '../node/src/locations/resolve.ts'

const root = mkdtempSync(join(tmpdir(), 'aa-codex-async-live-'))
const started = Date.now()
for (const d of ['node-state', 'aa-home', 'vault', 'workspace', 'shell', 'pg', 'data']) mkdirSync(join(root, d), { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
process.on('unhandledRejection', (e) => { console.error('UNHANDLED', e?.stack ?? e, JSON.stringify(e?.details ?? null)); process.exitCode = 1 })
const waitFor = async (fn, label, ms = 120_000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timeout: ' + label); await sleep(250) } }

let pg, core, node, base
const admin = 'aa-live-' + randomBytes(24).toString('base64url')
const request = async (method, path, body, token = admin) => {
  const r = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) })
  return { status: r.status, body: await r.json().catch(() => null) }
}
try {
  pg = await startEmbedded({ dir: join(root, 'pg') })
  core = await bootCore(loadConfig({ AA_ADMIN_TOKEN: admin, AA_DATA_DIR: join(root, 'data'), AA_PORT: '0', AA_HOST: '127.0.0.1' }), createRootLogger({ level: 'silent' }), new Db(pg.url, createRootLogger({ level: 'silent' })), { tokenizer: false })
  base = 'http://127.0.0.1:' + core.app.server.address().port

  const code = await request('POST', '/api/v1/pairing', { role: 'device', scope: 'write' })
  const locations = resolveLocations({ homeDir: join(root, 'aa-home'), userDataDir: join(root, 'shell'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'workspace'), shellData: join(root, 'shell') } })
  node = new DeviceNode({
    hubUrl: base.replace('http:', 'ws:') + '/api/v1/link',
    homeDir: join(root, 'aa-home'),
    stateDir: join(root, 'node-state'),
    locations,
    store: fileTokenStore(join(root, 'node-state', 'device-token.json')),
    device: { name: 'Codex live QA', platform: 'macos', os: { name: 'macos' }, app: { name: 'qa', version: '0' } },
    agents: [{ id: 'codex', name: 'Codex', adapter: createCodexAdapter({ command: 'codex', args: ['-c', 'model_reasoning_effort="low"', '-c', `model=${JSON.stringify(process.env.AA_CODEX_MODEL ?? 'gpt-6.1-sol')}`] }) }],
    discoveryIntervalMs: 0,
    log: (level, msg, fields) => console.error('NODE', level, msg, JSON.stringify(fields ?? {})),
  })
  const paired = await node.link.pair(code.body.pairingCode)
  await node.start()
  await waitFor(async () => await core.hub.isOnline(paired.deviceId), 'device online', 20_000)

  const opened = await request('POST', '/api/v1/sessions', { deviceId: paired.deviceId, agentId: 'codex', mode: 'new', cwd: join(root, 'workspace'), writes: false, permissionMode: 'read' })
  assert.equal(opened.status, 201, JSON.stringify(opened.body))
  const sid = opened.body.session.id

  const prompt = '测试一下你的提问工具'
  const sent = await request('POST', `/api/v1/sessions/${sid}/messages`, { text: prompt, when: 'now', inputId: randomUUID(), clientMessageId: 'cm_' + randomUUID() })
  assert.equal(sent.status, 202, JSON.stringify(sent.body))

  let req
  let lastSnap
  const t0 = Date.now()
  await waitFor(async () => {
    if (Date.now() - t0 > 20_000 && Date.now() - t0 < 20_500) {
      const s0 = await request('GET', `/api/v1/sessions/${sid}/snapshot`)
      console.error('PROGRESS', JSON.stringify((s0.body?.events ?? []).map((e) => e.kind)))
    }
    const snap = await request('GET', `/api/v1/sessions/${sid}/snapshot`)
    req = (snap.body?.events ?? []).find((e) => e.kind === 'app_request')
    return !!req
  }, 'native requestUserInput question').catch(async (e) => {
    const s0 = await request('GET', `/api/v1/sessions/${sid}/snapshot`)
    console.error('SNAPSHOT', JSON.stringify((s0.body?.events ?? []).map((x) => ({ kind: x.kind, text: x.text?.slice(0, 120) }))))
    throw e
  })
  assert.equal(req.requestKind, 'question', JSON.stringify(req))
  const q = req.questions?.[0]
  assert.ok(q, 'the question must carry real questions: ' + JSON.stringify(req))
  assert.ok(q.options?.length >= 2, 'the question must carry real options: ' + JSON.stringify(q))
  const pick = q.options.find((o) => /sqlite/i.test(o.label)) ?? q.options[0]
  console.log('QUESTION', JSON.stringify({ requestId: req.requestId, text: q.text, options: q.options.map((o) => o.label) }))

  const answered = await request('POST', `/api/v1/sessions/${sid}/answers`, { requestId: req.requestId, by: 'user', answers: { [q.id]: pick.id }, idempotencyKey: randomUUID() })
  assert.ok([200, 202].includes(answered.status), JSON.stringify(answered.body))

  await waitFor(async () => {
    const snap = await request('GET', `/api/v1/sessions/${sid}/snapshot`)
    const evs = snap.body?.events ?? []
    return evs.some((e) => e.kind === 'turn_ended') && evs.some((e) => e.kind === 'app_resolved')
  }, 'turn end + app_resolved')
  const snap = (await request('GET', `/api/v1/sessions/${sid}/snapshot`)).body
  const text = snap.events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('')
  if (req.type === 'request_user_input_async') {
    // Async questions are settled with a normal next user message; Codex must start a new turn with it.
    await waitFor(async () => {
      const s2 = (await request('GET', `/api/v1/sessions/${sid}/snapshot`)).body
      const msgs = s2.events.filter((e) => e.kind === 'user_message').map((e) => String(e.input ?? ''))
      return msgs.some((m) => m.includes(pick.label))
    }, 'answered async question becomes the next user message')
    console.log('ASYNC_PATH verified; question was', JSON.stringify(q.options.map((o) => o.label)))
  } else {
    assert.ok(new RegExp(pick.label, 'i').test(text), `the engine must receive the chosen label (${pick.label}); got: ${text.slice(-400)}`)
  }
  const resolved = snap.events.find((e) => e.kind === 'app_resolved')
  assert.deepEqual(resolved.answers, { [q.id]: pick.id })
  const inbox = await request('GET', '/api/v1/inbox')
  assert.ok(!(inbox.body?.items ?? []).some((i) => i.sessionId === sid), 'answered question must leave the inbox')
  console.log('PASS real codex async question round trip:', JSON.stringify({ sid, requestId: req.requestId, kind: req.type, pick: pick.label, turnEnded: true, appResolved: true, inboxClean: true, ms: Date.now() - started }))
} catch (e) {
  console.error('FAIL', e?.stack ?? e)
  process.exitCode = 1
} finally {
  try { await node?.stop() } catch {}
  try { await core?.stop() } catch {}
  try { await pg?.stop() } catch {}
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}
