import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, type Env } from './helpers.ts'

let tmpDir: string
let env: Env

const REAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const REAL_WEBP = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64')
const REAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const REAL_ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00])

before(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-att-media-test-')))
  env = await makeEnv({ AA_DATA_DIR: tmpDir, AA_CONNECTORS_AUTOSTART: 'false', AA_EXTRACT_ENABLED: 'false' }, { tokenizer: false })
})

after(async () => {
  await env.close()
  await stopShared()
  rmSync(tmpDir, { recursive: true, force: true })
})

test('Attachments: magic-byte sniffing auto-corrects mismatched MIME, accepts aliases/wide image types, and blocks XSS disguised as images', async () => {
  const clientWrite = await env.pairDevice('media-write', 'client', 'write')
  const clientRead = await env.pairDevice('media-read', 'client', 'read')

  // 1. PNG bytes uploaded with mismatched image/webp header -> auto-corrected to truthful image/png
  const mismatchPng = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/webp',
      'x-attachment-name': 'mislabeled.webp',
      'x-attachment-kind': 'image',
    },
    body: REAL_PNG,
  })
  assert.equal(mismatchPng.status, 201)
  const attPng = ((await mismatchPng.json()) as { attachment: any }).attachment
  assert.equal(attPng.mediaType, 'image/png')
  assert.equal(attPng.kind, 'image')

  // 2. WebP bytes uploaded with mismatched image/png header -> auto-corrected to truthful image/webp
  const mismatchWebp = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/png',
      'x-attachment-name': 'actually-webp.png',
    },
    body: REAL_WEBP,
  })
  assert.equal(mismatchWebp.status, 201)
  const attWebp = ((await mismatchWebp.json()) as { attachment: any }).attachment
  assert.equal(attWebp.mediaType, 'image/webp')
  assert.equal(attWebp.kind, 'image')

  // 3. JPEG bytes uploaded as generic octet-stream with .bin extension -> promoted to image/jpeg + kind='image'
  const sniffJpeg = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'application/octet-stream',
      'x-attachment-name': 'clipboard.bin',
    },
    body: REAL_JPEG,
  })
  assert.equal(sniffJpeg.status, 201)
  const attJpeg = ((await sniffJpeg.json()) as { attachment: any }).attachment
  assert.equal(attJpeg.mediaType, 'image/jpeg')
  assert.equal(attJpeg.kind, 'image')

  // 4. Non-standard image MIME alias (`image/jpg`, `image/x-png`, `image/x-ms-bmp`, `image/vnd.microsoft.icon`) accepted cleanly
  const aliasJpg = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/jpg',
      'x-attachment-name': 'photo.jpg',
    },
    body: REAL_JPEG,
  })
  assert.equal(aliasJpg.status, 201)
  assert.equal(((await aliasJpg.json()) as { attachment: any }).attachment.mediaType, 'image/jpeg')

  const icoUp = await fetch(`${env.base}/api/v1/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${clientWrite.token}`,
      'content-type': 'image/vnd.microsoft.icon',
      'x-attachment-name': 'favicon.ico',
    },
    body: REAL_ICO,
  })
  assert.equal(icoUp.status, 201)
  const attIco = ((await icoUp.json()) as { attachment: any }).attachment
  assert.equal(attIco.mediaType, 'image/x-icon')
  const icoDl = await fetch(`${env.base}${attIco.ref}`, { headers: { authorization: `Bearer ${clientRead.token}` } })
  assert.equal(icoDl.status, 200)
  assert.match(icoDl.headers.get('content-disposition') ?? '', /^attachment;/)

  // 5. HTML or SVG disguised under image/png or image/webp -> blocked with 400 E_VALIDATION + fileName
  for (const [name, ct, body, expectedMime] of [
    ['fake.png', 'image/png', Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>'), 'text/html'],
    ['sneaky.webp', 'image/webp', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml'],
  ] as const) {
    const res = await fetch(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientWrite.token}`,
        'content-type': ct,
        'x-attachment-name': name,
      },
      body,
    })
    assert.equal(res.status, 400, `expected 400 for disguised ${name}`)
    const json = (await res.json()) as { error: any }
    assert.equal(json.error?.code, 'E_VALIDATION')
    assert.equal(json.error?.details?.reason, 'blocked_mime')
    assert.equal(json.error?.details?.mime, expectedMime)
    assert.equal(json.error?.details?.fileName, name)
  }
})
