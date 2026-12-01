/**
 * Read-only file access routes for the inspector panel (owner feedback 2026-11-22): a device performs the read, the hub
 * only forwards. Covers path/query validation, forwarding, device errors and device-offline.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string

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
  devId = p.deviceId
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

test('Project Bot session file routes forward project paths to the project bound device while keeping bot-host cwd paths on the bot host', async () => {
  reset()
  const p2 = await env.pairDevice('fa-project-mac')
  const projDev = new TestDevice(env, p2.token, 'fa-project-mac')
  const projListCalls: any[] = []
  const projReadCalls: any[] = []
  const projStatCalls: any[] = []
  projDev.handlers.set('node.file.list', (params: any) => {
    projListCalls.push(params)
    return { path: params.path, entries: [{ name: 'README.md', kind: 'file' }], truncated: false }
  })
  projDev.handlers.set('node.file.read', (params: any) => {
    projReadCalls.push(params)
    return { path: params.path, text: '# Project README', bytes: 16, truncated: false }
  })
  projDev.handlers.set('node.file.stat', (params: any) => {
    projStatCalls.push(params)
    return { path: params.path, kind: 'file', size: 16, mtimeMs: 1_700_000_000_000, mimeType: 'text/markdown' }
  })
  await projDev.connect()
  try {
    // Bot session runs on `dev` (server bot host), while project lives on `projDev` (bound user device).
    await dev.upsertSession('ses_proj_bot', { cwd: '/srv/bot-workspace', title: 'Alpha Keeper' })
    const now = Date.now()
    await env.hub.db.query(
      `INSERT INTO projects(id, name, slug, device_id, root_path, bot_agent_id, bot_device_id, bot_session_id, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active',$9,$9)`,
      ['prj_fa_1', 'Alpha', 'alpha', p2.deviceId, '/Users/dev/alpha', 'bot_alpha', devId, 'ses_proj_bot', now],
    )

    // 1. `.` resolves to project's root_path on the project's bound device (`projDev`).
    const dotList = await env.http('GET', '/api/v1/sessions/ses_proj_bot/files/list?path=.')
    assert.equal(dotList.status, 200, JSON.stringify(dotList.body))
    assert.equal(dotList.body.path, '/Users/dev/alpha')
    assert.deepEqual(projListCalls, [{ path: '/Users/dev/alpha' }])
    assert.equal(listCalls.length, 0, 'bot host device should not be queried for project root')

    // 2. Reading & statting a project file routes to `projDev`.
    const projRead = await env.http('GET', '/api/v1/sessions/ses_proj_bot/files?path=' + encodeURIComponent('/Users/dev/alpha/README.md'))
    assert.equal(projRead.status, 200, JSON.stringify(projRead.body))
    assert.equal(projRead.body.text, '# Project README')
    assert.deepEqual(projReadCalls, [{ path: '/Users/dev/alpha/README.md' }])

    const projStat = await env.http('GET', '/api/v1/sessions/ses_proj_bot/files/stat?path=' + encodeURIComponent('/Users/dev/alpha/README.md'))
    assert.equal(projStat.status, 200, JSON.stringify(projStat.body))
    assert.deepEqual(projStatCalls, [{ path: '/Users/dev/alpha/README.md' }])

    // 3. Paths explicitly inside the bot host's own cwd stay on the bot host (`dev`).
    const botRead = await env.http('GET', '/api/v1/sessions/ses_proj_bot/files?path=' + encodeURIComponent('/srv/bot-workspace/note.md'))
    assert.equal(botRead.status, 200, JSON.stringify(botRead.body))
    assert.deepEqual(readCalls, [{ path: '/srv/bot-workspace/note.md' }])
  } finally {
    await env.hub.db.query(`DELETE FROM projects WHERE id = $1`, ['prj_fa_1'])
    projDev.close()
  }
})

test('GET /devices/:id/files* provides read-only multi-device preview (stat/raw/Range/list) with path & device permission guards', async () => {
  reset()
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8])
  binaryFiles.set('/exports/report.png', { buf: pngBytes, mtimeMs: 1_700_000_000_555, mimeType: 'image/png' })
  readReply = { path: '/exports/summary.md', text: '# Exported Report', bytes: 17, truncated: false }
  listReply = { path: '/exports', entries: [{ name: 'summary.md', kind: 'file' }, { name: 'report.png', kind: 'file' }], truncated: false }

  // 1. Text read & directory list directly by deviceId (no session required)
  const textRes = await env.http('GET', `/api/v1/devices/${devId}/files?path=${encodeURIComponent('/exports/summary.md')}`)
  assert.equal(textRes.status, 200, JSON.stringify(textRes.body))
  assert.equal(textRes.body.text, '# Exported Report')
  assert.deepEqual(readCalls, [{ path: '/exports/summary.md' }])

  const listRes = await env.http('GET', `/api/v1/devices/${devId}/files/list?path=${encodeURIComponent('/exports')}`)
  assert.equal(listRes.status, 200, JSON.stringify(listRes.body))
  assert.equal(listRes.body.entries.length, 2)

  // 2. Stat + raw binary stream + Range 206 + security headers
  const statRes = await env.http('GET', `/api/v1/devices/${devId}/files/stat?path=${encodeURIComponent('/exports/report.png')}`)
  assert.equal(statRes.status, 200)
  assert.equal(statRes.body.mimeType, 'image/png')

  const rawRes = await fetch(`${env.base}/api/v1/devices/${devId}/files/raw?path=${encodeURIComponent('/exports/report.png')}`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  })
  assert.equal(rawRes.status, 200)
  assert.equal(rawRes.headers.get('content-type'), 'image/png')
  assert.equal(rawRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(rawRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  assert.equal(Buffer.compare(Buffer.from(await rawRes.arrayBuffer()), pngBytes), 0)

  const rangeRes = await fetch(`${env.base}/api/v1/devices/${devId}/files/raw?path=${encodeURIComponent('/exports/report.png')}`, {
    headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=0-7' },
  })
  assert.equal(rangeRes.status, 206)
  assert.equal(Buffer.compare(Buffer.from(await rangeRes.arrayBuffer()), pngBytes.subarray(0, 8)), 0)

  // 3. Path traversal & relative paths rejected at hub before touching device
  const trav = await env.http('GET', `/api/v1/devices/${devId}/files?path=${encodeURIComponent('/exports/../etc/passwd')}`)
  assert.equal(trav.status, 400)
  assert.equal(trav.body.error.code, 'E_VALIDATION')

  const rel = await env.http('GET', `/api/v1/devices/${devId}/files/stat?path=${encodeURIComponent('relative/secret.txt')}`)
  assert.equal(rel.status, 400)
  assert.equal(rel.body.error.code, 'E_VALIDATION')

  // 4. Device-side permission denial passes through as 403 E_FORBIDDEN
  readError = { code: 'E_FORBIDDEN' }
  const denied = await env.http('GET', `/api/v1/devices/${devId}/files?path=${encodeURIComponent('/root/.ssh/id_rsa')}`)
  assert.equal(denied.status, 403)
  assert.equal(denied.body.error.code, 'E_FORBIDDEN')

  // 5. Unknown device -> 404; offline device -> 503 E_DEVICE_OFFLINE
  const unknown = await env.http('GET', `/api/v1/devices/dev_missing/files/stat?path=${encodeURIComponent('/exports/report.png')}`)
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, 'E_NOT_FOUND')

  const offPair = await env.pairDevice('fa-offline')
  const offRes = await env.http('GET', `/api/v1/devices/${offPair.deviceId}/files/stat?path=${encodeURIComponent('/exports/report.png')}`)
  assert.equal(offRes.status, 503)
  assert.equal(offRes.body.error.code, 'E_DEVICE_OFFLINE')
})
