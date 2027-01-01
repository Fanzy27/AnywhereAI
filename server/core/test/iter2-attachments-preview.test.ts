import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import { attachmentBlobPath, purgeExpiredAttachments, resolveAttachmentMime } from '../src/attachments/store.ts'

let tmpDir: string
let env: Env

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-att-test-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir, AA_RAW_RETENTION_DAYS: '1' })
})

after(async () => {
  await env.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('Attachments: upload, SHA-256 dedupe, MIME/size validation, auth (client+device), deliver pinning, and GC', async () => {
  const clientRead = await env.pairDevice('att-cread', 'client', 'read')
  const clientWrite = await env.pairDevice('att-cwrite', 'client', 'write')
  const devPair = await env.pairDevice('att-dev', 'device')

  // CORS preflight allows x-attachment-* headers
  const pre = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Headers': 'authorization,content-type,x-attachment-name,x-attachment-kind,x-session-id' },
  })
  assert.equal(pre.status, 204)
  const allowHeaders = pre.headers.get('access-control-allow-headers') ?? ''
  assert.match(allowHeaders, /x-attachment-name/i)
  assert.match(allowHeaders, /x-attachment-kind/i)
  assert.match(allowHeaders, /x-session-id/i)

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const pngSha = createHash('sha256').update(pngBytes).digest('hex')

  // Read-scoped client cannot upload
  const forbidden = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientRead.token}`, 'content-type': 'image/png', 'x-attachment-name': 'x.png' },
    body: pngBytes,
  })
  assert.equal(forbidden.status, 403)

  // Empty body rejected (400) with structured details
  const emptyRes = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'image/png', 'x-attachment-name': 'empty.png' },
    body: Buffer.alloc(0),
  })
  assert.equal(emptyRes.status, 400)
  const emptyJson = (await emptyRes.json()) as { error: any }
  assert.equal(emptyJson.error?.code, 'E_VALIDATION')
  assert.equal(emptyJson.error?.details?.reason, 'empty_body')

  // Invalid header validation returns structured details
  const badKindRes = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'image/png', 'x-attachment-kind': 'video' },
    body: pngBytes,
  })
  assert.equal(badKindRes.status, 400)
  assert.equal(((await badKindRes.json()) as { error: any }).error?.details?.reason, 'invalid_kind')

  const badSidRes = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'image/png', 'x-session-id': 'a'.repeat(250) },
    body: pngBytes,
  })
  assert.equal(badSidRes.status, 400)
  assert.equal(((await badSidRes.json()) as { error: any }).error?.details?.reason, 'invalid_session_id')

  // Dangerous MIME types rejected (400) even with benign filename
  for (const badMime of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
    const bad = await fetch(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': badMime, 'x-attachment-name': 'safe.txt' },
      body: Buffer.from('<svg/>'),
    })
    assert.equal(bad.status, 400, `expected 400 for ${badMime}`)
    const body = (await bad.json()) as { error: any }
    assert.equal(body.error?.code, 'E_VALIDATION')
    assert.equal(body.error?.details?.mime, badMime)
    assert.equal(body.error?.details?.reason, 'blocked_mime')
  }

  // Unsupported MIME returns structured details
  const unsupportedRes = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'application/x-unknown-vendor-test', 'x-attachment-name': 'weird.zzz' },
    body: Buffer.from('ZZ'),
  })
  assert.equal(unsupportedRes.status, 400)
  const unsupportedBody = (await unsupportedRes.json()) as { error: any }
  assert.equal(unsupportedBody.error?.code, 'E_VALIDATION')
  assert.equal(unsupportedBody.error?.details?.mime, 'application/x-unknown-vendor-test')
  assert.equal(unsupportedBody.error?.details?.reason, 'unsupported_mime')

  // Upload > 100 MiB rejected (413) upfront via Content-Length without buffering 100 MiB in RAM
  const overMaxLength = 100 * 1024 * 1024 + 1
  const bigRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    let settled = false
    let gotResponse = false
    let req: ReturnType<typeof httpRequest>
    const done = (val: { status: number; body: any }) => {
      if (!settled) { settled = true; req?.destroy(); resolve(val) }
    }
    const fail = (err: unknown) => {
      if (!settled) { settled = true; req?.destroy(); reject(err) }
    }
    req = httpRequest(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientWrite.token}`,
        'content-type': 'application/x-apple-diskimage',
        'x-attachment-name': 'oversized.dmg',
        'content-length': String(overMaxLength),
      },
    }, (res) => {
      gotResponse = true
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('error', fail)
      const finish = () => {
        let parsed: any = null
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* ignore */ }
        done({ status: res.statusCode ?? 0, body: parsed })
      }
      res.on('end', finish)
      res.on('close', () => {
        if (!settled && chunks.length > 0) finish()
      })
    })
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (gotResponse && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return
      fail(err)
    })
    req.flushHeaders()
  })
  assert.equal(bigRes.status, 413)
  assert.equal(bigRes.body?.error?.code, 'E_PAYLOAD_TOO_LARGE')
  assert.equal(bigRes.body?.error?.details?.maxBytes, 104_857_600)
  assert.equal(bigRes.body?.error?.details?.sizeBytes, overMaxLength)
  assert.equal(bigRes.body?.error?.details?.reason, 'exceeds_max_bytes')

  // Upload PNG + duplicate PNG (SHA-256 deduplicated on disk)
  const up1 = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/png',
      'x-attachment-name': encodeURIComponent('屏幕截图 1.png'),
      'x-attachment-kind': 'image',
    },
    body: pngBytes,
  })
  assert.equal(up1.status, 201)
  const att1 = ((await up1.json()) as { attachment: any }).attachment
  assert.equal(att1.sha256, pngSha)
  assert.equal(att1.name, '屏幕截图 1.png')
  assert.equal(att1.kind, 'image')
  assert.equal(att1.mediaType, 'image/png')
  assert.equal(att1.size, pngBytes.length)
  assert.equal(att1.ref, `/api/v1/attachments/${att1.id}`)
  const blobFile = attachmentBlobPath(join(tmpDir, 'attachments'), pngSha)
  assert.equal(existsSync(blobFile), true)

  const up2 = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/png',
      'x-attachment-name': 'copy.png',
    },
    body: pngBytes,
  })
  assert.equal(up2.status, 201)
  const att2 = ((await up2.json()) as { attachment: any }).attachment
  assert.notEqual(att2.id, att1.id)
  assert.equal(att2.sha256, pngSha)

  // Upload JSON file (verifies encapsulated plugin bypasses Fastify JSON parser)
  const jsonBytes = Buffer.from('{"hello":"world"}', 'utf8')
  const upJson = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'application/json',
      'x-attachment-name': 'data.json',
      'x-attachment-kind': 'file',
    },
    body: jsonBytes,
  })
  assert.equal(upJson.status, 201)
  const attJson = ((await upJson.json()) as { attachment: any }).attachment
  assert.equal(attJson.mediaType, 'application/json')

  // Unauthenticated GET rejected (401)
  const unauthGet = await fetch(`${env.base}${att1.ref}`)
  assert.equal(unauthGet.status, 401)

  // Both client and device tokens can download
  const getClient = await fetch(`${env.base}${att1.ref}`, { headers: { authorization: `Bearer ${clientRead.token}` } })
  assert.equal(getClient.status, 200)
  assert.equal(getClient.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(getClient.headers.get('content-security-policy'), "default-src 'none'")
  assert.equal(getClient.headers.get('content-disposition'), 'inline')
  assert.deepEqual(Buffer.from(await getClient.arrayBuffer()), pngBytes)

  const getDevice = await fetch(`${env.base}${attJson.ref}`, { headers: { authorization: `Bearer ${devPair.token}` } })
  assert.equal(getDevice.status, 200)
  assert.match(getDevice.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.deepEqual(Buffer.from(await getDevice.arrayBuffer()), jsonBytes)

  // Conditional ETag -> 304
  const notMod = await fetch(`${env.base}${att1.ref}`, {
    headers: { authorization: `Bearer ${devPair.token}`, 'if-none-match': `"${pngSha}"` },
  })
  assert.equal(notMod.status, 304)

  // Message delivery: empty text allowed when attachments non-empty; empty text with no attachments rejected
  const dev = new TestDevice(env, devPair.token, 'att-dev')
  const deliveredToDevice: any[] = []
  dev.handlers.set('node.session.send', (p) => {
    deliveredToDevice.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  await dev.connect()
  try {
    await dev.upsertSession('ses-att-1')

    const emptyMsg = await env.http('POST', '/api/v1/sessions/ses-att-1/messages', {
      body: { text: '   ', when: 'now' },
    })
    assert.equal(emptyMsg.status, 400)

    const missingRef = await env.http('POST', '/api/v1/sessions/ses-att-1/messages', {
      body: {
        text: '',
        attachments: [{ id: 'att_missing', name: 'x.png', kind: 'image', ref: '/api/v1/attachments/att_missing' }],
      },
    })
    assert.equal(missingRef.status, 404)

    const badRef = await env.http('POST', '/api/v1/sessions/ses-att-1/messages', {
      body: {
        text: '',
        attachments: [{ id: 'att_ext', name: 'x.png', kind: 'image', ref: 'https://evil.example.com/a' }],
      },
    })
    assert.equal(badRef.status, 400)

    const sendOk = await env.http('POST', '/api/v1/sessions/ses-att-1/messages', {
      body: {
        text: '',
        clientMessageId: 'cm-att-1',
        attachments: [{ id: att1.id, name: att1.name, kind: att1.kind, mediaType: att1.mediaType, size: att1.size, ref: att1.ref }],
      },
    })
    assert.equal(sendOk.status, 202, JSON.stringify(sendOk.body))
    assert.equal(deliveredToDevice.length, 1)
    assert.equal(deliveredToDevice[0].attachments[0].ref, att1.ref)

    // Delivered attachment binds session_id and obeys the unified 3-day retention policy (no hidden permanent exemption)
    const row1 = (await env.db.query<{ created_at: string | number; expires_at: string | number | null; session_id: string | null }>(
      `SELECT created_at, expires_at, session_id FROM attachments WHERE id=$1`,
      [att1.id],
    )).rows[0]
    assert.equal(Number(row1?.expires_at), Number(row1?.created_at) + 3 * 86_400_000)
    assert.equal(row1?.session_id, 'ses-att-1')

    // Appending user_message preserves mediaType & ref in snapshot
    await dev.append('ses-att-1', [ev('ses-att-1', 'user_message', 1, {
      input: '',
      inputId: randomUUID(),
      evidence: 'acknowledged',
      attachments: [{ id: att1.id, name: att1.name, kind: att1.kind, mediaType: att1.mediaType, size: att1.size, ref: att1.ref }],
    })])
    const snap = await env.http('GET', '/api/v1/sessions/ses-att-1/snapshot')
    assert.equal(snap.status, 200)
    assert.equal(snap.body.events[0].attachments[0].mediaType, 'image/png')
    assert.equal(snap.body.events[0].attachments[0].ref, att1.ref)
  } finally {
    dev.close()
  }

  // GC with shared sha256: age att2 & attJson past 3 days while att1 stays fresh -> att2 & attJson deleted, shared blob KEPT for live att1
  const oldTs = Date.now() - 4 * 86_400_000
  await env.db.query(`UPDATE attachments SET created_at = $1, expires_at = $2 WHERE id = ANY($3::text[])`, [
    oldTs,
    oldTs + 3 * 86_400_000,
    [att2.id, attJson.id],
  ])
  const purged = await purgeExpiredAttachments(env.db, tmpDir, Date.now())
  assert.equal(purged, 2)
  assert.equal(existsSync(blobFile), true, 'shared sha256 blob kept while live att1 still references it')
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), attJson.sha256)), false, 'unreferenced blob must be unlinked')

  // Once att1 itself exceeds the 3-day unified retention window, it is purged too and its blob is unlinked
  const purgedAtt1 = await purgeExpiredAttachments(env.db, tmpDir, Date.now() + 4 * 86_400_000)
  assert.equal(purgedAtt1, 1)
  assert.equal(existsSync(blobFile), false, 'shared blob unlinked once all referencing attachments expire')
})

