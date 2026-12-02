'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const {
  MAX_DOWNLOAD_BYTES,
  sanitizeDownloadFilename,
  pickUniquePath,
  isAllowedDownloadUrl,
  downloadFileToDir,
} = require('../src/downloads.cjs')

test('sanitizeDownloadFilename & pickUniquePath neutralize path traversal and deduplicate names', () => {
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeDownloadFilename('...hidden.dmg'), 'hidden.dmg')
  assert.equal(sanitizeDownloadFilename('a<b>c:d|e?.dmg'), 'a_b_c_d_e_.dmg')
  assert.equal(sanitizeDownloadFilename(''), 'download')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-dl-pick-'))
  try {
    const p1 = pickUniquePath(dir, 'AnywhereAI.dmg')
    assert.equal(path.basename(p1), 'AnywhereAI.dmg')
    fs.writeFileSync(p1, 'v1')
    const p2 = pickUniquePath(dir, 'AnywhereAI.dmg')
    assert.equal(path.basename(p2), 'AnywhereAI (1).dmg')
    fs.writeFileSync(p2, 'v2')
    const p3 = pickUniquePath(dir, 'AnywhereAI.dmg')
    assert.equal(path.basename(p3), 'AnywhereAI (2).dmg')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('isAllowedDownloadUrl restricts both origin and API download paths', () => {
  const allowed = ['http://127.0.0.1:4242', 'https://hub.example.com']
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/devices/dev1/files/raw?path=%2Fa.dmg&download=1&ticket=dlk_1', allowed), true)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/sessions/ses1/files/raw?path=%2Fa.dmg&download=1&ticket=dlk_1', allowed), true)
  assert.equal(isAllowedDownloadUrl('https://hub.example.com/api/v1/attachments/att_1?download=1&ticket=dlk_1', allowed), true)

  // Disallowed origins, schemes, or non-download endpoints
  assert.equal(isAllowedDownloadUrl('https://evil.example.com/api/v1/attachments/att_1', allowed), false)
  assert.equal(isAllowedDownloadUrl('file:///etc/passwd', allowed), false)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/sessions/ses1/messages', allowed), false)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/attachments/att_1/extra', allowed), false)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/attachments/att_1', []), false)
})

test('downloadFileToDir streams files with SHA-256 verification, progress, error passthrough, and .part cleanup', async () => {
  assert.equal(MAX_DOWNLOAD_BYTES, 104_857_600)
  const payload = crypto.randomBytes(512 * 1024 + 37)
  const sha = crypto.createHash('sha256').update(payload).digest('hex')

  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, {
        'content-type': 'application/x-apple-diskimage',
        'content-length': String(payload.length),
        'x-content-sha256': sha,
      })
      const mid = Math.floor(payload.length / 2)
      res.write(payload.subarray(0, mid))
      setTimeout(() => res.end(payload.subarray(mid)), 20)
      return
    }
    if (req.url === '/bad-sha') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.length),
        'x-content-sha256': '0'.repeat(64),
      })
      res.end(payload)
      return
    }
    if (req.url === '/truncated') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.length),
      })
      res.write(payload.subarray(0, 8192))
      setTimeout(() => res.destroy(), 15)
      return
    }
    if (req.url === '/too-big-stream') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.alloc(2048, 0x55))
      return
    }
    if (req.url === '/err-413') {
      res.writeHead(413, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: { code: 'E_PAYLOAD_TOO_LARGE', message: 'too big', details: { sizeBytes: 120_000_000, maxBytes: 104_857_600, reason: 'exceeds_max_bytes' } },
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-dl-run-'))

  try {
    // 1. Happy path: exact bytes, SHA-256, progress hits 100%, no leftover .part
    const progressEvents = []
    const okRes = await downloadFileToDir({
      id: 'dl-1',
      url: `${base}/ok`,
      filename: 'AnywhereAI-1.0.dmg',
      downloadsDir: dir,
      expectedSha256: sha,
      onProgress: (p) => progressEvents.push(p),
    })
    assert.equal(okRes.ok, true, JSON.stringify(okRes))
    assert.equal(okRes.value.name, 'AnywhereAI-1.0.dmg')
    assert.equal(okRes.value.size, payload.length)
    assert.equal(okRes.value.sha256, sha)
    assert.equal(Buffer.compare(fs.readFileSync(okRes.value.path), payload), 0)
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100)

    // 2. Checksum mismatch -> E_CHECKSUM_MISMATCH and .part cleaned up
    const badShaRes = await downloadFileToDir({
      id: 'dl-2',
      url: `${base}/bad-sha`,
      filename: 'corrupt.dmg',
      downloadsDir: dir,
    })
    assert.equal(badShaRes.ok, false)
    assert.equal(badShaRes.error.code, 'E_CHECKSUM_MISMATCH')
    assert.equal(fs.existsSync(path.join(dir, 'corrupt.dmg')), false)

    // 3. Truncated connection -> E_DOWNLOAD_INCOMPLETE and .part cleaned up
    const truncRes = await downloadFileToDir({
      id: 'dl-3',
      url: `${base}/truncated`,
      filename: 'partial.dmg',
      downloadsDir: dir,
    })
    assert.equal(truncRes.ok, false)
    assert.ok(['E_DOWNLOAD_INCOMPLETE', 'E_NETWORK'].includes(truncRes.error.code), JSON.stringify(truncRes.error))
    assert.equal(fs.existsSync(path.join(dir, 'partial.dmg')), false)

    // 4. Chunked stream exceeding maxBytes -> E_PAYLOAD_TOO_LARGE
    const overRes = await downloadFileToDir({
      id: 'dl-4',
      url: `${base}/too-big-stream`,
      filename: 'over.dmg',
      downloadsDir: dir,
      maxBytes: 1024,
    })
    assert.equal(overRes.ok, false)
    assert.equal(overRes.error.code, 'E_PAYLOAD_TOO_LARGE')

    // 5. Structured HTTP 413 error passthrough
    const http413 = await downloadFileToDir({
      id: 'dl-5',
      url: `${base}/err-413`,
      filename: 'huge.dmg',
      downloadsDir: dir,
    })
    assert.equal(http413.ok, false)
    assert.equal(http413.error.code, 'E_PAYLOAD_TOO_LARGE')
    assert.equal(http413.error.details.maxBytes, 104_857_600)

    // Confirm zero leftover .part files
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.part'))
    assert.deepEqual(leftovers, [])
  } finally {
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
