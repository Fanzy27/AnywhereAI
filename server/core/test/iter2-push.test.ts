import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { createDecipheriv, createECDH, createHash, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import { createProposal } from '../src/proposals/service.ts'
import { purgePushDedupe } from '../src/push/service.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows, claimWindow, windowEvents } from '../src/extract/windows.ts'
import { getCandidate, insertCandidates } from '../src/extract/candidates.ts'
import { loadStructure } from '../src/extract/structure.ts'

interface CapturedPush {
  method: string | undefined
  url: string | undefined
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function decryptAes128Gcm(body: Buffer, uaEcdh: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16)
  const rs = body.readUInt32BE(16)
  assert.equal(rs, 4096)
  const idlen = body.readUInt8(20)
  assert.equal(idlen, 65)
  const asPub = body.subarray(21, 21 + idlen)
  const enc = body.subarray(21 + idlen)
  assert.ok(enc.length > 16)
  const ciphertext = enc.subarray(0, enc.length - 16)
  const authTag = enc.subarray(enc.length - 16)

  const uaPub = uaEcdh.getPublicKey()
  const shared = uaEcdh.computeSecret(asPub)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPub, asPub])
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12))

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(authTag)
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  assert.equal(plain[plain.length - 1], 0x02, 'RFC 8188 last-record delimiter must be 0x02')
  return plain.subarray(0, plain.length - 1)
}

function verifyVapidAuthHeader(authHeader: string, expectedOrigin: string, expectedPublicKeyBase64Url: string): void {
  assert.ok(authHeader.startsWith('vapid '), `unexpected auth header: ${authHeader}`)
  const parts = Object.fromEntries(authHeader.slice(6).split(',').map((kv) => kv.trim().split('=', 2) as [string, string]))
  assert.equal(parts['k'], expectedPublicKeyBase64Url)
  const token = parts['t']!
  const [hdrB64, claimsB64, sigB64] = token.split('.')
  assert.ok(hdrB64 && claimsB64 && sigB64)
  const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'))
  const claims = JSON.parse(Buffer.from(claimsB64, 'base64url').toString('utf8'))
  assert.equal(hdr.alg, 'ES256')
  assert.equal(hdr.typ, 'JWT')
  assert.equal(claims.aud, expectedOrigin)
  assert.ok(typeof claims.exp === 'number' && claims.exp > Math.floor(Date.now() / 1000))

  const pubBuf = Buffer.from(expectedPublicKeyBase64Url, 'base64url')
  const pubKey = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pubBuf.subarray(1, 33).toString('base64url'),
      y: pubBuf.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  })
  const ok = verify(
    'sha256',
    Buffer.from(`${hdrB64}.${claimsB64}`, 'ascii'),
    { key: pubKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(sigB64, 'base64url'),
  )
  assert.equal(ok, true, 'VAPID ES256 signature must verify')
}

let tmpDir: string
let env: Env
let mockPushUrl: string
let mockPushServer: ReturnType<typeof createServer>
let capturedPushes: CapturedPush[] = []
let nextPushStatus = 201
let prevAllowLoopback: string | undefined

before(async () => {
  prevAllowLoopback = process.env['AA_PUSH_ALLOW_LOOPBACK']
  process.env['AA_PUSH_ALLOW_LOOPBACK'] = 'true'
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-push-test-')))
  mockPushServer = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      capturedPushes.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      })
      res.statusCode = nextPushStatus
      if (nextPushStatus >= 300 && nextPushStatus < 400) {
        res.setHeader('Location', `${mockPushUrl}/redirected-target`)
      }
      res.end(nextPushStatus >= 400 ? 'err' : 'ok')
    })
  })
  await new Promise<void>((resolve) => mockPushServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (mockPushServer.address() as { port: number }).port
  mockPushUrl = `http://127.0.0.1:${String(port)}`
  env = await makeEnv({ AA_DATA_DIR: tmpDir })
})

after(async () => {
  if (prevAllowLoopback === undefined) delete process.env['AA_PUSH_ALLOW_LOOPBACK']
  else process.env['AA_PUSH_ALLOW_LOOPBACK'] = prevAllowLoopback
  await env.close()
  await new Promise<void>((resolve) => mockPushServer.close(() => resolve()))
  rmSync(tmpDir, { recursive: true, force: true })
})