test('Attachments retention policy: default 3 days, forever disables cleanup, switching back purges expired immediately, and historical NULL rows obey policy', async () => {
  const clientRead = await env.pairDevice('ret-read', 'client', 'read')
  const clientWrite = await env.pairDevice('ret-write', 'client', 'write')

  // 1. Default policy is 3 days
  const initial = await env.http('GET', '/api/v1/attachments/settings', { token: clientRead.token })
  assert.equal(initial.status, 200, JSON.stringify(initial.body))
  assert.equal(initial.body.settings.retentionDays, 3)
  assert.equal(initial.body.settings.defaultDays, 3)

  // Read-only client cannot mutate retention settings; invalid values rejected with 400
  const roPatch = await env.http('PATCH', '/api/v1/attachments/settings', { token: clientRead.token, body: { retentionDays: 7 } })
  assert.equal(roPatch.status, 403)
  for (const bad of [0, -2, 3651, 1.5, '7']) {
    const badRes = await env.http('PATCH', '/api/v1/attachments/settings', { token: clientWrite.token, body: { retentionDays: bad } })
    assert.equal(badRes.status, 400, `expected 400 for retentionDays=${String(bad)}`)
  }

  // 2. Upload two attachments: make one historical/expired (4 days old, simulating legacy pinned expires_at = NULL) and one fresh
  const uploadOne = async (name: string, payload: string) => {
    const res = await fetch(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'application/octet-stream', 'x-attachment-name': name },
      body: Buffer.from(payload, 'utf8'),
    })
    assert.equal(res.status, 201)
    return ((await res.json()) as { attachment: any }).attachment
  }
  const expiredAtt = await uploadOne('legacy-pinned.dmg', 'legacy-pinned-payload-' + randomUUID())
  const freshAtt = await uploadOne('fresh.dmg', 'fresh-payload-' + randomUUID())
  const fourDaysAgo = Date.now() - 4 * 86_400_000
  await env.db.query(`UPDATE attachments SET created_at = $1, expires_at = NULL WHERE id = $2`, [fourDaysAgo, expiredAtt.id])

  // Under default 3-day policy, purgeExpiredAttachments removes the 4-day-old historical row even if expires_at was NULL
  const purgedDefault = await purgeExpiredAttachments(env.db, tmpDir, Date.now())
  assert.equal(purgedDefault, 1)
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), expiredAtt.sha256)), false)
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), freshAtt.sha256)), true)

  // Expired attachment GET returns 404 with reason='attachment_not_found'
  const goneRes = await fetch(`${env.base}${expiredAtt.ref}`, { headers: { authorization: `Bearer ${clientRead.token}` } })
  assert.equal(goneRes.status, 404)
  const goneBody = (await goneRes.json()) as { error: any }
  assert.equal(goneBody.error?.code, 'E_NOT_FOUND')
  assert.equal(goneBody.error?.details?.reason, 'attachment_not_found')

  // 3. Switch to keep forever (retentionDays: null) -> nothing is purged even years later
  const toForever = await env.http('PATCH', '/api/v1/attachments/settings', {
    token: clientWrite.token,
    body: { retentionDays: null },
  })
  assert.equal(toForever.status, 200, JSON.stringify(toForever.body))
  assert.equal(toForever.body.settings.retentionDays, null)
  assert.equal(toForever.body.purged, 0)

  const foreverAtt = await uploadOne('keep-me.dmg', 'forever-payload-' + randomUUID())
  const tenDaysAgo = Date.now() - 10 * 86_400_000
  await env.db.query(`UPDATE attachments SET created_at = $1 WHERE id = $2`, [tenDaysAgo, foreverAtt.id])
  const purgedWhileForever = await purgeExpiredAttachments(env.db, tmpDir, Date.now() + 365 * 86_400_000)
  assert.equal(purgedWhileForever, 0)
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), foreverAtt.sha256)), true)

  // 4. Switch from forever back to short-term (3 days) -> 10-day-old attachment is IMMEDIATELY purged, fresh stays!
  const backToShort = await env.http('PATCH', '/api/v1/attachments/settings', {
    token: clientWrite.token,
    body: { retentionDays: 3 },
  })
  assert.equal(backToShort.status, 200, JSON.stringify(backToShort.body))
  assert.equal(backToShort.body.settings.retentionDays, 3)
  assert.equal(backToShort.body.purged, 1)
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), foreverAtt.sha256)), false)
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), freshAtt.sha256)), true)

  // 5. Custom duration (e.g. 7 days) persists in DB across new queries
  const custom7 = await env.http('PATCH', '/api/v1/attachments/settings', {
    token: clientWrite.token,
    body: { retentionDays: 7 },
  })
  assert.equal(custom7.status, 200)
  assert.equal(custom7.body.settings.retentionDays, 7)
  const persisted = await env.http('GET', '/api/v1/attachments/settings', { token: clientRead.token })
  assert.equal(persisted.body.settings.retentionDays, 7)

  // Restore default 3 days for any subsequent tests sharing env
  await env.http('PATCH', '/api/v1/attachments/settings', { token: clientWrite.token, body: { retentionDays: 3 } })
})

