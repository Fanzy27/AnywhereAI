/**
 * Read-only file access routes for the inspector panel (owner feedback 2026-11-22): a device performs the read, the hub
 * only forwards. Covers path/query validation, forwarding, device errors and device-offline.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice

let readCalls: any[] = []
let listCalls: any[] = []
let statCalls: any[] = []
let chunkCalls: any[] = []
let readReply: unknown = { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false }
let readError: { code: string } | undefined
let listReply: unknown = { path: '/repo', entries: [{ name: 'a.md', kind: 'file' }], truncated: false }
let listError: { code: string } | undefined
let binaryFiles = new Map<string, { buf: Buffer; mtimeMs: number; mimeType: string }>()
let mutateOnSecondChunk = false

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('fa')
  dev = new TestDevice(env, p.token, 'fa')
  dev.handlers.set('node.file.read', (params: any) => { readCalls.push(params); if (readError) throw Object.assign(new Error('read failed'), readError); return readReply })
  dev.handlers.set('node.file.list', (params: any) => { listCalls.push(params); if (listError) throw Object.assign(new Error('list failed'), listError); return listReply })
  dev.handlers.set('node.file.stat', (params: any) => {
    statCalls.push(params)
    if (params.path === '/repo/dir') return { path: '/repo/dir', kind: 'dir', size: 0, mtimeMs: 1_700_000_000_000 }
    const f = binaryFiles.get(params.path)
    if (!f) throw Object.assign(new Error('missing'), { code: 'E_NOT_FOUND' })
    return { path: params.path, kind: 'file', size: f.buf.length, mtimeMs: f.mtimeMs, mimeType: f.mimeType }
  })
  dev.handlers.set('node.file.read_chunk', (params: any) => {
    chunkCalls.push(params)
    const f = binaryFiles.get(params.path)
    if (!f) throw Object.assign(new Error('missing'), { code: 'E_NOT_FOUND' })
    const slice = f.buf.subarray(params.offset, Math.min(f.buf.length, params.offset + params.length))
    const mtimeMs = mutateOnSecondChunk && chunkCalls.length >= 2 ? f.mtimeMs + 1000 : f.mtimeMs
    return {
      path: params.path,
      offset: params.offset,
      bytesRead: slice.length,
      size: f.buf.length,
      mtimeMs,
      eof: params.offset + slice.length >= f.buf.length,
      contentBase64: slice.toString('base64'),
    }
  })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

const reset = (): void => {
  readCalls = []; listCalls = []; statCalls = []; chunkCalls = []
  readReply = { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false }; readError = undefined
  listReply = { path: '/repo', entries: [{ name: 'a.md', kind: 'file' }], truncated: false }; listError = undefined
  binaryFiles = new Map()
  mutateOnSecondChunk = false
}

test('GET /sessions/:id/files forwards one device read with the exact path (read-only)', async () => {
  reset()
  await dev.upsertSession('fs1')
  const r = await env.http('GET', '/api/v1/sessions/fs1/files?path=' + encodeURIComponent('/repo/a.md'))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false })
  assert.deepEqual(readCalls, [{ path: '/repo/a.md' }])
  // maxBytes is validated and forwarded when present.
  const r2 = await env.http('GET', '/api/v1/sessions/fs1/files?path=%2Frepo%2Fa.md&maxBytes=10')
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  assert.deepEqual(readCalls[1], { path: '/repo/a.md', maxBytes: 10 })
})

test('GET /sessions/:id/files/list forwards the directory listing', async () => {
  reset()
  await dev.upsertSession('fs1')
  const r = await env.http('GET', '/api/v1/sessions/fs1/files/list?path=' + encodeURIComponent('/repo'))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.entries, [{ name: 'a.md', kind: 'file' }])
  assert.deepEqual(listCalls, [{ path: '/repo' }])
})

test('file routes: missing path is 400; device errors pass through; unknown session is 404', async () => {
  reset()
  await dev.upsertSession('fs1')
  assert.equal((await env.http('GET', '/api/v1/sessions/fs1/files')).status, 400)
  assert.equal((await env.http('GET', '/api/v1/sessions/fs1/files/list')).status, 400)
  readError = { code: 'E_FORBIDDEN' }
  const forbidden = await env.http('GET', '/api/v1/sessions/fs1/files?path=' + encodeURIComponent('/etc/passwd'))
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body))
  assert.equal(forbidden.body.error.code, 'E_FORBIDDEN')
  const missing = await env.http('GET', '/api/v1/sessions/nope/files?path=%2Frepo%2Fa.md')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'E_SESSION_NOT_FOUND')
})

test('GET /files/stat, /files/chunk, and /files/raw stream multi-chunk binary PDFs with HTTP Range (206) support', async () => {
  reset()
  await dev.upsertSession('fs1')
  // Create a 900 KiB synthetic PDF buffer (> 2 chunks of 384 KiB) with non-UTF-8 binary bytes.
  const payload = Buffer.alloc(900_000)
  Buffer.from('%PDF-1.7\n').copy(payload, 0)
  for (let i = 9; i < payload.length; i++) payload[i] = (i * 131 + 17) & 0xff
  binaryFiles.set('/repo/main.pdf', { buf: payload, mtimeMs: 1_700_000_000_123, mimeType: 'application/pdf' })

  // 1. /files/stat
  const st = await env.http('GET', '/api/v1/sessions/fs1/files/stat?path=' + encodeURIComponent('/repo/main.pdf'))
  assert.equal(st.status, 200)
  assert.equal(st.body.kind, 'file')
  assert.equal(st.body.size, payload.length)
  assert.equal(st.body.mimeType, 'application/pdf')

  // 2. /files/chunk
  const ch = await env.http('GET', '/api/v1/sessions/fs1/files/chunk?path=' + encodeURIComponent('/repo/main.pdf') + '&offset=0&length=16')
  assert.equal(ch.status, 200)
  assert.equal(ch.body.bytesRead, 16)
  assert.equal(ch.body.eof, false)
  assert.deepEqual(Buffer.from(ch.body.contentBase64, 'base64'), payload.subarray(0, 16))

  // 3. Full raw stream across multiple chunks (exact byte-for-byte match)
  const rawRes = await fetch(`${env.base}/api/v1/sessions/fs1/files/raw?path=${encodeURIComponent('/repo/main.pdf')}`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  })
  assert.equal(rawRes.status, 200)
  assert.equal(rawRes.headers.get('content-type'), 'application/pdf')
  assert.equal(rawRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(rawRes.headers.get('x-content-type-options'), 'nosniff')
  assert.match(rawRes.headers.get('content-disposition') ?? '', /^inline;/)
  const fullBytes = Buffer.from(await rawRes.arrayBuffer())
  assert.equal(fullBytes.length, payload.length)
  assert.equal(Buffer.compare(fullBytes, payload), 0)

  // 4. HTTP Range 206 Partial Content (explicit span + suffix span + invalid 416)
  const rangeRes = await fetch(`${env.base}/api/v1/sessions/fs1/files/raw?path=${encodeURIComponent('/repo/main.pdf')}`, {
    headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=100-499' },
  })
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), `bytes 100-499/${payload.length}`)
  const rangeBytes = Buffer.from(await rangeRes.arrayBuffer())
  assert.equal(Buffer.compare(rangeBytes, payload.subarray(100, 500)), 0)

  const suffixRes = await fetch(`${env.base}/api/v1/sessions/fs1/files/raw?path=${encodeURIComponent('/repo/main.pdf')}`, {
    headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=-32' },
  })
  assert.equal(suffixRes.status, 206)
  assert.equal(Buffer.compare(Buffer.from(await suffixRes.arrayBuffer()), payload.subarray(payload.length - 32)), 0)

  const badRange = await fetch(`${env.base}/api/v1/sessions/fs1/files/raw?path=${encodeURIComponent('/repo/main.pdf')}`, {
    headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=9999999-10000000' },
  })
  assert.equal(badRange.status, 416)

  // 5. download=1 sets attachment disposition; directory returns 400 E_VALIDATION
  const dlRes = await fetch(`${env.base}/api/v1/sessions/fs1/files/raw?path=${encodeURIComponent('/repo/main.pdf')}&download=1`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  })
  assert.equal(dlRes.status, 200)
  assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/)
  await dlRes.arrayBuffer()

  const dirRes = await env.http('GET', '/api/v1/sessions/fs1/files/raw?path=' + encodeURIComponent('/repo/dir'))
  assert.equal(dirRes.status, 400)
  assert.equal(dirRes.body.error.code, 'E_VALIDATION')
})
