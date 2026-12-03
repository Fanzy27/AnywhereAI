/**
 * Deep adversarial & edge-case tests for Backend VAPID Web Push:
 *  - VAPID key parsing/curve/mismatch validation, ES256 JWT aud (IPv6, custom port, trailing slash, invalid URLs), NaN ttl
 *  - RFC 8291 aes128gcm max encrypted body (<=4096B -> max 3993B plaintext), UTF-8 multi-byte / surrogate-pair / JSON-escape truncation
 *  - Invalid p256dh/auth base64url & off-curve P-256 point rejection at registration time
 *  - SSRF defenses: default loopback blocking (127.0.0.1, ::1, 0.0.0.0, ::ffff:127.0.0.1, decimal/hex/octal IPs, localhost, *.localhost),
 *    private RFC1918/link-local/CGNAT/ULA/NAT64/6to4 ranges, DNS resolution to private IP, embedded creds, redirects, non-HTTPS
 *  - Multi-device fanout, category filtering, expired dedupe re-acceptance, 404/410 cleanup vs 429/5xx preservation
 *  - Quiet hours: per-subscription quietOverride with onEnd=drop, kindAllowed re-check on flush, patchSubscription reconciliation,
 *    concurrent flushQuietQueue single-flight (zero duplicate delivery), stale (>24h) queued item expiry, init() recovery after failure
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  verify,
} from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared } from './helpers.ts'
import {
  createVapidAuthorization,
  generateVapidKeyPair,
  parseVapidKeyPair,
} from '../src/push/vapid.ts'
import {
  decodeSubscriptionKeys,
  encryptWebPushPayload,
} from '../src/push/encrypt.ts'
import {
  PushService,
  validatePushEndpoint,
  type WebPushPayload,
} from '../src/push/service.ts'

function decryptAes128Gcm(body: Buffer, uaEcdh: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16)
  const rs = body.readUInt32BE(16)
  assert.equal(rs, 4096)
  const idlen = body.readUInt8(20)
  assert.equal(idlen, 65)
  const asPub = body.subarray(21, 21 + idlen)
  const enc = body.subarray(21 + idlen)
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
  assert.equal(plain[plain.length - 1], 0x02)
  return plain.subarray(0, plain.length - 1)
}

function makeSubKeys() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const authSecret = randomBytes(16)
  return {
    ecdh,
    authSecret,
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: authSecret.toString('base64url'),
  }
}

function decodeJwt(authHeader: string): { header: any; claims: any; sig: Buffer; signingInput: string; key: string } {
  assert.ok(authHeader.startsWith('vapid '))
  const parts = Object.fromEntries(authHeader.slice(6).split(',').map((kv) => kv.trim().split('=', 2) as [string, string]))
  const [h, c, s] = parts['t']!.split('.')
  assert.ok(h && c && s)
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(c, 'base64url').toString('utf8')),
    sig: Buffer.from(s, 'base64url'),
    signingInput: `${h}.${c}`,
    key: parts['k']!,
  }
}

test('VAPID: keypair curve/mismatch validation and JWT aud/exp/sub edge cases (IPv6, custom port, trailing slash, invalid URLs)', () => {
  const kp1 = generateVapidKeyPair()
  const kp2 = generateVapidKeyPair()
  const parsed = parseVapidKeyPair(kp1.publicKey, kp1.privateKeyPkcs8Base64, 'mailto:ops@example.com')

  // Reject mismatched public/private key pairs
  assert.throws(
    () => parseVapidKeyPair(kp1.publicKey, kp2.privateKeyPkcs8Base64, 'mailto:ops@example.com'),
    /match|mismatch|correspond/i,
  )

  // Reject non-P-256 private key (e.g. P-384)
  const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  const p384Der = (p384.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64')
  assert.throws(
    () => parseVapidKeyPair(kp1.publicKey, p384Der, 'mailto:ops@example.com'),
    /P-256|prime256v1|curve|match/i,
  )

  // Reject non-base64url characters or off-curve zero point in publicKey
  const zeroPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString('base64url')
  assert.throws(() => parseVapidKeyPair(zeroPoint, kp1.privateKeyPkcs8Base64, 'mailto:ops@example.com'))
  assert.throws(() => parseVapidKeyPair(`${kp1.publicKey}!bad!`, kp1.privateKeyPkcs8Base64, 'mailto:ops@example.com'))

  // Valid endpoints: IPv6, custom port, default port normalization, trailing slash
  const cases: Array<[string, string]> = [
    ['https://[2001:db8::1]:8443/wpush/v2/abc/', 'https://[2001:db8::1]:8443'],
    ['https://[2001:db8::1]:443/push/', 'https://[2001:db8::1]'],
    ['https://fcm.googleapis.com:8443/fcm/send/xyz/', 'https://fcm.googleapis.com:8443'],
    ['https://updates.push.services.mozilla.com:443/wpush/v2/abc', 'https://updates.push.services.mozilla.com'],
  ]
  const pubBuf = Buffer.from(parsed.publicKey, 'base64url')
  const pubKeyObj = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: pubBuf.subarray(1, 33).toString('base64url'), y: pubBuf.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  })

  for (const [endpoint, expectedAud] of cases) {
    const auth = createVapidAuthorization({
      endpoint,
      subject: 'mailto:ops@example.com',
      publicKey: parsed.publicKey,
      privateKey: parsed.privateKey,
      nowMs: 1_700_000_000_000,
    })
    const jwt = decodeJwt(auth)
    assert.equal(jwt.header.alg, 'ES256')
    assert.equal(jwt.header.typ, 'JWT')
    assert.equal(jwt.claims.aud, expectedAud, `aud mismatch for ${endpoint}`)
    assert.equal(jwt.claims.sub, 'mailto:ops@example.com')
    assert.equal(jwt.claims.exp, 1_700_000_000 + 43_200)
    assert.equal(verify('sha256', Buffer.from(jwt.signingInput, 'ascii'), { key: pubKeyObj, dsaEncoding: 'ieee-p1363' }, jwt.sig), true)
  }

  // NaN / Infinity ttlSec must clamp safely instead of producing exp: null
  const authNanTtl = createVapidAuthorization({
    endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    subject: 'https://example.com',
    publicKey: parsed.publicKey,
    privateKey: parsed.privateKey,
    ttlSec: Number.NaN,
    nowMs: 1_700_000_000_000,
  })
  const jwtNan = decodeJwt(authNanTtl)
  assert.equal(typeof jwtNan.claims.exp, 'number')
  assert.equal(jwtNan.claims.exp, 1_700_000_000 + 43_200)

  // Invalid endpoint schemes / opaque origins / invalid subject must throw
  for (const badEndpoint of ['not-a-url', 'data:text/plain,hello', 'mailto:user@example.com', 'ftp://push.example.com/x']) {
    assert.throws(() => createVapidAuthorization({
      endpoint: badEndpoint,
      subject: 'mailto:ops@example.com',
      publicKey: parsed.publicKey,
      privateKey: parsed.privateKey,
    }), `expected error for endpoint ${badEndpoint}`)
  }
  assert.throws(() => createVapidAuthorization({
    endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    subject: 'not-a-valid-subject',
    publicKey: parsed.publicKey,
    privateKey: parsed.privateKey,
  }))
})

test('RFC 8291 encryption: 3993B plaintext limit (4096B total ciphertext), off-curve & malformed keys rejected', () => {
  const { ecdh, authSecret, p256dh, auth } = makeSubKeys()

  // Exact boundary: 3993 bytes plaintext => 86 header + 3993 + 1 delimiter + 16 tag = 4096 bytes total
  const maxPlain = Buffer.alloc(3993, 0x61)
  const encMax = encryptWebPushPayload(maxPlain, p256dh, auth)
  assert.equal(encMax.length, 4096, 'max RFC 8291 encrypted payload must be exactly 4096 bytes')
  assert.deepEqual(decryptAes128Gcm(encMax, ecdh, authSecret), maxPlain)

  // 3994 bytes plaintext would exceed 4096-byte push service ceiling and MUST be rejected
  const overPlain = Buffer.alloc(3994, 0x61)
  assert.throws(
    () => encryptWebPushPayload(overPlain, p256dh, auth),
    /too large/i,
    '3994-byte plaintext exceeds 4096-byte RFC 8291 ciphertext ceiling',
  )

  // Off-curve P-256 point (0x04 + 64 zero bytes) must be rejected at decodeSubscriptionKeys time
  const offCurve = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString('base64url')
  assert.throws(() => decodeSubscriptionKeys(offCurve, auth), /curve|point|p256dh/i)

  // Non-base64url characters must be rejected (Buffer.from silently strips garbage otherwise)
  assert.throws(() => decodeSubscriptionKeys(`${p256dh}***`, auth), /base64url|p256dh/i)
  assert.throws(() => decodeSubscriptionKeys(p256dh, `${auth}***`), /base64url|auth/i)
  // Short auth (<16B) rejected
  assert.throws(() => decodeSubscriptionKeys(p256dh, randomBytes(15).toString('base64url')))
})

test('SSRF defenses: validatePushEndpoint blocks loopback, private RFC1918, link-local, CGNAT, IPv6 mapped/ULA, decimal/hex/octal IPs, creds, non-HTTPS', () => {
  const blockedUrls = [
    // Non-HTTPS schemes
    'http://fcm.googleapis.com/fcm/send/abc',
    'ftp://push.example.com/sub',
    'file:///etc/passwd',
    'javascript:alert(1)',
    // Loopback (blocked by default without allowLoopback)
    'http://127.0.0.1:8080/sub',
    'https://127.0.0.1/sub',
    'https://127.0.0.2/sub',
    'https://127.255.255.254/sub',
    'http://localhost:8080/sub',
    'https://localhost/sub',
    'https://sub.localhost/sub',
    'https://localhost./sub',
    'http://[::1]:8080/sub',
    'https://[::1]/sub',
    'https://[0:0:0:0:0:0:0:1]/sub',
    'https://0.0.0.0/sub',
    'https://[::]/sub',
    // IPv4-mapped / encapsulated IPv6
    'https://[::ffff:127.0.0.1]/sub',
    'https://[::ffff:7f00:1]/sub',
    'https://[::ffff:169.254.169.254]/sub',
    'https://[::ffff:10.0.0.1]/sub',
    'https://[64:ff9b::127.0.0.1]/sub',
    'https://[2002:7f00:0001::]/sub',
    // Decimal / hex / octal / shorthand IP encodings
    'https://2130706433/sub',
    'https://0x7f000001/sub',
    'https://0177.0.0.1/sub',
    'https://0/sub',
    // RFC 1918 / link-local / cloud metadata / CGNAT / ULA / IPv6 link-local / multicast
    'https://10.0.0.1/sub',
    'https://172.16.0.1/sub',
    'https://172.31.255.255/sub',
    'https://192.168.1.1/sub',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.0.1/sub',
    'https://100.127.255.254/sub',
    'https://224.0.0.1/sub',
    'https://[fc00::1]/sub',
    'https://[fd12:3456:789a::1]/sub',
    'https://[fe80::1]/sub',
    'https://[ff02::1]/sub',
    // Embedded credentials
    'https://user:pass@fcm.googleapis.com/fcm/send/abc',
    'https://user@fcm.googleapis.com/fcm/send/abc',
  ]

  for (const url of blockedUrls) {
    assert.throws(
      () => validatePushEndpoint(url),
      (err: any) => err?.code === 'E_VALIDATION',
      `expected E_VALIDATION for blocked SSRF URL: ${url}`,
    )
  }

  // Legitimate public HTTPS push endpoints must pass
  for (const okUrl of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QAbc123',
    'https://[2606:4700:4700::1111]:8443/push',
  ]) {
    const parsed = validatePushEndpoint(okUrl)
    assert.equal(parsed.protocol, 'https:')
  }

  // Even with allowLoopback: true, private non-loopback & credentials & non-loopback http remain blocked
  assert.equal(validatePushEndpoint('http://127.0.0.1:9999/sub', { allowLoopback: true }).hostname, '127.0.0.1')
  assert.equal(validatePushEndpoint('http://[::1]:9999/sub', { allowLoopback: true }).hostname, '[::1]')
  assert.throws(() => validatePushEndpoint('https://169.254.169.254/sub', { allowLoopback: true }))
  assert.throws(() => validatePushEndpoint('https://10.0.0.1/sub', { allowLoopback: true }))
  assert.throws(() => validatePushEndpoint('https://[::ffff:127.0.0.1]/sub', { allowLoopback: true }))
  assert.throws(() => validatePushEndpoint('http://fcm.googleapis.com/sub', { allowLoopback: true }))
  assert.throws(() => validatePushEndpoint('http://user:pass@127.0.0.1:9999/sub', { allowLoopback: true }))
})

test('PushService E2E: DNS-rebinding SSRF guard, multi-device fanout, UTF-8/surrogate/escape payload bounding, 404/410 vs 429/5xx, expired dedupe, quiet-hours races & overrides', async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-push-adv-')))
  const capturedByPath = new Map<string, Array<{ body: Buffer; headers: Record<string, string | string[] | undefined> }>>()
  const statusByPath = new Map<string, number>()
  const delayByPath = new Map<string, number>()

  const mockServer = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const p = req.url || '/'
      const list = capturedByPath.get(p) ?? []
      list.push({ body: Buffer.concat(chunks), headers: req.headers })
      capturedByPath.set(p, list)
      const finish = () => {
        const st = statusByPath.get(p) ?? 201
        res.statusCode = st
        if (st >= 300 && st < 400) res.setHeader('Location', 'https://fcm.googleapis.com/redir')
        res.end(st >= 400 ? 'err' : 'ok')
      }
      const d = delayByPath.get(p) ?? 0
      if (d > 0) setTimeout(finish, d)
      else finish()
    })
  })
  await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', () => r()))
  const mockUrl = `http://127.0.0.1:${String((mockServer.address() as { port: number }).port)}`

  let clock = Date.parse('2026-12-01T14:00:00+08:00')
  const prevAllow = process.env['AA_PUSH_ALLOW_LOOPBACK']
  delete process.env['AA_PUSH_ALLOW_LOOPBACK']
  const env = await makeEnv({ AA_DATA_DIR: tmpDir }, { chiefNow: () => clock })

  try {
    // 1. Default production PushService MUST reject loopback endpoints via REST API!
    const k0 = makeSubKeys()
    const rejLoopback = await env.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: `${mockUrl}/blocked`, keys: { p256dh: k0.p256dh, auth: k0.auth } },
    })
    assert.equal(rejLoopback.status, 400, 'default PushService must block http://127.0.0.1 SSRF')

    const rejPrivateHttps = await env.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: 'https://169.254.169.254/latest/meta-data/', keys: { p256dh: k0.p256dh, auth: k0.auth } },
    })
    assert.equal(rejPrivateHttps.status, 400, 'default PushService must block https://169.254.169.254 SSRF')

    // Reject off-curve p256dh at registration time
    const offCurve = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString('base64url')
    const rejCurve = await env.http('POST', '/api/v1/push/subscriptions', {
      body: { endpoint: 'https://fcm.googleapis.com/fcm/send/curve', keys: { p256dh: offCurve, auth: k0.auth } },
    })
    assert.equal(rejCurve.status, 400, 'off-curve p256dh must be rejected with 400 at registration')

    // 2. DNS-rebinding SSRF guard on sendOne: domain passes URL syntax check, but resolves to 127.0.0.1 -> MUST be blocked before fetch!
    let fetchCalledForRebind = false
    const rebindPush = new PushService({
      db: env.db,
      log: env.hub.log,
      cfg: env.cfg,
      now: () => clock,
      allowLoopback: false,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: (async () => {
        fetchCalledForRebind = true
        return new Response('ok', { status: 201 })
      }) as typeof fetch,
    })
    const rebindSub = await rebindPush.upsertSubscription({
      endpoint: 'https://rebind.push.example.com/sub/1',
      keys: { p256dh: k0.p256dh, auth: k0.auth },
    })
    const rebindRes = await rebindPush.testPush(rebindSub.id)
    assert.equal(rebindRes.sent, 0)
    assert.equal(rebindRes.failed, 1)
    assert.equal(fetchCalledForRebind, false, 'fetch must NEVER be called when DNS resolves to private/loopback IP')
    await rebindPush.deleteSubscription(rebindSub.id)

    // 3. init() recovers after transient DB failure (does not permanently cache rejected promise)
    let failOnce = true
    const flakyDb = {
      query: async (...args: any[]) => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient db blip')
        }
        return (env.db as any).query(...args)
      },
    } as any
    const flakyPush = new PushService({ db: flakyDb, log: env.hub.log, cfg: env.cfg, now: () => clock })
    await assert.rejects(() => flakyPush.publicKey(), /transient db blip/)
    const recoveredKey = await flakyPush.publicKey()
    assert.equal(Buffer.from(recoveredKey, 'base64url').length, 65, 'init() must retry after failure instead of caching rejection')

    // 4. Multi-device fanout + 404/410 cleanup vs 429/503 preservation + pathological UTF-8/surrogate/JSON-escape payload
    const push = new PushService({
      db: env.db,
      log: env.hub.log,
      cfg: env.cfg,
      proactivity: env.hub.proactivity,
      now: () => clock,
      allowLoopback: true,
    })
    const d1 = makeSubKeys()
    const d2 = makeSubKeys()
    const d3 = makeSubKeys()
    const d4 = makeSubKeys()
    const s1 = await push.upsertSubscription({ endpoint: `${mockUrl}/dev1`, keys: { p256dh: d1.p256dh, auth: d1.auth }, kinds: { notice: true, proposal: true } })
    const s2 = await push.upsertSubscription({ endpoint: `${mockUrl}/dev2`, keys: { p256dh: d2.p256dh, auth: d2.auth }, kinds: { notice: false, proposal: true } })
    const s3 = await push.upsertSubscription({ endpoint: `${mockUrl}/dev3`, keys: { p256dh: d3.p256dh, auth: d3.auth } })
    const s4 = await push.upsertSubscription({ endpoint: `${mockUrl}/dev4`, keys: { p256dh: d4.p256dh, auth: d4.auth } })

    statusByPath.set('/dev1', 201)
    statusByPath.set('/dev2', 201)
    statusByPath.set('/dev3', 404) // 404 Not Found -> must auto-delete
    statusByPath.set('/dev4', 429) // 429 Too Many Requests -> must preserve with failureCount=1

    // Pathological payload: emojis (surrogate pairs) + control chars (\u0000 => 6 bytes in JSON!) across title/body/url/tag
    const emojiTitle = '🚀'.repeat(80) // 160 UTF-16 code units; naive slice(0, 120) or odd slice can split surrogate pair
    const controlBody = '\u0000\u0001"中🚀'.repeat(400) // expands massively in JSON!
    const controlUrl = '#/docs/' + '\u0000'.repeat(600)
    const controlTag = 'tag-' + '\u0000'.repeat(100)
    const bigPayload: WebPushPayload = {
      title: emojiTitle,
      body: controlBody,
      kind: 'notice',
      tag: controlTag,
      url: controlUrl,
      priority: 70,
      ts: clock,
    }
    const fanRes = await push.dispatch({ payload: bigPayload, dedupeKey: 'adv-fanout-1' })
    // dev2 filtered out (notice: false), dev1 succeeded, dev3 got 404 (deleted), dev4 got 429 (preserved)
    assert.equal(fanRes.sent, 1)
    assert.equal(fanRes.failed, 2)
    assert.equal((capturedByPath.get('/dev2') ?? []).length, 0, 'dev2 disabled notice kind')

    // Encrypted body for dev1 must be <= 4096 bytes and cleanly decrypt to valid JSON with NO lone surrogates
    const dev1Cap = capturedByPath.get('/dev1')![0]!
    assert.ok(dev1Cap.body.length <= 4096, `encrypted body ${dev1Cap.body.length} exceeded 4096 bytes`)
    const dev1Plain = JSON.parse(decryptAes128Gcm(dev1Cap.body, d1.ecdh, d1.authSecret).toString('utf8'))
    assert.equal(dev1Plain.kind, 'notice')
    assert.ok(!/[\uD800-\uDFFF]/.test(dev1Plain.title.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), 'title must not contain broken lone surrogates')
    assert.ok(!/[\uD800-\uDFFF]/.test(dev1Plain.body.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), 'body must not contain broken lone surrogates')

    // Verify 404 deleted s3 while 429 preserved s4 (and 503 also preserves)
    let subs = await push.listSubscriptions()
    assert.equal(subs.some((s) => s.id === s3.id), false, '404 Not Found must auto-delete subscription')
    const s4After429 = subs.find((s) => s.id === s4.id)
    assert.ok(s4After429, '429 transient error must preserve subscription')
    assert.equal(s4After429!.failureCount, 1)

    statusByPath.set('/dev4', 503)
    await push.testPush(s4.id)
    subs = await push.listSubscriptions()
    const s4After503 = subs.find((s) => s.id === s4.id)
    assert.ok(s4After503, '503 transient error must preserve subscription')
    assert.equal(s4After503!.failureCount, 2)

    // Clean up s2 and s4 before quiet-hours tests
    await push.deleteSubscription(s2.id)
    await push.deleteSubscription(s4.id)

    // 5. Expired dedupeKey must allow re-delivery even if purgePushDedupe has not run yet
    const dedupeFirst = await push.dispatch({
      payload: { title: 'D1', body: 'first', kind: 'notice', tag: 'd1', url: '#/today', priority: 70, ts: clock },
      dedupeKey: 'adv-expiring-key',
    })
    assert.equal(dedupeFirst.sent, 1)
    const dedupeDup = await push.dispatch({
      payload: { title: 'D1', body: 'dup', kind: 'notice', tag: 'd1', url: '#/today', priority: 70, ts: clock },
      dedupeKey: 'adv-expiring-key',
    })
    assert.equal(dedupeDup.sent, 0)
    // Advance clock past 7-day DEDUPE_TTL_MS without calling purgePushDedupe
    clock += 8 * 86_400_000
    const dedupeAfterExpiry = await push.dispatch({
      payload: { title: 'D1', body: 'after-expiry', kind: 'notice', tag: 'd1', url: '#/today', priority: 70, ts: clock },
      dedupeKey: 'adv-expiring-key',
    })
    assert.equal(dedupeAfterExpiry.sent, 1, 'expired push_dedupe key must not permanently suppress future delivery')

    // 6. Quiet hours: concurrent flushQuietQueue MUST NOT double-deliver when endpoint is slow!
    clock = Date.parse('2026-12-10T23:15:00+08:00')
    await env.hub.proactivity!.update({
      quietHours: { enabled: true, start: '23:00', end: '07:30', timezone: 'Asia/Shanghai', onEnd: 'digest', categories: { reports: true, proactive: true, approval: false, urgent: false } },
    })
    capturedByPath.set('/dev1', [])
    const qQueued = await push.dispatch({
      payload: { title: 'Queued slow flush', body: 'body', kind: 'notice', tag: 'slow-1', url: '#/today', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
    })
    assert.equal(qQueued.queued, 1)

    // Move to 07:30, make /dev1 respond slowly (120ms), fire two concurrent flushQuietQueue() calls!
    clock = Date.parse('2026-12-11T07:30:00+08:00')
    delayByPath.set('/dev1', 120)
    const [f1, f2] = await Promise.all([push.flushQuietQueue(clock), push.flushQuietQueue(clock)])
    delayByPath.set('/dev1', 0)
    assert.equal(f1.sent + f2.sent, 1, 'concurrent flushQuietQueue must send exactly ONCE (no duplicate delivery)')
    assert.equal((capturedByPath.get('/dev1') ?? []).length, 1)

    // 7. Quiet hours: stale queued items (>24h old) must be dropped as stale instead of delivered days later
    clock = Date.parse('2026-12-11T23:10:00+08:00')
    capturedByPath.set('/dev1', [])
    await push.dispatch({
      payload: { title: 'Ancient notice', body: 'old', kind: 'notice', tag: 'old-1', url: '#/today', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
    })
    // Advance 3 days later (outside quiet hours)
    clock = Date.parse('2026-12-15T10:00:00+08:00')
    const staleRes = await push.flushQuietQueue(clock)
    assert.equal(staleRes.sent, 0, 'stale queued push older than 24h must not be sent')
    assert.equal(staleRes.dropped, 1)
    assert.equal((capturedByPath.get('/dev1') ?? []).length, 0)

    // 8. Quiet hours: subscription quietOverride with global quietHours.enabled=false and onEnd='drop' MUST still drop!
    clock = Date.parse('2026-12-15T23:10:00+08:00')
    await env.hub.proactivity!.update({
      quietHours: { enabled: false, start: '23:00', end: '07:30', timezone: 'Asia/Shanghai', onEnd: 'drop' },
    })
    await push.patchSubscription(s1.id, { quietOverride: { enabled: true, quietStart: '22:00', quietEnd: '08:00' } })
    capturedByPath.set('/dev1', [])
    const qOv = await push.dispatch({
      payload: { title: 'Override drop test', body: 'should drop', kind: 'notice', tag: 'ov-1', url: '#/today', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
    })
    assert.equal(qOv.queued, 1, 'subscription quietOverride must queue even when global quietHours is off')
    clock = Date.parse('2026-12-16T08:00:00+08:00')
    const ovFlush = await push.flushQuietQueue(clock)
    assert.equal(ovFlush.sent, 0, 'quietOverride window with onEnd=drop must drop instead of sending')
    assert.equal(ovFlush.dropped, 1)
    assert.equal((capturedByPath.get('/dev1') ?? []).length, 0)

    // 9. Quiet hours: disabling a kind on subscription before flush must drop queued item for that kind
    clock = Date.parse('2026-12-16T23:10:00+08:00')
    await env.hub.proactivity!.update({
      quietHours: { enabled: true, start: '23:00', end: '07:30', timezone: 'Asia/Shanghai', onEnd: 'digest' },
    })
    await push.patchSubscription(s1.id, { quietOverride: null, kinds: { notice: true } })
    capturedByPath.set('/dev1', [])
    const qKind = await push.dispatch({
      payload: { title: 'Will be muted', body: 'muted', kind: 'notice', tag: 'mute-1', url: '#/today', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
    })
    assert.equal(qKind.queued, 1)
    // User disables 'notice' before quiet hours end
    await push.patchSubscription(s1.id, { kinds: { notice: false } })
    clock = Date.parse('2026-12-17T07:30:00+08:00')
    const mutedFlush = await push.flushQuietQueue(clock)
    assert.equal(mutedFlush.sent, 0, 'queued push whose kind was disabled before flush must be dropped')
    assert.equal(mutedFlush.dropped, 1)
    assert.equal((capturedByPath.get('/dev1') ?? []).length, 0)

    // 10. Quiet hours: patching quietOverride to disabled mid-window reconciles queue so item becomes due immediately
    clock = Date.parse('2026-12-17T23:10:00+08:00')
    await push.patchSubscription(s1.id, { kinds: { notice: true }, quietOverride: null })
    capturedByPath.set('/dev1', [])
    const qRec = await push.dispatch({
      payload: { title: 'Reconcile override', body: 'now', kind: 'notice', tag: 'rec-1', url: '#/today', priority: 68, ts: clock },
      sourceKind: 'report_handoff',
    })
    assert.equal(qRec.queued, 1)
    // Disable quiet hours on this subscription via quietOverride -> should reconcile immediately!
    await push.patchSubscription(s1.id, { quietOverride: { enabled: false } })
    const recFlush = await push.flushQuietQueue(clock)
    assert.equal(recFlush.sent, 1, 'disabling quietOverride mid-window must reconcile queued rows immediately')
    assert.equal((capturedByPath.get('/dev1') ?? []).length, 1)
  } finally {
    if (prevAllow === undefined) delete process.env['AA_PUSH_ALLOW_LOOPBACK']
    else process.env['AA_PUSH_ALLOW_LOOPBACK'] = prevAllow
    await env.close()
    await stopShared()
    await new Promise<void>((r) => mockServer.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