test('Attachments: expanded MIME allowlist, .ts video/mp2t fallback, and strict attachment-disposition for non-raster/html filenames', async () => {
  const clientWrite = await env.pairDevice('att-mime-write', 'client', 'write')
  const clientRead = await env.pairDevice('att-mime-read', 'client', 'read')

  const cases: { name: string; contentType?: string; expectedMime: string; expectedKind: 'image' | 'file'; payload: string }[] = [
    { name: 'app.ts', contentType: 'video/mp2t', expectedMime: 'text/typescript', expectedKind: 'file', payload: 'export const x: number = 1\n' },
    { name: 'App.tsx', contentType: 'video/mp2t', expectedMime: 'text/tsx', expectedKind: 'file', payload: 'export const App = () => null\n' },
    { name: 'fallback.ts', contentType: 'application/octet-stream', expectedMime: 'text/typescript', expectedKind: 'file', payload: 'export const y = 2\n' },
    { name: 'index.js', contentType: 'text/javascript', expectedMime: 'text/javascript', expectedKind: 'file', payload: 'console.log(1)\n' },
    { name: 'script.py', contentType: 'application/octet-stream', expectedMime: 'text/x-python', expectedKind: 'file', payload: 'print(1)\n' },
    { name: 'config.yaml', contentType: 'application/octet-stream', expectedMime: 'application/yaml', expectedKind: 'file', payload: 'a: 1\n' },
    { name: 'bundle.zip', contentType: 'application/zip', expectedMime: 'application/zip', expectedKind: 'file', payload: 'PK\x03\x04dummy' },
    { name: 'AnywhereAI.dmg', contentType: 'application/x-apple-diskimage', expectedMime: 'application/x-apple-diskimage', expectedKind: 'file', payload: 'dmg-binary-payload-0123456789' },
    { name: 'AnywhereAI.pkg', contentType: 'application/x-newton-compatible-pkg', expectedMime: 'application/x-newton-compatible-pkg', expectedKind: 'file', payload: 'xar-pkg-payload-0123456789' },
    { name: 'app.apk', contentType: 'application/vnd.android.package-archive', expectedMime: 'application/vnd.android.package-archive', expectedKind: 'file', payload: 'apk-payload-0123456789' },
    { name: 'setup.exe', contentType: 'application/x-msdownload', expectedMime: 'application/x-msdownload', expectedKind: 'file', payload: 'MZ-exe-payload-0123456789' },
    { name: 'package.deb', contentType: 'application/vnd.debian.binary-package', expectedMime: 'application/vnd.debian.binary-package', expectedKind: 'file', payload: '!<arch>\ndeb-payload' },
    { name: 'report.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', expectedMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', expectedKind: 'file', payload: 'docx-bytes' },
    { name: 'photo.heic', contentType: 'image/heic', expectedMime: 'image/heic', expectedKind: 'image', payload: 'heic-bytes' },
    { name: 'photo2.heif', contentType: 'image/heif', expectedMime: 'image/heif', expectedKind: 'image', payload: 'heif-bytes' },
    // .html/.svg under application/octet-stream must NEVER escalate to text/html or image/svg+xml
    { name: 'page.html', contentType: 'application/octet-stream', expectedMime: 'application/octet-stream', expectedKind: 'file', payload: '<script>alert(1)</script>' },
  ]

  for (const c of cases) {
    const up = await fetch(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientWrite.token}`,
        ...(c.contentType ? { 'content-type': c.contentType } : {}),
        'x-attachment-name': c.name,
      },
      body: Buffer.from(c.payload, 'utf8'),
    })
    assert.equal(up.status, 201, `expected 201 for ${c.name} (${c.contentType})`)
    const att = ((await up.json()) as { attachment: any }).attachment
    assert.equal(att.mediaType, c.expectedMime, c.name)
    assert.equal(att.kind, c.expectedKind, c.name)

    const dl = await fetch(`${env.base}${att.ref}`, { headers: { authorization: `Bearer ${clientRead.token}` } })
    assert.equal(dl.status, 200)
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(dl.headers.get('content-security-policy'), "default-src 'none'")
    assert.equal(dl.headers.get('x-content-sha256'), att.sha256)
    assert.equal(dl.headers.get('accept-ranges'), 'bytes')
    assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;/, `${c.name} must never be inline`)
    await dl.arrayBuffer()

    // Verify HTTP Range (206) on installer payload
    if (c.name === 'AnywhereAI.dmg') {
      const rangeDl = await fetch(`${env.base}${att.ref}`, {
        headers: { authorization: `Bearer ${clientRead.token}`, range: 'bytes=0-7' },
      })
      assert.equal(rangeDl.status, 206)
      assert.equal(rangeDl.headers.get('content-range'), `bytes 0-7/${Buffer.byteLength(c.payload)}`)
      assert.equal(Buffer.from(await rangeDl.arrayBuffer()).toString('utf8'), c.payload.slice(0, 8))
    }
  }
})

test('Attachments: dotfile .env extension fallback and empty Content-Type header handling', async () => {
  const clientWrite = await env.pairDevice('att-edge-write', 'client', 'write')
  const clientRead = await env.pairDevice('att-edge-read', 'client', 'read')

  // Unit-level MIME resolution for .env and blocked/unmapped dotfiles
  assert.equal(resolveAttachmentMime('', '.env'), 'text/plain')
  assert.equal(resolveAttachmentMime('application/octet-stream', '.env'), 'text/plain')
  assert.equal(resolveAttachmentMime('application/octet-stream', 'config/.env'), 'text/plain')
  assert.equal(resolveAttachmentMime('application/octet-stream', '.html'), 'application/octet-stream')
  assert.equal(resolveAttachmentMime('application/octet-stream', '.svg'), 'application/octet-stream')
  assert.equal(resolveAttachmentMime('text/html', '.env'), 'text/html')

  // Upload .env with application/octet-stream -> 201 text/plain
  const envUpload = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'application/octet-stream',
      'x-attachment-name': '.env',
    },
    body: Buffer.from('FOO=bar\n', 'utf8'),
  })
  assert.equal(envUpload.status, 201)
  const envAtt = ((await envUpload.json()) as { attachment: any }).attachment
  assert.equal(envAtt.mediaType, 'text/plain')
  assert.equal(envAtt.kind, 'file')

  const envDl = await fetch(`${env.base}${envAtt.ref}`, { headers: { authorization: `Bearer ${clientRead.token}` } })
  assert.equal(envDl.status, 200)
  assert.match(envDl.headers.get('content-disposition') ?? '', /^attachment;/)

  // Raw HTTP request with explicit empty Content-Type: "" -> 201 text/x-python (not 415)
  const emptyCtRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientWrite.token}`,
        'content-type': '',
        'x-attachment-name': 'script.py',
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      })
    })
    req.on('error', reject)
    req.end(Buffer.from('print("hi")\n', 'utf8'))
  })
  assert.equal(emptyCtRes.status, 201, JSON.stringify(emptyCtRes.body))
  assert.equal(emptyCtRes.body.attachment.mediaType, 'text/x-python')
  assert.equal(emptyCtRes.body.attachment.kind, 'file')

  // Malformed non-empty Content-Type still rejected with 415
  const badCtRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientWrite.token}`,
        'content-type': 'not-a-media-type',
        'x-attachment-name': 'script.py',
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      })
    })
    req.on('error', reject)
    req.end(Buffer.from('print("hi")\n', 'utf8'))
  })
  assert.equal(badCtRes.status, 415)

  // AVIF image is allowed and served inline
  const avifUp = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/avif',
      'x-attachment-name': 'photo.avif',
      'x-attachment-kind': 'image',
    },
    body: Buffer.from('fake-avif-bytes'),
  })
  assert.equal(avifUp.status, 201)
  const avifAtt = ((await avifUp.json()) as { attachment: any }).attachment
  assert.equal(avifAtt.mediaType, 'image/avif')
  assert.equal(avifAtt.kind, 'image')
  const avifDl = await fetch(`${env.base}${avifAtt.ref}`, { headers: { authorization: `Bearer ${clientRead.token}` } })
  assert.equal(avifDl.status, 200)
  assert.equal(avifDl.headers.get('content-disposition'), 'inline')

  // Image uploaded with generic octet-stream + x-attachment-kind: file promotes to kind='image' and image/jpeg
  const promotedUp = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'application/octet-stream',
      'x-attachment-name': 'camera.JPG',
      'x-attachment-kind': 'file',
    },
    body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
  })
  assert.equal(promotedUp.status, 201)
  const promotedAtt = ((await promotedUp.json()) as { attachment: any }).attachment
  assert.equal(promotedAtt.mediaType, 'image/jpeg')
  assert.equal(promotedAtt.kind, 'image')
})

test('SessionMeta.lastPreview tracks normal sessions and masks private/sensitive sessions', async () => {
  const pair = await env.pairDevice('preview-dev')
  const dev = new TestDevice(env, pair.token, 'preview-dev')
  await dev.connect()
  try {
    await dev.upsertSession('ses-pv-norm', { privacy: 'normal' })
    await dev.upsertSession('ses-pv-priv', { privacy: 'private' })
    await dev.upsertSession('ses-pv-sens', { privacy: 'sensitive' })

    // User message -> collapses whitespace
    await dev.append('ses-pv-norm', [ev('ses-pv-norm', 'user_message', 1, { input: '  Hello \n   world!  ', evidence: 'acknowledged' })])
    let metaNorm = await env.http('GET', '/api/v1/sessions/ses-pv-norm')
    assert.equal(metaNorm.body.session.lastPreview, 'Hello world!')

    // Streaming text_delta across multiple append batches accumulates preview (up to 140 chars)
    await dev.append('ses-pv-norm', [ev('ses-pv-norm', 'turn_started', 2), ev('ses-pv-norm', 'text_delta', 3, { text: 'First ', messageId: 'm1' })])
    await dev.append('ses-pv-norm', [ev('ses-pv-norm', 'text_delta', 4, { text: 'part\n\nsecond part', messageId: 'm1' }), ev('ses-pv-norm', 'turn_ended', 5)])
    metaNorm = await env.http('GET', '/api/v1/sessions/ses-pv-norm')
    assert.equal(metaNorm.body.session.lastPreview, 'First part second part')

    // Truncated at 140 chars
    const longText = 'X'.repeat(200)
    await dev.append('ses-pv-norm', [ev('ses-pv-norm', 'user_message', 6, { input: longText, evidence: 'acknowledged' })])
    metaNorm = await env.http('GET', '/api/v1/sessions/ses-pv-norm')
    assert.equal(metaNorm.body.session.lastPreview.length, 140)

    // Private / sensitive sessions never store or expose lastPreview
    await dev.append('ses-pv-priv', [ev('ses-pv-priv', 'user_message', 1, { input: 'Top secret text', evidence: 'acknowledged' })])
    await dev.append('ses-pv-sens', [ev('ses-pv-sens', 'text_delta', 1, { text: 'Sensitive token 123' })])

    const privRow = (await env.db.query<{ last_preview: string | null }>(`SELECT last_preview FROM sessions WHERE id='ses-pv-priv'`)).rows[0]
    const sensRow = (await env.db.query<{ last_preview: string | null }>(`SELECT last_preview FROM sessions WHERE id='ses-pv-sens'`)).rows[0]
    assert.equal(privRow?.last_preview, null)
    assert.equal(sensRow?.last_preview, null)

    const listRes = await env.http('GET', '/api/v1/sessions')
    assert.equal(listRes.status, 200)
    const privMeta = listRes.body.sessions.find((s: any) => s.id === 'ses-pv-priv')
    const sensMeta = listRes.body.sessions.find((s: any) => s.id === 'ses-pv-sens')
    assert.equal(privMeta.lastPreview, undefined)
    assert.equal(sensMeta.lastPreview, undefined)

    // Regression (td_H1OnbDWXcGOC46y8): token-split silent [NO_REPLY] / [PASS] streaming must NEVER overwrite
    // `sessions.last_preview` with a lone `[` or partial prefix across batches, while real bracketed replies still update.
    await dev.upsertSession('ses-pv-silent', { privacy: 'normal' })
    await dev.append('ses-pv-silent', [
      ev('ses-pv-silent', 'user_message', 1, { input: '查看任务进度', evidence: 'acknowledged' }),
      ev('ses-pv-silent', 'turn_started', 2),
      ev('ses-pv-silent', 'text_delta', 3, { text: '已派给 devcloud 执行完成', messageId: 'm-vis' }),
      ev('ses-pv-silent', 'turn_ended', 4),
    ])
    let metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成')

    // Silent turn split across separate append batches: `[` -> `NO` -> `_REPLY]`
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'turn_started', 5), ev('ses-pv-silent', 'text_delta', 6, { text: '[', messageId: 'm-sil-1' })])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成', 'lone `[` prefix must not overwrite prior lastPreview')
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'text_delta', 7, { text: 'NO', messageId: 'm-sil-1' })])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成', '`[NO` prefix must not overwrite prior lastPreview')
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'text_delta', 8, { text: '_REPLY]', messageId: 'm-sil-1' }), ev('ses-pv-silent', 'turn_ended', 9)])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成', 'completed split [NO_REPLY] must preserve prior lastPreview')

    // Backtick-wrapped, markdown-wrapped silent turns & split [PASS] turn also preserve prior lastPreview
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'turn_started', 10), ev('ses-pv-silent', 'text_delta', 11, { text: '`[', messageId: 'm-sil-2' })])
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'text_delta', 12, { text: 'PASS]`', messageId: 'm-sil-2' }), ev('ses-pv-silent', 'turn_ended', 13)])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成')

    // Internal automation wake + split `[` / `NO_REPLY]` or markdown-wrapped `**[NO_REPLY]**` must preserve prior real reply
    await dev.append('ses-pv-silent', [
      ev('ses-pv-silent', 'user_message', 14, {
        input: '[用户直接会话汇报 · 项目「fwm」· 第 5 轮]\n已完成构建',
        evidence: 'conversation',
        origin: { kind: 'automation', source: 'wake:user_turn_report' },
      }),
      ev('ses-pv-silent', 'turn_started', 15),
      ev('ses-pv-silent', 'text_delta', 16, { text: '**[', messageId: 'm-sil-md' }),
    ])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成', 'internal automation wake and markdown silent prefix must not clobber lastPreview')
    await dev.append('ses-pv-silent', [
      ev('ses-pv-silent', 'text_delta', 17, { text: 'NO_REPLY]**', messageId: 'm-sil-md' }),
      ev('ses-pv-silent', 'turn_ended', 18),
    ])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成', 'completed markdown-wrapped [NO_REPLY] must preserve prior lastPreview')

    // Legitimate bracketed reply (`[` -> `OK] 全部通过`) defers lone `[` and commits immediately once diverged
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'turn_started', 19), ev('ses-pv-silent', 'text_delta', 20, { text: '[', messageId: 'm-real-bracket' })])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '已派给 devcloud 执行完成')
    await dev.append('ses-pv-silent', [ev('ses-pv-silent', 'text_delta', 21, { text: 'OK] 全部通过', messageId: 'm-real-bracket' }), ev('ses-pv-silent', 'turn_ended', 22)])
    metaSilent = await env.http('GET', '/api/v1/sessions/ses-pv-silent')
    assert.equal(metaSilent.body.session.lastPreview, '[OK] 全部通过')

    // Existing corrupted DB rows (e.g. historical `last_preview = '['`) are masked on read, excluded from `[` search hits, and self-healed on append
    await dev.upsertSession('ses-pv-corrupt', { privacy: 'normal', title: 'clean keeper session' })
    await env.db.query(`UPDATE sessions SET last_preview='[' WHERE id='ses-pv-corrupt'`)
    const metaCorrupt = await env.http('GET', '/api/v1/sessions/ses-pv-corrupt')
    assert.equal(metaCorrupt.body.session.lastPreview, undefined, 'rowToMeta must mask corrupted `[` last_preview')
    const searchBracket = await env.http('GET', '/api/v1/search/global', { query: { q: '[', types: 'session' } })
    assert.equal(searchBracket.status, 200)
    const phantomHit = (searchBracket.body.sessions as Array<{ id: string }>).find((x) => x.id === 'ses-pv-corrupt')
    assert.equal(phantomHit, undefined, 'global search must not return phantom hit for masked `[` last_preview')
    const silentDigestHit = (searchBracket.body.sessions as Array<{ id: string; snippet?: string }>).find((x) => x.id === 'ses-pv-silent')
    assert.ok(!silentDigestHit || silentDigestHit.snippet !== '**[NO_REPLY]**', 'global search must not emit silent [NO_REPLY] digest snippet')
    await dev.append('ses-pv-corrupt', [ev('ses-pv-corrupt', 'turn_started', 1), ev('ses-pv-corrupt', 'text_delta', 2, { text: '[NO_REPLY]', messageId: 'm-sil-3' }), ev('ses-pv-corrupt', 'turn_ended', 3)])
    const healedRow = (await env.db.query<{ last_preview: string | null }>(`SELECT last_preview FROM sessions WHERE id='ses-pv-corrupt'`)).rows[0]
    assert.equal(healedRow?.last_preview, null, 'subsequent append must self-heal corrupted `[` in DB to NULL')
  } finally {
    dev.close()
  }
})