test('VAPID Web Push crypto round-trip, subscription CRUD, triggers, quiet hours, dedupe, and 410 cleanup', async () => {
  // 1. Auto-generated VAPID public key (65-byte uncompressed P-256 base64url)
  const keyRes = await env.http('GET', '/api/v1/push/vapid-public-key')
  assert.equal(keyRes.status, 200)
  const vapidPub: string = keyRes.body.publicKey
  assert.equal(Buffer.from(vapidPub, 'base64url').length, 65)

  // 2. Endpoint scheme validation
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const p256dh = ecdh.getPublicKey().toString('base64url')
  const authSecret = randomBytes(16)
  const auth = authSecret.toString('base64url')

  const badScheme = await env.http('POST', '/api/v1/push/subscriptions', {
    body: { endpoint: 'ftp://push.example.com/sub', keys: { p256dh, auth } },
  })
  assert.equal(badScheme.status, 400)

  for (const credUrl of [
    'https://user:pass@push.example.com/sub',
    'https://user@push.example.com/sub',
    `${mockPushUrl.replace('http://', 'http://user:pass@')}/sub`,
  ]) {
    const badCreds = await env.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: credUrl, keys: { p256dh, auth } },
    })
    assert.equal(badCreds.status, 400, `expected 400 for credentialed endpoint: ${credUrl}`)
  }

  const badKeys = await env.http('POST', '/api/v1/push/subscriptions', {
    body: { endpoint: `${mockPushUrl}/bad`, keys: { p256dh: 'not-65-bytes-key-value', auth } },
  })
  assert.equal(badKeys.status, 400)

  // 3. Register valid subscription on 127.0.0.1
  const endpoint1 = `${mockPushUrl}/sub/1`
  const subRes = await env.http('POST', '/api/v1/push/subscriptions', {
    body: { endpoint: endpoint1, keys: { p256dh, auth }, label: 'My Browser' },
  })
  assert.equal(subRes.status, 201, JSON.stringify(subRes.body))
  const subId: string = subRes.body.subscription.id
  assert.equal(subRes.body.subscription.endpointOrigin, mockPushUrl)
  assert.equal(subRes.body.subscription.endpointHash, createHash('sha256').update(endpoint1).digest('hex'))
  assert.equal(subRes.body.subscription.endpoint, undefined, 'raw endpoint must not be leaked')

  const listRes = await env.http('GET', '/api/v1/push/subscriptions')
  assert.equal(listRes.status, 200)
  assert.equal(listRes.body.subscriptions.length, 1)
  assert.equal(listRes.body.subscriptions[0].label, 'My Browser')

  // 4. Test push: verify ES256 JWT + real RFC 8291 aes128gcm decryption
  capturedPushes = []
  const testRes = await env.http('POST', '/api/v1/push/test', { body: { subscriptionId: subId } })
  assert.equal(testRes.status, 200)
  assert.equal(testRes.body.sent, 1)
  assert.equal(capturedPushes.length, 1)

  const sentTest = capturedPushes[0]!
  assert.equal(sentTest.headers['content-encoding'], 'aes128gcm')
  verifyVapidAuthHeader(String(sentTest.headers['authorization']), mockPushUrl, vapidPub)
  const testPlain = JSON.parse(decryptAes128Gcm(sentTest.body, ecdh, authSecret).toString('utf8'))
  assert.equal(testPlain.kind, 'test')
  assert.equal(testPlain.url, '#/settings/notifications')

  // 5. Triggers: app_request (normal vs private vs worker)
  const pair = await env.pairDevice('push-dev')
  const dev = new TestDevice(env, pair.token, 'push-dev')
  await dev.connect()
  try {
    await dev.upsertSession('ses-normal', { title: 'Fix Bug' })
    await dev.upsertSession('ses-priv', { title: 'Secret Plan', privacy: 'private' })
    await dev.upsertSession('ses-worker', { title: 'Monitor Worker', worker: true })

    capturedPushes = []
    await dev.append('ses-normal', [ev('ses-normal', 'app_request', 1, { requestId: 'req-norm-1', action: 'Run tests' })])
    await waitFor(() => capturedPushes.length >= 1)
    const pNorm = JSON.parse(decryptAes128Gcm(capturedPushes[0]!.body, ecdh, authSecret).toString('utf8'))
    assert.equal(pNorm.kind, 'waiting_user')
    assert.equal(pNorm.url, '#/chat/ses-normal')
    assert.match(pNorm.title, /Fix Bug/)
    assert.match(pNorm.body, /Run tests/)

    capturedPushes = []
    await dev.append('ses-priv', [ev('ses-priv', 'app_request', 1, { requestId: 'req-priv-1', action: 'Secret cmd' })])
    await waitFor(() => capturedPushes.length >= 1)
    const pPriv = JSON.parse(decryptAes128Gcm(capturedPushes[0]!.body, ecdh, authSecret).toString('utf8'))
    assert.ok(!pPriv.title.includes('Secret Plan'))
    assert.ok(!pPriv.body.includes('Secret cmd'))

    capturedPushes = []
    await dev.append('ses-worker', [ev('ses-worker', 'app_request', 1, { requestId: 'req-work-1', action: 'Worker ask' })])
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(capturedPushes.length, 0, 'worker sessions must not send background push')
  } finally {
    dev.close()
  }

  // 6. Quiet hours: patch global proactivity to cover entire 24h (00:00..23:59 with quietMinPriority=80)
  await env.hub.proactivity!.update({ enabled: true, quietStart: '00:00', quietEnd: '23:59', quietMinPriority: 80 })

  // Low-priority proposal (risk medium => priority 75) should be suppressed by quiet hours, while high-risk (90) goes through
  const srcSvc = new SourcesService(env.db)
  const { source } = await srcSvc.create({
    kind: 'wechat',
    name: 'Group',
    cloudAnalysis: true,
    monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: 'G', enabled: true, note: '' }] },
  })
  const t0 = Date.parse('2026-11-28T10:00:00Z')
  await srcSvc.ingest(source.id, {
    events: [{ externalId: 'e1', occurredAt: new Date(t0).toISOString(), kind: 'message', actor: 'A', conversation: 'G', text: 'do work', subject: { id: 'g1', kind: 'group', label: 'G' } }],
  })
  await buildWindows(env.db, { idleMinutes: 10 }, t0 + 3600_000)
  const win = await claimWindow(env.db, t0 + 3600_000)
  assert.ok(win)
  const events = await windowEvents(env.db, win!)
  const structure = await loadStructure(env.db, {})
  const ins = await insertCandidates({ db: env.db, sourceId: source.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [
    { kind: 'task', title: 'Low risk task', confidence: 0.9, evidence: [{ sourceId: source.id, externalId: 'e1', quote: 'do work' }], goal: 'goal 1', doneWhen: ['done'], why: '' },
    { kind: 'task', title: 'High risk task', confidence: 0.9, evidence: [{ sourceId: source.id, externalId: 'e1', quote: 'do work' }], goal: 'goal 2', doneWhen: ['done'], why: '' },
  ])
  const [cLowView, cHighView] = ins.inserted
  const cLow = (await getCandidate(env.db, cLowView!.id))!
  const cHigh = (await getCandidate(env.db, cHighView!.id))!
  capturedPushes = []
  await createProposal(env.db, {
    candidate: cLow,
    assessment: { candidateId: cLow.id, feasible: true, reason: 'ok', target: { mode: 'new' }, message: 'run', goal: 'g1', doneWhen: ['d'], sideEffects: [], risk: 'medium' },
    evidence: [],
  }, Date.now(), { push: env.hub.push })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(capturedPushes.length, 0, 'medium-risk proposal (priority 75) suppressed during quiet hours')

  const propHigh = await createProposal(env.db, {
    candidate: cHigh,
    assessment: { candidateId: cHigh.id, feasible: true, reason: 'ok', target: { mode: 'new' }, message: 'run', goal: 'g2', doneWhen: ['d'], sideEffects: [], risk: 'high' },
    evidence: [],
  }, Date.now(), { push: env.hub.push })
  assert.ok(propHigh)
  await waitFor(() => capturedPushes.length === 1)
  const pProp = JSON.parse(decryptAes128Gcm(capturedPushes[0]!.body, ecdh, authSecret).toString('utf8'))
  assert.equal(pProp.kind, 'proposal')
  assert.equal(pProp.url, `#/inbox/${propHigh!.id}`)

  // Turn off quiet hours for remaining tests
  await env.hub.proactivity!.update({ enabled: false })

  // 7. Notifications.create + shared push:rem:<id> dedupeKey + remindersTick fallback
  capturedPushes = []
  await env.hub.notifications!.create({
    kind: 'reminder_due',
    title: 'Call Alice',
    body: 'At 3pm',
    priority: 85,
    dedupeKey: 'push:rem:rem_shared_1',
  })
  await waitFor(() => capturedPushes.length === 1)
  // Second push with same dedupeKey must be suppressed
  const dupRes = await env.hub.push!.dispatch({
    payload: { title: 'Call Alice', body: 'At 3pm', kind: 'reminder_due', tag: 'rem:rem_shared_1', url: '#/today', priority: 85, ts: Date.now() },
    dedupeKey: 'push:rem:rem_shared_1',
  })
  assert.equal(dupRes.sent, 0)
  assert.equal(capturedPushes.length, 1)

  // ProactiveScheduler.remindersTick() pushes immediately even if Chief hasn't acked, using push:rem:<id>
  capturedPushes = []
  const rem = await env.hub.reminders!.create({ title: 'Standup meeting', body: 'Room 2', dueAt: Date.now() - 1_000 })
  await env.hub.proactive!.tick()
  await waitFor(() => capturedPushes.length === 1)
  const pRem = JSON.parse(decryptAes128Gcm(capturedPushes[0]!.body, ecdh, authSecret).toString('utf8'))
  assert.equal(pRem.kind, 'reminder_due')
  assert.equal(pRem.url, '#/today')
  assert.match(pRem.title, /Standup meeting/)
  // Subsequent Notifications.create for the same reminderId does not double-push
  await env.hub.notifications!.create({ kind: 'reminder_due', title: 'Standup meeting', body: 'Room 2', priority: 85, dedupeKey: `push:rem:${rem.id}` })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(capturedPushes.length, 1, 'remindersTick and Notifications.create share push:rem:<id> and never double-push')

  // 8. PATCH subscription + HTTP 410 auto-delete
  const patchRes = await env.http('PATCH', `/api/v1/push/subscriptions/${subId}`, {
    body: { kinds: { proposal: false }, label: 'Updated Label' },
  })
  assert.equal(patchRes.status, 200)
  assert.equal(patchRes.body.subscription.label, 'Updated Label')
  assert.deepEqual(patchRes.body.subscription.kinds, { proposal: false })

  nextPushStatus = 302
  capturedPushes = []
  const redirRes = await env.http('POST', '/api/v1/push/test', { body: { subscriptionId: subId } })
  assert.equal(redirRes.status, 200)
  assert.equal(redirRes.body.failed, 1)
  assert.equal(capturedPushes.length, 1, '302 redirect must not be followed')

  nextPushStatus = 410
  const goneRes = await env.http('POST', '/api/v1/push/test', { body: { subscriptionId: subId } })
  assert.equal(goneRes.status, 200)
  assert.equal(goneRes.body.failed, 1)
  const afterGone = await env.http('GET', '/api/v1/push/subscriptions')
  assert.equal(afterGone.body.subscriptions.length, 0, '410 Gone must auto-delete subscription')
  nextPushStatus = 201

  // 9. Unsubscribe by endpoint & purgePushDedupe
  const sub2 = await env.http('POST', '/api/v1/push/subscriptions', {
    body: { endpoint: `${mockPushUrl}/sub/2`, keys: { p256dh, auth } },
  })
  assert.equal(sub2.status, 201)
  const unsub = await env.http('POST', '/api/v1/push/unsubscribe', { body: { endpoint: `${mockPushUrl}/sub/2` } })
  assert.equal(unsub.status, 200)
  assert.equal(unsub.body.removed, true)

  const removedDedupe = await purgePushDedupe(env.db, Date.now() + 10 * 86_400_000)
  assert.ok(removedDedupe >= 1)
})
