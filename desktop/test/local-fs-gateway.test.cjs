'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { createLocalFsGateway, hasProxyForwardingHeaders, matchLocalFsRoute } = require('../src/local-fs-gateway.cjs')
const { createSetupRuntime } = require('../src/setup.cjs')

function makeMockDirectNode(rootDir, opts = {}) {
  const created = []
  const chunkCalls = []
  const assertSafe = (p) => {
    const clean = p === '~' ? rootDir : p.startsWith('~/') ? path.join(rootDir, p.slice(2)) : p
    if (clean.includes('.ssh') || clean.includes('..')) {
      const err = new Error('access to sensitive path is forbidden')
      err.code = 'E_FORBIDDEN'
      throw err
    }
    return clean
  }
  return {
    created,
    chunkCalls,
    listWorkspaces() {
      return { defaultCwd: rootDir, cwd: rootDir, permissionMode: 'write', recentProjects: [rootDir], home: rootDir }
    },
    async browseWorkspace(p) {
      const target = p.path ? assertSafe(p.path) : rootDir
      const entries = fs.readdirSync(target, { withFileTypes: true })
        .filter((e) => e.isDirectory() && (p.showHidden || !e.name.startsWith('.')))
        .map((e) => ({ name: e.name, path: path.join(target, e.name), ...(e.name.startsWith('.') ? { hidden: true } : {}) }))
      return { path: target, home: rootDir, crumbs: [{ name: path.basename(target), path: target }], entries }
    },
    async createWorkspace(p) {
      const parent = p.parent ? assertSafe(p.parent) : rootDir
      const cwd = path.join(parent, p.name)
      fs.mkdirSync(cwd, { recursive: true })
      created.push(cwd)
      return { cwd }
    },
    async listFiles(p) {
      const target = assertSafe(p.path)
      const entries = fs.readdirSync(target, { withFileTypes: true }).map((e) => ({
        name: e.name,
        kind: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
      }))
      return { path: target, entries, truncated: false }
    },
    async statFile(p) {
      const target = assertSafe(p.path)
      let st
      try { st = fs.statSync(target) } catch {
        const err = new Error('file does not exist')
        err.code = 'E_NOT_FOUND'
        throw err
      }
      return {
        path: target,
        kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other',
        size: st.isFile() ? st.size : 0,
        mtimeMs: Math.floor(st.mtimeMs),
      }
    },
    async readFile(p) {
      const target = assertSafe(p.path)
      const buf = fs.readFileSync(target)
      const slice = p.maxBytes ? buf.subarray(0, p.maxBytes) : buf
      return { path: target, text: slice.toString('utf8'), bytes: slice.length, truncated: slice.length < buf.length }
    },
    async readFileChunk(p) {
      const target = assertSafe(p.path)
      chunkCalls.push(p)
      let st
      try { st = fs.statSync(target) } catch {
        const err = new Error('file does not exist')
        err.code = 'E_NOT_FOUND'
        throw err
      }
      if (!st.isFile()) {
        const err = new Error('path is not a regular file')
        err.code = 'E_VALIDATION'
        err.details = { path: target, kind: st.isDirectory() ? 'dir' : 'other' }
        throw err
      }
      if (opts.mutateOnSecondChunk && p.offset > 0) {
        fs.writeFileSync(target, Buffer.concat([fs.readFileSync(target), Buffer.from('CHANGED')]))
        st = fs.statSync(target)
      }
      const fd = fs.openSync(target, 'r')
      try {
        const toRead = Math.max(0, Math.min(p.length, st.size - p.offset))
        const buf = Buffer.alloc(toRead)
        const n = toRead > 0 ? fs.readSync(fd, buf, 0, toRead, p.offset) : 0
        if (opts.shortNonEofOnSecondChunk && p.offset > 0 && n > 16) {
          return {
            path: target,
            offset: p.offset,
            bytesRead: 16,
            size: st.size,
            mtimeMs: Math.floor(st.mtimeMs),
            eof: false,
            contentBase64: buf.subarray(0, 16).toString('base64'),
          }
        }
        return {
          path: target,
          offset: p.offset,
          bytesRead: n,
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          eof: p.offset + n >= st.size || n === 0,
          contentBase64: buf.subarray(0, n).toString('base64'),
        }
      } finally {
        fs.closeSync(fd)
      }
    },
  }
}

