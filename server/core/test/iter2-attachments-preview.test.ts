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
    headers: { authorization: `Bearer ${clientWrite.token}`, 'content-type': 'application/x-msdownload', 'x-attachment-name': 'app.exe' },
    body: Buffer.from('MZ'),
  })
  assert.equal(unsupportedRes.status, 400)
  const unsupportedBody = (await unsupportedRes.json()) as { error: any }
  assert.equal(unsupportedBody.error?.code, 'E_VALIDATION')
  assert.equal(unsupportedBody.error?.details?.mime, 'application/x-msdownload')
  assert.equal(unsupportedBody.error?.details?.reason, 'unsupported_mime')

  // Upload > 25 MiB rejected (413)
  const tooBig = Buffer.alloc(25 * 1024 * 1024 + 1, 0x61)
  const bigRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    let settled = false
    let gotResponse = false
    let stopped = false
    let startTimer: ReturnType<typeof setTimeout> | undefined
    let req: ReturnType<typeof httpRequest>
    const done = (val: { status: number; body: any }) => {
      if (!settled) { settled = true; stopped = true; clearTimeout(startTimer); req?.destroy(); resolve(val) }
    }
    const fail = (err: unknown) => {
      if (!settled) { settled = true; stopped = true; clearTimeout(startTimer); req?.destroy(); reject(err) }
    }
    req = httpRequest(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientWrite.token}`,
        'content-type': 'application/octet-stream',
        'x-attachment-name': 'big.bin',
        'content-length': String(tooBig.length),
      },
    }, (res) => {
      gotResponse = true
      stopped = true
      clearTimeout(startTimer)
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
      // If Fastify already started replying 413 and closed the socket while writing, let res finish.
      if (gotResponse && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return
      fail(err)
    })
    // Flush headers first so Fastify rejects Content-Length > bodyLimit with 413 before any chunk writes hit EPIPE.
    req.flushHeaders()
    let offset = 0
    const CHUNK = 64 * 1024
    const pump = () => {
      if (stopped) return
      if (offset >= tooBig.length) {
        req.end()
        return
      }
      const end = Math.min(offset + CHUNK, tooBig.length)
      const ok = req.write(tooBig.subarray(offset, end))
      offset = end
      if (stopped) return
      if (ok) setImmediate(pump)
      else req.once('drain', pump)
    }
    startTimer = setTimeout(pump, 200)
  })
  assert.equal(bigRes.status, 413)
  assert.equal(bigRes.body?.error?.code, 'E_PAYLOAD_TOO_LARGE')
  assert.equal(bigRes.body?.error?.details?.maxBytes, 26_214_400)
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

    // Pinned attachment now has expires_at = NULL
    const row1 = (await env.db.query<{ expires_at: number | null; session_id: string | null }>(`SELECT expires_at, session_id FROM attachments WHERE id=$1`, [att1.id])).rows[0]
    assert.equal(row1?.expires_at, null)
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

  // GC: att2 shares sha256 with pinned att1 -> att2 deleted from DB, blob KEPT on disk; attJson has unique sha256 -> deleted from DB AND blob unlinked
  const future = Date.now() + 5 * 86_400_000
  const purged = await purgeExpiredAttachments(env.db, tmpDir, future)
  assert.equal(purged, 2)
  assert.equal(existsSync(blobFile), true, 'shared sha256 blob kept while att1 still references it')
  assert.equal(existsSync(attachmentBlobPath(join(tmpDir, 'attachments'), attJson.sha256)), false, 'unreferenced blob must be unlinked')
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
    assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;/, `${c.name} must never be inline`)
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
  } finally {
    dev.close()
  }
})
