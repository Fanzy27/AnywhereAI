/**
 * Read-only file access routes for the inspector panel (owner feedback 2026-11-22): a device performs the read, the hub
 * only forwards. Covers path/query validation, forwarding, device errors and device-offline.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, makeEnv, stopShared, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string

let readCalls: any[] = []
let listCalls: any[] = []
let statCalls: any[] = []
let chunkCalls: any[] = []
let revealCalls: any[] = []
let readReply: unknown = { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false }
let readError: { code: string } | undefined
let listReply: unknown = { path: '/repo', entries: [{ name: 'a.md', kind: 'file' }], truncated: false }
let listError: { code: string } | undefined
let revealError: { code: string } | undefined
let binaryFiles = new Map<string, { buf: Buffer; mtimeMs: number; mimeType: string }>()
let mutateOnSecondChunk = false

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('fa')
  devId = p.deviceId
  dev = new TestDevice(env, p.token, 'fa')
  dev.handlers.set('node.file.read', (params: any) => { readCalls.push(params); if (readError) throw Object.assign(new Error('read failed'), readError); return readReply })
  dev.handlers.set('node.file.list', (params: any) => { listCalls.push(params); if (listError) throw Object.assign(new Error('list failed'), listError); return listReply })
  dev.handlers.set('node.file.reveal', (params: any) => {
    revealCalls.push(params)
    if (revealError) throw Object.assign(new Error('reveal failed'), revealError)
    return { path: params.path, revealed: true, platform: 'darwin' }
  })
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
after(async () => { dev.close(); await env.close(); await stopShared() })

const reset = (): void => {
  readCalls = []; listCalls = []; statCalls = []; chunkCalls = []; revealCalls = []
  readReply = { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false }; readError = undefined
  listReply = { path: '/repo', entries: [{ name: 'a.md', kind: 'file' }], truncated: false }; listError = undefined
  revealError = undefined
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

test('POST /api/v1/files/download-ticket enforces pre-flight limits (100 MiB vs 50 MiB preview), online status, and resource-bound ticket auth', async () => {
  reset()
  await dev.upsertSession('fs-ticket')
  const dmgBytes = Buffer.from('DMG-BINARY-CONTENT-0123456789abcdef', 'utf8')
  binaryFiles.set('/dist/AnywhereAI.dmg', { buf: dmgBytes, mtimeMs: 1_700_000_001_000, mimeType: 'application/x-apple-diskimage' })

  // Mock virtual sizes in stat/read_chunk for 55 MiB (between preview 50 MiB and download 100 MiB) and 100 MiB + 1 B (over cap)
  const virtualSizes = new Map<string, number>([
    ['/dist/mid-55mb.dmg', 55 * 1024 * 1024],
    ['/dist/huge-101mb.dmg', 100 * 1024 * 1024 + 1],
  ])
  const origStat = dev.handlers.get('node.file.stat')!
  const origChunk = dev.handlers.get('node.file.read_chunk')!
  dev.handlers.set('node.file.stat', (params: any) => {
    const vSize = virtualSizes.get(params.path)
    if (vSize !== undefined) return { path: params.path, kind: 'file', size: vSize, mtimeMs: 1_700_000_002_000, mimeType: 'application/x-apple-diskimage' }
    return origStat(params)
  })
  dev.handlers.set('node.file.read_chunk', (params: any) => {
    const vSize = virtualSizes.get(params.path)
    if (vSize !== undefined) {
      const len = Math.min(params.length, Math.max(0, vSize - params.offset))
      const buf = Buffer.alloc(len, 0x42)
      return { path: params.path, offset: params.offset, bytesRead: len, size: vSize, mtimeMs: 1_700_000_002_000, eof: params.offset + len >= vSize, contentBase64: buf.toString('base64') }
    }
    return origChunk(params)
  })

  try {
    // 1. Device download ticket -> streams exact bytes WITHOUT Authorization header
    const devTick = await env.http('POST', '/api/v1/files/download-ticket', {
      body: { kind: 'device', deviceId: devId, path: '/dist/AnywhereAI.dmg' },
    })
    assert.equal(devTick.status, 200, JSON.stringify(devTick.body))
    assert.match(String(devTick.body.ticket), /^dlk_/)
    assert.equal(devTick.body.size, dmgBytes.length)
    assert.equal(devTick.body.name, 'AnywhereAI.dmg')

    const dlViaTicket = await fetch(`${env.base}${devTick.body.url}`)
    assert.equal(dlViaTicket.status, 200)
    assert.match(dlViaTicket.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.equal(Buffer.compare(Buffer.from(await dlViaTicket.arrayBuffer()), dmgBytes), 0)

    // 2. Resource binding: using that ticket for a different path must fail with 401
    const wrongPath = await fetch(
      `${env.base}/api/v1/devices/${devId}/files/raw?path=${encodeURIComponent('/dist/other.dmg')}&download=1&ticket=${encodeURIComponent(devTick.body.ticket)}`,
    )
    assert.equal(wrongPath.status, 401)

    // 3. Session download ticket -> streams exact bytes
    const sesTick = await env.http('POST', '/api/v1/files/download-ticket', {
      body: { kind: 'session', sessionId: 'fs-ticket', path: '/dist/AnywhereAI.dmg' },
    })
    assert.equal(sesTick.status, 200, JSON.stringify(sesTick.body))
    const sesDl = await fetch(`${env.base}${sesTick.body.url}`)
    assert.equal(sesDl.status, 200)
    assert.equal(Buffer.compare(Buffer.from(await sesDl.arrayBuffer()), dmgBytes), 0)

    // 4. 55 MiB file: inline preview (no download=1) is rejected with 413 (50 MiB preview cap),
    //    whereas download ticket succeeds (under 100 MiB download cap) and supports Range download!
    const preview55 = await env.http('GET', `/api/v1/devices/${devId}/files/raw?path=${encodeURIComponent('/dist/mid-55mb.dmg')}`)
    assert.equal(preview55.status, 413)
    assert.equal(preview55.body.error.code, 'E_PAYLOAD_TOO_LARGE')
    assert.equal(preview55.body.error.details.maxBytes, 52_428_800)

    const tick55 = await env.http('POST', '/api/v1/files/download-ticket', {
      body: { kind: 'device', deviceId: devId, path: '/dist/mid-55mb.dmg' },
    })
    assert.equal(tick55.status, 200, JSON.stringify(tick55.body))
    const range55 = await fetch(`${env.base}${tick55.body.url}`, { headers: { range: 'bytes=0-15' } })
    assert.equal(range55.status, 206)
    assert.equal((await range55.arrayBuffer()).byteLength, 16)

    // 5. 100 MiB + 1 B file: pre-flight download-ticket rejects with 413 E_PAYLOAD_TOO_LARGE & structured details
    const tickHuge = await env.http('POST', '/api/v1/files/download-ticket', {
      body: { kind: 'device', deviceId: devId, path: '/dist/huge-101mb.dmg' },
    })
    assert.equal(tickHuge.status, 413, JSON.stringify(tickHuge.body))
    assert.equal(tickHuge.body.error.code, 'E_PAYLOAD_TOO_LARGE')
    assert.equal(tickHuge.body.error.details.maxBytes, 104_857_600)
    assert.equal(tickHuge.body.error.details.sizeBytes, 100 * 1024 * 1024 + 1)
    assert.equal(tickHuge.body.error.details.reason, 'exceeds_max_bytes')

    // 6. Offline device pre-flight rejects with 503 E_DEVICE_OFFLINE
    const offPair = await env.pairDevice('fa-ticket-off')
    const tickOff = await env.http('POST', '/api/v1/files/download-ticket', {
      body: { kind: 'device', deviceId: offPair.deviceId, path: '/dist/AnywhereAI.dmg' },
    })
    assert.equal(tickOff.status, 503)
    assert.equal(tickOff.body.error.code, 'E_DEVICE_OFFLINE')

    // 7. Hub attachment download ticket includes sha256 and works without Authorization header
    const up = await fetch(`${env.base}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'application/x-apple-diskimage',
        'x-attachment-name': 'hub-installer.dmg',
      },
      body: dmgBytes,
    })
    assert.equal(up.status, 201)
    const att = ((await up.json()) as { attachment: any }).attachment
    const attTick = await env.http('POST', '/api/v1/files/download-ticket', {
      body: { kind: 'attachment', attachmentId: att.id },
    })
    assert.equal(attTick.status, 200, JSON.stringify(attTick.body))
    assert.equal(attTick.body.sha256, att.sha256)
    const attDl = await fetch(`${env.base}${attTick.body.url}`)
    assert.equal(attDl.status, 200)
    assert.equal(attDl.headers.get('x-content-sha256'), att.sha256)
    assert.equal(Buffer.compare(Buffer.from(await attDl.arrayBuffer()), dmgBytes), 0)
  } finally {
    dev.handlers.set('node.file.stat', origStat)
    dev.handlers.set('node.file.read_chunk', origChunk)
  }
})

test('GET /files/raw uses single-RPC read_chunk fast path (zero pre-stat), emits x-file-* metadata headers, and honors If-None-Match 304', async () => {
  reset()
  await dev.upsertSession('fs-fast')
  const txt = Buffer.from('export const fast = true\n', 'utf8')
  binaryFiles.set('/repo/fast.ts', { buf: txt, mtimeMs: 1_700_000_009_999, mimeType: 'text/typescript; charset=utf-8' })

  // 1. Full inline fetch: MUST NOT call node.file.stat (1 RPC total!)
  const r1 = await fetch(`${env.base}/api/v1/sessions/fs-fast/files/raw?path=${encodeURIComponent('/repo/fast.ts')}`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  })
  assert.equal(r1.status, 200)
  assert.equal(statCalls.length, 0, 'inline /files/raw should skip redundant node.file.stat')
  assert.equal(chunkCalls.length, 1, 'small file should complete in 1 read_chunk RPC')
  assert.equal(r1.headers.get('x-file-size'), String(txt.length))
  assert.equal(r1.headers.get('x-file-mtime'), '1700000009999')
  assert.equal(decodeURIComponent(r1.headers.get('x-file-path') ?? ''), '/repo/fast.ts')
  const etag = r1.headers.get('etag')
  assert.ok(etag, 'ETag header must be set')
  assert.equal(Buffer.compare(Buffer.from(await r1.arrayBuffer()), txt), 0)

  // 2. Conditional revalidation with matching If-None-Match returns 304 Not Modified with empty body
  const r304 = await fetch(`${env.base}/api/v1/sessions/fs-fast/files/raw?path=${encodeURIComponent('/repo/fast.ts')}`, {
    headers: { authorization: `Bearer ${ADMIN}`, 'if-none-match': etag! },
  })
  assert.equal(r304.status, 304)
  assert.equal((await r304.arrayBuffer()).byteLength, 0)
  assert.equal(statCalls.length, 0)

  // 3. Explicit byte range also skips pre-stat
  const rRange = await fetch(`${env.base}/api/v1/sessions/fs-fast/files/raw?path=${encodeURIComponent('/repo/fast.ts')}`, {
    headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=0-5' },
  })
  assert.equal(rRange.status, 206)
  assert.equal(statCalls.length, 0, 'explicit bytes=start-end Range should skip pre-stat')
  assert.equal(await rRange.text(), 'export')
})

test('POST /sessions/:id/files/reveal & /devices/:id/files/reveal forward valid paths and reject control chars/traversal', async () => {
  reset()
  await dev.upsertSession('fs-reveal')

  const r1 = await env.http('POST', '/api/v1/sessions/fs-reveal/files/reveal', { body: { path: '/repo/index.html' } })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.deepEqual(r1.body, { path: '/repo/index.html', revealed: true, platform: 'darwin' })
  assert.deepEqual(revealCalls, [{ path: '/repo/index.html' }])

  const r2 = await env.http('POST', `/api/v1/devices/${encodeURIComponent(devId)}/files/reveal`, { body: { path: 'C:\\Users\\Alice\\demo\\index.html' } })
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  assert.equal(revealCalls.length, 2)
  assert.deepEqual(revealCalls[1], { path: 'C:\\Users\\Alice\\demo\\index.html' })

  // Control characters, empty path, and traversal are rejected before reaching the device.
  for (const bad of ['', '/repo/../etc/passwd', '/repo/a\x00b', '/repo/a\x1bb', '/repo/a\nb']) {
    const res = await env.http('POST', `/api/v1/devices/${encodeURIComponent(devId)}/files/reveal`, { body: { path: bad } })
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.status}`)
  }
  assert.equal(revealCalls.length, 2)

  // Unsupported / headless device error passes through cleanly.
  revealError = { code: 'E_UNSUPPORTED_METHOD' }
  const unsupported = await env.http('POST', '/api/v1/sessions/fs-reveal/files/reveal', { body: { path: '/repo/index.html' } })
  assert.ok(unsupported.status >= 400)
  assert.equal(unsupported.body.error.code, 'E_UNSUPPORTED_METHOD')
})