async function startHarness({ localNode, sshNode, initialToken = 'tok_client_secret_123' }) {
  let activeToken = initialToken
  const upstreamHits = []

  // Simulated Cloud Hub server to prove ZERO hits for local/SSH direct calls and intact forwarding for cross-machine calls
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      upstreamHits.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body })
      if (req.headers.authorization !== `Bearer ${activeToken}` && !req.url.includes('ticket=hub_ticket_ok')) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_UNAUTHENTICATED', message: 'hub auth failed' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-aa-upstream': 'cloud-hub' })
      res.end(JSON.stringify({ proxied: true, method: req.method, url: req.url, body }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port
  const target = `http://127.0.0.1:${upstreamPort}`

  const localFs = createLocalFsGateway({
    getAuthTokens: () => (activeToken ? [activeToken] : []),
    resolveDirectDevice: async (deviceId) => {
      if (deviceId === 'dev_local_mac' && localNode) return { kind: 'local', node: localNode }
      if (deviceId === 'dev_ssh_gpu' && sshNode) return { kind: 'ssh-relay', node: sshNode }
      return null
    },
  })

  // Simulated Desktop gateway server mirroring setup.cjs loopback vs non-loopback separation
  const gateway = http.createServer((req, res) => {
    const isLoopbackReq = req.headers['x-test-simulate-external'] !== '1'
    const u = new URL(req.url, 'http://127.0.0.1')
    const forward = (bufferedBody) => {
      const dst = new URL(target + u.pathname + u.search)
      const headers = { ...req.headers, host: dst.host }
      if (bufferedBody !== undefined) {
        delete headers['transfer-encoding']
        headers['content-length'] = String(bufferedBody.length)
      }
      const proxy = http.request(dst, { method: req.method, headers }, (r) => {
        res.writeHead(r.statusCode, r.headers)
        r.pipe(res)
      })
      if (bufferedBody !== undefined) proxy.end(bufferedBody)
      else if (req.complete && req.readableEnded) proxy.end()
      else req.pipe(proxy)
    }
    if (isLoopbackReq && localFs.isCandidate(req.method, u.pathname)) {
      void localFs.tryHandle(req, res, u).then((r) => {
        if (!r?.handled) forward(r?.bufferedBody)
      })
      return
    }
    forward(undefined)
  })
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r))
  const gatewayPort = gateway.address().port

  return {
    base: `http://127.0.0.1:${gatewayPort}`,
    upstreamHits,
    localFs,
    setToken: (t) => { activeToken = t },
    close: async () => {
      try { gateway.closeAllConnections?.() } catch { /* ignore */ }
      try { upstream.closeAllConnections?.() } catch { /* ignore */ }
      await new Promise((r) => gateway.close(r))
      await new Promise((r) => upstream.close(r))
    },
  }
}

test('matchLocalFsRoute rejects encoded traversal and invalid deviceIds', () => {
  assert.equal(matchLocalFsRoute('GET', '/api/v1/devices/dev_1/files/raw')?.kind, 'files_raw')
  assert.equal(matchLocalFsRoute('HEAD', '/api/v1/devices/dev_1/files/raw')?.kind, 'files_raw')
  assert.equal(matchLocalFsRoute('GET', '/api/v1/devices/dev_1/workspaces/browse')?.kind, 'workspaces_browse')
  assert.equal(matchLocalFsRoute('POST', '/api/v1/devices/dev_1/workspaces')?.kind, 'workspaces_create')
  assert.equal(matchLocalFsRoute('POST', '/api/v1/files/download-ticket')?.kind, 'download_ticket')
  assert.equal(matchLocalFsRoute('GET', '/api/v1/devices/..%2fetc/files/raw'), null)
  assert.equal(matchLocalFsRoute('GET', '/api/v1/devices/%2e%2e/workspaces'), null)
  assert.equal(matchLocalFsRoute('DELETE', '/api/v1/devices/dev_1/files/raw'), null)
})

test('local-fs-gateway serves local & SSH-relay workspaces, files, Range 206, ETag 304, multi-chunk streaming, and download tickets with ZERO Cloud Hub hits', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-lfgw-')))
  const localRoot = path.join(tmp, 'local')
  const sshRoot = path.join(tmp, 'ssh')
  fs.mkdirSync(path.join(localRoot, 'sub'), { recursive: true })
  fs.mkdirSync(path.join(localRoot, '.hidden'), { recursive: true })
  fs.mkdirSync(path.join(sshRoot, 'repo'), { recursive: true })

  const smallFile = path.join(localRoot, 'hello.txt')
  fs.writeFileSync(smallFile, 'Hello Direct Local World!')

  // Large file (> 2 chunks of 512 KiB) to test multi-chunk streaming pipeline
  const largeFile = path.join(localRoot, 'large.bin')
  const largeBuf = crypto.randomBytes(1_200_000)
  fs.writeFileSync(largeFile, largeBuf)

  const sshFile = path.join(sshRoot, 'repo', 'notes.md')
  fs.writeFileSync(sshFile, '# SSH Direct Markdown\n')

  const localNode = makeMockDirectNode(localRoot)
  const sshNode = makeMockDirectNode(sshRoot)
  const h = await startHarness({ localNode, sshNode })
  const authHeader = { authorization: 'Bearer tok_client_secret_123' }

  try {
    // 1. Local workspace list, browse, create -> ZERO upstream hits
    const wsList = await fetch(`${h.base}/api/v1/devices/dev_local_mac/workspaces`, { headers: authHeader })
    assert.equal(wsList.status, 200)
    assert.equal(wsList.headers.get('x-aa-transport'), 'direct-local')
    assert.equal((await wsList.json()).defaultCwd, localRoot)

    const wsBrowse = await fetch(`${h.base}/api/v1/devices/dev_local_mac/workspaces/browse?path=${encodeURIComponent(localRoot)}&showHidden=1`, { headers: authHeader })
    assert.equal(wsBrowse.status, 200)
    assert.equal(wsBrowse.headers.get('x-aa-transport'), 'direct-local')
    const browseJson = await wsBrowse.json()
    assert.ok(browseJson.entries.some((e) => e.name === '.hidden'))
    assert.ok(browseJson.entries.some((e) => e.name === 'sub'))

    const wsCreate = await fetch(`${h.base}/api/v1/devices/dev_local_mac/workspaces`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'new-folder', parent: localRoot }),
    })
    assert.equal(wsCreate.status, 200)
    assert.equal(wsCreate.headers.get('x-aa-transport'), 'direct-local')
    assert.equal((await wsCreate.json()).cwd, path.join(localRoot, 'new-folder'))

    // 2. Local files list (`.` -> `~`), stat, legacy read, chunk, HEAD, raw, ETag 304, Range 206, suffix Range, 416
    const fListDot = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/list?path=.`, { headers: authHeader })
    assert.equal(fListDot.status, 200)
    assert.equal((await fListDot.json()).path, localRoot)

    const fStat = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/stat?path=${encodeURIComponent(smallFile)}`, { headers: authHeader })
    assert.equal(fStat.status, 200)
    assert.equal((await fStat.json()).size, 25)

    const fRead = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files?path=${encodeURIComponent(smallFile)}&maxBytes=5`, { headers: authHeader })
    assert.equal(fRead.status, 200)
    assert.deepEqual(await fRead.json(), { path: smallFile, text: 'Hello', bytes: 5, truncated: true })

    const fHead = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, { method: 'HEAD', headers: authHeader })
    assert.equal(fHead.status, 200)
    assert.equal(fHead.headers.get('accept-ranges'), 'bytes')
    assert.equal(fHead.headers.get('content-length'), '25')
    assert.equal(fHead.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(fHead.headers.get('content-security-policy'), "default-src 'none'; sandbox")

    const fRaw = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, { headers: authHeader })
    assert.equal(fRaw.status, 200)
    const etag = fRaw.headers.get('etag')
    assert.ok(etag)
    assert.equal(await fRaw.text(), 'Hello Direct Local World!')

    const f304 = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      headers: { ...authHeader, 'if-none-match': etag },
    })
    assert.equal(f304.status, 304)

    const fRange = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      headers: { ...authHeader, range: 'bytes=6-11' },
    })
    assert.equal(fRange.status, 206)
    assert.equal(fRange.headers.get('content-range'), 'bytes 6-11/25')
    assert.equal(await fRange.text(), 'Direct')

    const fSuffix = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      headers: { ...authHeader, range: 'bytes=-6' },
    })
    assert.equal(fSuffix.status, 206)
    assert.equal(await fSuffix.text(), 'World!')

    const f416 = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      headers: { ...authHeader, range: 'bytes=999-1000' },
    })
    assert.equal(f416.status, 416)

    // 3. Multi-chunk binary streaming matches SHA-256 byte-for-byte
    const fLarge = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(largeFile)}`, { headers: authHeader })
    assert.equal(fLarge.status, 200)
    const gotLarge = Buffer.from(await fLarge.arrayBuffer())
    assert.equal(gotLarge.length, largeBuf.length)
    assert.equal(crypto.createHash('sha256').update(gotLarge).digest('hex'), crypto.createHash('sha256').update(largeBuf).digest('hex'))

    // 4. Local download ticket: issue + single-use redeem + replay rejection + wrong-path rejection
    const tickRes = await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: smallFile }),
    })
    assert.equal(tickRes.status, 200)
    assert.equal(tickRes.headers.get('x-aa-transport'), 'direct-local')
    const tick = await tickRes.json()
    assert.ok(tick.ticket.startsWith('lt_'))

    // Wrong path with valid ticket must fail 401 and consume ticket
    const wrongPath = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(largeFile)}&download=1&ticket=${encodeURIComponent(tick.ticket)}`)
    assert.equal(wrongPath.status, 401)

    // Fresh ticket works once, then replay returns 401
    const tick2 = await (await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: smallFile }),
    })).json()
    const dlOk = await fetch(`${h.base}${tick2.url}`)
    assert.equal(dlOk.status, 200)
    assert.match(dlOk.headers.get('content-disposition') || '', /^attachment;/)
    assert.equal(await dlOk.text(), 'Hello Direct Local World!')

    const dlReplay = await fetch(`${h.base}${tick2.url}`)
    assert.equal(dlReplay.status, 401)

    // Token rotation immediately invalidates previously issued local tickets
    const tick3 = await (await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: smallFile }),
    })).json()
    h.setToken('tok_rotated_new')
    const dlAfterRotate = await fetch(`${h.base}${tick3.url}`)
    assert.equal(dlAfterRotate.status, 401)
    h.setToken('tok_client_secret_123')

    // 5. Locally-relayed SSH device routes directly with x-aa-transport: direct-ssh-relay
    const sshBrowse = await fetch(`${h.base}/api/v1/devices/dev_ssh_gpu/workspaces/browse?path=${encodeURIComponent(sshRoot)}`, { headers: authHeader })
    assert.equal(sshBrowse.status, 200)
    assert.equal(sshBrowse.headers.get('x-aa-transport'), 'direct-ssh-relay')

    const sshRaw = await fetch(`${h.base}/api/v1/devices/dev_ssh_gpu/files/raw?path=${encodeURIComponent(sshFile)}`, { headers: authHeader })
    assert.equal(sshRaw.status, 200)
    assert.equal(sshRaw.headers.get('x-aa-transport'), 'direct-ssh-relay')
    assert.equal(await sshRaw.text(), '# SSH Direct Markdown\n')

    // 6. Sensitive paths & directory read errors are enforced locally without leaking
    const sensitive = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent('/Users/test/.ssh/id_rsa')}`, { headers: authHeader })
    assert.equal(sensitive.status, 403)

    const dirRaw = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(localRoot)}`, { headers: authHeader })
    assert.equal(dirRaw.status, 400)
    assert.equal((await dirRaw.json()).error.details.kind, 'dir')

    // Assert ZERO requests reached the simulated Cloud Hub throughout ALL local + SSH-relay operations!
    assert.equal(h.upstreamHits.length, 0, `expected 0 Cloud Hub requests, got ${JSON.stringify(h.upstreamHits)}`)

    // 7. Cross-machine & security boundary requests MUST pass through to Cloud Hub intact!
    // (a) Another paired remote computer
    const remoteBrowse = await fetch(`${h.base}/api/v1/devices/dev_other_pc/workspaces/browse?path=/srv`, { headers: authHeader })
    assert.equal(remoteBrowse.status, 200)
    assert.equal(remoteBrowse.headers.get('x-aa-upstream'), 'cloud-hub')

    // (b) Download ticket for another paired remote computer preserves JSON body cleanly
    const remoteTick = await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', deviceId: 'dev_other_pc', path: '/srv/a.txt' }),
    })
    assert.equal(remoteTick.status, 200)
    const remoteTickBody = await remoteTick.json()
    assert.equal(remoteTickBody.proxied, true)
    assert.deepEqual(JSON.parse(remoteTickBody.body), { kind: 'device', deviceId: 'dev_other_pc', path: '/srv/a.txt' })

    // (c) Attachment download ticket passes through with body intact
    const attTick = await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'attachment', attachmentId: 'att_123' }),
    })
    assert.equal(attTick.status, 200)
    assert.deepEqual(JSON.parse((await attTick.json()).body), { kind: 'attachment', attachmentId: 'att_123' })

    // (d) Unauthenticated / wrong token request MUST NEVER be served locally (hits Hub -> 401)
    const unauth = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      headers: { authorization: 'Bearer wrong_token' },
    })
    assert.equal(unauth.status, 401)

    // (e) Hub-issued ticket (non-lt_ prefix) is NOT intercepted locally
    const hubTickRes = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}&ticket=hub_ticket_ok`)
    assert.equal(hubTickRes.status, 200)
    assert.equal(hubTickRes.headers.get('x-aa-upstream'), 'cloud-hub')

    // (f) Non-loopback (external/LAN mobile) request MUST bypass local direct fast-path and go to Hub
    const extRes = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      headers: { ...authHeader, 'x-test-simulate-external': '1' },
    })
    assert.equal(extRes.status, 200)
    assert.equal(extRes.headers.get('x-aa-upstream'), 'cloud-hub')
    assert.equal(h.upstreamHits.length, 6)
  } finally {
    await h.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('local-fs-gateway hardens HEAD parity, strict query/body validation, 413 socket close, stream abort on short chunk/mutation, and proxy header bypass', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-lfgw-sec-')))
  const localRoot = path.join(tmp, 'local')
  fs.mkdirSync(localRoot, { recursive: true })
  const smallFile = path.join(localRoot, 'hello.txt')
  fs.writeFileSync(smallFile, 'Hello Direct Local World!')
  const largeFile = path.join(localRoot, 'large.bin')
  fs.writeFileSync(largeFile, crypto.randomBytes(1_200_000))

  const shortNode = makeMockDirectNode(localRoot, { shortNonEofOnSecondChunk: true })
  const h = await startHarness({ localNode: shortNode })
  const authHeader = { authorization: 'Bearer tok_client_secret_123' }

  try {
    // 1. HEAD enforces Range (206 & 416) and If-None-Match (304)
    const headBase = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      method: 'HEAD',
      headers: authHeader,
    })
    assert.equal(headBase.status, 200)
    const etag = headBase.headers.get('etag')
    assert.ok(etag)

    const headRange = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      method: 'HEAD',
      headers: { ...authHeader, range: 'bytes=6-11' },
    })
    assert.equal(headRange.status, 206)
    assert.equal(headRange.headers.get('content-range'), 'bytes 6-11/25')
    assert.equal(headRange.headers.get('content-length'), '6')

    const head416 = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      method: 'HEAD',
      headers: { ...authHeader, range: 'bytes=999-1000' },
    })
    assert.equal(head416.status, 416)

    const head304 = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
      method: 'HEAD',
      headers: { ...authHeader, 'if-none-match': etag },
    })
    assert.equal(head304.status, 304)

    // 2. HEAD with ?ticket=lt_... returns 405 WITHOUT burning the single-use ticket
    const tickRes = await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: smallFile }),
    })
    assert.equal(tickRes.status, 200)
    const tick = await tickRes.json()
    const headTicket = await fetch(`${h.base}${tick.url}`, { method: 'HEAD' })
    assert.equal(headTicket.status, 405)
    assert.equal(headTicket.headers.get('allow'), 'GET')
    const getTicketAfterHead = await fetch(`${h.base}${tick.url}`)
    assert.equal(getTicketAfterHead.status, 200)
    assert.equal(await getTicketAfterHead.text(), 'Hello Direct Local World!')

    // 3. Invalid `download` query param and extra keys on download-ticket are rejected 400
    const badDownloadFlag = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}&download=yes`, {
      headers: authHeader,
    })
    assert.equal(badDownloadFlag.status, 400)
    assert.equal((await badDownloadFlag.json()).error.code, 'E_VALIDATION')

    const extraKeyTick = await fetch(`${h.base}/api/v1/files/download-ticket`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: smallFile, unexpected: true }),
    })
    assert.equal(extraKeyTick.status, 400)
    assert.equal((await extraKeyTick.json()).error.code, 'E_VALIDATION')

    // 4. Oversized body (>16 KiB) on workspaces_create returns 413 with connection: close (no upstream leak)
    const bigPayload = JSON.stringify({ name: 'x'.repeat(20_000), parent: localRoot })
    const bigWs = await fetch(`${h.base}/api/v1/devices/dev_local_mac/workspaces`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: bigPayload,
    })
    assert.equal(bigWs.status, 413)
    assert.equal(bigWs.headers.get('connection'), 'close')
    assert.equal((await bigWs.json()).error.code, 'E_PAYLOAD_TOO_LARGE')

    // 5. Short non-EOF mid-stream chunk MUST abort the HTTP stream rather than resolving truncated 200
    await assert.rejects(async () => {
      const r = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(largeFile)}`, {
        headers: authHeader,
      })
      await r.arrayBuffer()
    })

    // Zero upstream Cloud Hub hits so far!
    assert.equal(h.upstreamHits.length, 0)

    // 6. Requests carrying reverse-proxy forwarding headers bypass localFsGateway -> upstream Hub
    assert.equal(hasProxyForwardingHeaders({ 'x-forwarded-for': '203.0.113.5' }), true)
    assert.equal(hasProxyForwardingHeaders({ 'tailscale-user-login': 'alice@example.com' }), true)
    assert.equal(hasProxyForwardingHeaders({ host: '127.0.0.1:12345' }), false)
    for (const hdr of [
      { 'x-forwarded-for': '203.0.113.5' },
      { 'tailscale-user-login': 'alice@example.com' },
      { forwarded: 'for=203.0.113.5' },
    ]) {
      const proxied = await fetch(`${h.base}/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(smallFile)}`, {
        headers: { ...authHeader, ...hdr },
      })
      assert.equal(proxied.status, 200)
      assert.equal(proxied.headers.get('x-aa-upstream'), 'cloud-hub')
    }
    assert.equal(h.upstreamHits.length, 3)
  } finally {
    await h.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('setup.cjs live gateway integration: loopback direct local zero-Hub hits, Host/Origin 403, proxy-header & cross-machine bypass, and disconnect ticket purge', async (t) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-setup-lfgw-')))
  const userDataDir = path.join(tmpDir, 'userData')
  const homeDir = path.join(tmpDir, 'home')
  const webDir = path.join(tmpDir, 'web')
  const localRoot = path.join(tmpDir, 'workspace')
  fs.mkdirSync(userDataDir, { recursive: true })
  fs.mkdirSync(homeDir, { recursive: true })
  fs.mkdirSync(webDir, { recursive: true })
  fs.mkdirSync(path.join(localRoot, 'project-alpha'), { recursive: true })
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>AA</title>')
  const targetFile = path.join(localRoot, 'project-alpha', 'spec.md')
  fs.writeFileSync(targetFile, '# Live Setup Direct Read\n')

  const upstreamHits = []
  const upstreamSrv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      upstreamHits.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json', 'x-aa-upstream': 'cloud-hub' })
      res.end(JSON.stringify({ proxied: true, url: req.url }))
    })
  })
  await new Promise((r) => upstreamSrv.listen(0, '127.0.0.1', r))
  const upstreamPort = upstreamSrv.address().port

  const clientToken = 'tok_setup_live_client_abcdef123456'
  const secretsPayload = JSON.stringify({
    mode: 'remote',
    target: `http://127.0.0.1:${upstreamPort}`,
    clientToken,
    device: {
      deviceId: 'dev_local_mac',
      deviceToken: 'tok_dev_1',
      hubUrl: `ws://127.0.0.1:${upstreamPort}/api/v1/link`,
    },
  })
  const secretPath = path.join(userDataDir, 'setup-secrets.bin')
  fs.writeFileSync(secretPath, secretsPayload)

  const localNode = makeMockDirectNode(localRoot)
  const fakeManager = {
    storage: {
      resolve: () => ({
        home: { path: path.join(homeDir, 'home') },
        vault: { path: path.join(homeDir, 'vault') },
        workspace: { path: localRoot },
      }),
    },
    status: () => ({ state: 'online', deviceId: 'dev_local_mac' }),
    getDirectNode: (id) => (id === 'dev_local_mac' ? localNode : undefined),
    start: async () => {},
    stop: async () => {},
    adoptDevice: async () => {},
    observeVault: () => {},
    resetDiscoveryAgent: () => {},
  }

  const setup = createSetupRuntime({
    app: {
      getPath: (key) => (key === 'userData' ? userDataDir : homeDir),
      getAppPath: () => path.resolve(__dirname, '..'),
      getVersion: () => '0.2.0-test',
      isPackaged: false,
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(String(s), 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8'),
    },
    webIndex: path.join(webDir, 'index.html'),
    getManager: async () => fakeManager,
    hasManager: () => true,
  })

  t.after(async () => {
    await setup.shutdown().catch(() => undefined)
    try { upstreamSrv.closeAllConnections?.() } catch { /* ignore */ }
    await new Promise((r) => upstreamSrv.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const gwOrigin = await setup.prepareShell()
  const gwPort = Number(new URL(gwOrigin).port)
  const rawReq = ({ reqPath, method = 'GET', headers = {}, body }) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gwPort, path: reqPath, method, headers, agent: false }, (res) => {
      const bufs = []
      res.on('data', (c) => bufs.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.end(body)
    else req.end()
  })

  const authHeaders = { host: `127.0.0.1:${gwPort}`, authorization: `Bearer ${clientToken}` }

  // 1. Direct local workspace browse, raw file read, and download-ticket execute with ZERO Cloud Hub hits
  const browse = await rawReq({
    reqPath: `/api/v1/devices/dev_local_mac/workspaces/browse?path=${encodeURIComponent(localRoot)}`,
    headers: authHeaders,
  })
  assert.equal(browse.status, 200)
  assert.equal(browse.headers['x-aa-transport'], 'direct-local')
  assert.ok(JSON.parse(browse.body).entries.some((e) => e.name === 'project-alpha'))

  const fileRead = await rawReq({
    reqPath: `/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(targetFile)}`,
    headers: authHeaders,
  })
  assert.equal(fileRead.status, 200)
  assert.equal(fileRead.headers['x-aa-transport'], 'direct-local')
  assert.equal(fileRead.body, '# Live Setup Direct Read\n')

  const tickResp = await rawReq({
    reqPath: '/api/v1/files/download-ticket',
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: targetFile }),
  })
  assert.equal(tickResp.status, 200)
  assert.equal(tickResp.headers['x-aa-transport'], 'direct-local')
  const tick1 = JSON.parse(tickResp.body)
  const dlResp = await rawReq({ reqPath: tick1.url, headers: { host: `127.0.0.1:${gwPort}` } })
  assert.equal(dlResp.status, 200)
  assert.equal(dlResp.headers['x-aa-transport'], 'direct-local')
  assert.equal(dlResp.body, '# Live Setup Direct Read\n')

  // 2. Host & Origin allowlist boundaries STILL reject forged requests with 403 before localFsGateway
  const badHost = await rawReq({
    reqPath: `/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(targetFile)}`,
    headers: { host: 'evil.example.com', authorization: `Bearer ${clientToken}` },
  })
  assert.equal(badHost.status, 403)

  const badOrigin = await rawReq({
    reqPath: `/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(targetFile)}`,
    headers: { ...authHeaders, origin: 'https://evil.example.com' },
  })
  assert.equal(badOrigin.status, 403)

  assert.equal(upstreamHits.length, 0, 'zero Cloud Hub hits expected for direct local & rejected requests')

  // 3. Reverse-proxy forwarding headers on loopback MUST bypass localFsGateway to upstream Hub
  const forwardedBypass = await rawReq({
    reqPath: `/api/v1/devices/dev_local_mac/files/raw?path=${encodeURIComponent(targetFile)}`,
    headers: { ...authHeaders, 'x-forwarded-for': '198.51.100.22' },
  })
  assert.equal(forwardedBypass.status, 200)
  assert.equal(forwardedBypass.headers['x-aa-upstream'], 'cloud-hub')

  // 4. Cross-machine remote device MUST pass through to upstream Cloud Hub
  const remoteDev = await rawReq({
    reqPath: '/api/v1/devices/dev_other_pc/workspaces/browse?path=/srv',
    headers: authHeaders,
  })
  assert.equal(remoteDev.status, 200)
  assert.equal(remoteDev.headers['x-aa-upstream'], 'cloud-hub')
  assert.equal(upstreamHits.length, 2)

  // 5. disconnect() MUST purge in-memory local download tickets even if re-connected with the same clientToken
  const preDiscTick = JSON.parse((await rawReq({
    reqPath: '/api/v1/files/download-ticket',
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'device', deviceId: 'dev_local_mac', path: targetFile }),
  })).body)
  assert.ok(preDiscTick.ticket.startsWith('lt_'))

  await setup.disconnect()
  // Re-seed identical remote credentials & prepareShell to prove the ticket Map itself was cleared
  fs.writeFileSync(secretPath, secretsPayload)
  await setup.prepareShell()
  const staleTicketUse = await rawReq({ reqPath: preDiscTick.url, headers: { host: `127.0.0.1:${gwPort}` } })
  assert.equal(staleTicketUse.status, 401)
})
