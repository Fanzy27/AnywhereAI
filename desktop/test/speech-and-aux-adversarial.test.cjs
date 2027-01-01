'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const {
  installMicrophonePermissions,
  requestMicPermission,
} = require('../src/microphone-permissions.cjs')
const {
  createLocalSpeechManager,
  registerLocalSpeechIpc,
} = require('../src/local-speech.cjs')
const { browserUrl, createBrowserHost } = require('../src/browser-host.cjs')
const {
  sanitizeDownloadFilename,
  isAllowedDownloadUrl,
  registerDownloadIpc,
} = require('../src/downloads.cjs')
const { createSessionLog } = require('../src/session-log.cjs')
const { resolveTerminalCwd, registerLocalTerminal } = require('../src/local-terminal.cjs')

function makeValidWav(sampleCount = 1600) {
  const buf = Buffer.alloc(44 + sampleCount * 2)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + sampleCount * 2, 4)
  buf.write('WAVEfmt ', 8, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(sampleCount * 2, 40)
  return buf
}

// =========================================================================
// 1. Microphone Permissions & Local Speech
// =========================================================================

test('microphone-permissions: denies notifications & clipboard-sanitized-write for subframes, foreign origins, and non-main WebContents', async () => {
  let checkHandler
  let reqHandler
  const fakeSession = {
    setPermissionCheckHandler(fn) { checkHandler = fn },
    setPermissionRequestHandler(fn) { reqHandler = fn },
  }
  const mainWc = { getURL: () => 'http://127.0.0.1:41234/' }
  const otherWc = { getURL: () => 'http://127.0.0.1:41234/' }
  const fakeWin = { webContents: mainWc, isDestroyed: () => false }
  const isAppUrl = (u) => u.startsWith('http://127.0.0.1:41234')

  installMicrophonePermissions({
    session: fakeSession,
    getWindow: () => fakeWin,
    isAppUrl,
    systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
    platform: 'darwin',
  })

  const req = (wc, perm, details) => new Promise((r) => reqHandler(wc, perm, r, details))

  // Main window main frame on app origin -> allowed
  assert.equal(checkHandler(mainWc, 'notifications', 'http://127.0.0.1:41234/', { isMainFrame: true }), true)
  assert.equal(checkHandler(mainWc, 'clipboard-sanitized-write', 'http://127.0.0.1:41234/', { isMainFrame: true }), true)
  assert.equal(checkHandler(mainWc, 'clipboard-read', 'http://127.0.0.1:41234/', { isMainFrame: true }), true)
  assert.equal(checkHandler(mainWc, 'fullscreen', 'http://127.0.0.1:41234/', { isMainFrame: true }), true)
  assert.equal(await req(mainWc, 'notifications', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/' }), true)
  assert.equal(await req(mainWc, 'clipboard-read', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/' }), true)
  assert.equal(await req(mainWc, 'fullscreen', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/' }), true)

  // Sandboxed HTML iframe (subframe), foreign origin, or other WebContents -> MUST BE DENIED!
  assert.equal(checkHandler(mainWc, 'notifications', 'http://127.0.0.1:41234/', { isMainFrame: false }), false)
  assert.equal(checkHandler(mainWc, 'clipboard-sanitized-write', 'http://127.0.0.1:41234/', { isMainFrame: false }), false)
  assert.equal(checkHandler(mainWc, 'clipboard-read', 'http://127.0.0.1:41234/', { isMainFrame: false }), false)
  assert.equal(checkHandler(mainWc, 'fullscreen', 'http://127.0.0.1:41234/', { isMainFrame: false }), false)
  assert.equal(checkHandler(mainWc, 'notifications', 'https://evil.example/', { isMainFrame: true }), false)
  assert.equal(checkHandler(mainWc, 'clipboard-read', 'https://evil.example/', { isMainFrame: true }), false)
  assert.equal(checkHandler(mainWc, 'fullscreen', 'https://evil.example/', { isMainFrame: true }), false)
  assert.equal(checkHandler(otherWc, 'clipboard-sanitized-write', 'http://127.0.0.1:41234/', { isMainFrame: true }), false)
  assert.equal(checkHandler(otherWc, 'clipboard-read', 'http://127.0.0.1:41234/', { isMainFrame: true }), false)
  assert.equal(checkHandler(otherWc, 'fullscreen', 'http://127.0.0.1:41234/', { isMainFrame: true }), false)
  assert.equal(await req(mainWc, 'notifications', { isMainFrame: false, requestingUrl: 'http://127.0.0.1:41234/' }), false)
  assert.equal(await req(mainWc, 'clipboard-sanitized-write', { isMainFrame: true, requestingUrl: 'https://evil.example/' }), false)
  assert.equal(await req(mainWc, 'clipboard-read', { isMainFrame: false, requestingUrl: 'http://127.0.0.1:41234/' }), false)
  assert.equal(await req(mainWc, 'clipboard-read', { isMainFrame: true, requestingUrl: 'https://evil.example/' }), false)
  assert.equal(await req(mainWc, 'fullscreen', { isMainFrame: false, requestingUrl: 'http://127.0.0.1:41234/' }), false)
  assert.equal(await req(mainWc, 'fullscreen', { isMainFrame: true, requestingUrl: 'https://evil.example/' }), false)
  assert.equal(await req(otherWc, 'notifications', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/' }), false)
  assert.equal(await req(otherWc, 'clipboard-read', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/' }), false)
  assert.equal(await req(otherWc, 'fullscreen', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/' }), false)
})

test('microphone-permissions: deduplicates concurrent macOS askForMediaAccess calls and opens System Settings on denied/restricted when requested', async () => {
  let askCalls = 0
  let resolveAsk
  let macStatus = 'not-determined'
  const fakeSysPrefs = {
    getMediaAccessStatus: () => macStatus,
    askForMediaAccess: () => new Promise((r) => { askCalls += 1; resolveAsk = r }),
  }

  const p1 = requestMicPermission({ systemPreferences: fakeSysPrefs, platform: 'darwin' })
  const p2 = requestMicPermission({ systemPreferences: fakeSysPrefs, platform: 'darwin' })
  assert.equal(askCalls, 1, 'concurrent askForMediaAccess calls must coalesce into one OS prompt')
  macStatus = 'granted'
  resolveAsk(true)
  assert.deepEqual(await Promise.all([p1, p2]), [
    { granted: true, status: 'granted' },
    { granted: true, status: 'granted' },
  ])

  // Denied / restricted with openSettingsOnDenied opens macOS Privacy_Microphone pane
  const openedUrls = []
  const fakeShell = { openExternal: (u) => { openedUrls.push(u); return Promise.resolve() } }
  macStatus = 'denied'
  const denied = await requestMicPermission({
    systemPreferences: fakeSysPrefs,
    platform: 'darwin',
    shell: fakeShell,
    openSettingsOnDenied: true,
  })
  assert.equal(denied.granted, false)
  assert.equal(denied.status, 'denied')
  assert.equal(denied.openedSettings, true)
  assert.deepEqual(openedUrls, ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'])
})

test('local-speech: kills rogue worker on bad readiness output and never respawns worker for queued transcribe after disable/cancel/shutdown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-adv-'))
  const modelBytes = Buffer.from('model-v1')
  const tokenBytes = Buffer.from('0 <blk>\n')
  const vadBytes = Buffer.from('vad-v1')
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
  const pidFile = path.join(tmpDir, 'rogue.pid')
  const rogueWorker = path.join(tmpDir, 'rogue-worker.cjs')

  // Rogue worker prints invalid JSON and stays alive forever unless parent kills it!
  fs.writeFileSync(rogueWorker, `
    const fs = require('node:fs')
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
    process.stdout.write('NOT_VALID_JSON\\n')
    setInterval(() => {}, 60_000)
  `)

  const modelDir = path.join(tmpDir, 'models')
  fs.mkdirSync(path.join(modelDir, 'sensevoice-onnx'), { recursive: true })
  fs.mkdirSync(path.join(modelDir, 'silero'), { recursive: true })
  fs.writeFileSync(path.join(modelDir, 'sensevoice-onnx', 'model.int8.onnx'), modelBytes)
  fs.writeFileSync(path.join(modelDir, 'sensevoice-onnx', 'tokens.txt'), tokenBytes)
  fs.writeFileSync(path.join(modelDir, 'silero', 'silero_vad.onnx'), vadBytes)

  const assets = {
    model: { name: 'model.int8.onnx', url: 'https://example.com/m', bytes: modelBytes.length, sha256: sha(modelBytes) },
    tokens: { name: 'tokens.txt', url: 'https://example.com/t', bytes: tokenBytes.length, sha256: sha(tokenBytes) },
    vad: { name: 'silero_vad.onnx', url: 'https://example.com/v', bytes: vadBytes.length, sha256: sha(vadBytes) },
  }

  const mgrRogue = createLocalSpeechManager({
    dataRoot: modelDir,
    defaultEnabled: true,
    workerPath: rogueWorker,
    assets,
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
  })

  try {
    const wavB64 = makeValidWav(1600).toString('base64')
    await assert.rejects(() => mgrRogue.transcribe({ audioBase64: wavB64 }), /Invalid speech worker readiness/)
    await new Promise((r) => setTimeout(r, 120))
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    if (alive) { try { process.kill(pid, 'SIGKILL') } catch {} }
    assert.equal(alive, false, 'rogue worker printing invalid readiness JSON MUST be killed instead of leaked as zombie')
  } finally {
    mgrRogue.shutdown()
  }

  // Part 2: Queued transcription #2 must NEVER respawn worker after configure({ enabled: false })!
  const spawnCountFile = path.join(tmpDir, 'spawns.txt')
  const slowWorker = path.join(tmpDir, 'slow-worker.cjs')
  fs.writeFileSync(slowWorker, `
    const fs = require('node:fs')
    const http = require('node:http')
    fs.appendFileSync(${JSON.stringify(spawnCountFile)}, process.pid + '\\n')
    const srv = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'ok', audioSeconds: 0.1, inferenceSeconds: 0.1 }))
        }, 500)
      })
    })
    srv.listen(0, '127.0.0.1', () => {
      process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n')
    })
  `)

  const mgrQueue = createLocalSpeechManager({
    dataRoot: modelDir,
    defaultEnabled: true,
    workerPath: slowWorker,
    assets,
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
  })

  try {
    const wavB64 = makeValidWav(1600).toString('base64')
    const t1 = mgrQueue.transcribe({ audioBase64: wavB64 })
    const t2 = mgrQueue.transcribe({ audioBase64: wavB64 })
    // Wait until worker #1 has booted and is handling t1
    for (let i = 0; i < 40 && !fs.existsSync(spawnCountFile); i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(fs.existsSync(spawnCountFile), true)

    // Disable voice input while t1 is running and t2 is queued
    await mgrQueue.configure({ enabled: false })
    await assert.rejects(() => t1, { code: 'E_ABORTED' })
    await assert.rejects(() => t2, (err) => err && (err.code === 'E_ABORTED' || err.code === 'E_SPEECH_DISABLED'))

    // Confirm worker was spawned ONLY ONCE (t2 did NOT respawn worker after disable!)
    const spawns = fs.readFileSync(spawnCountFile, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(spawns.length, 1, `queued transcribe must not respawn worker after disable; spawns=${spawns.length}`)
    assert.equal((await mgrQueue.status()).workerRunning, false)
  } finally {
    mgrQueue.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('local-speech: prepare({ modelDir }) preserves real errors (never misclassified as E_ABORTED) and respects concurrent cancelPrepare', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-prep-'))
  const baseDir = path.join(tmpDir, 'base')
  const customDir1 = path.join(tmpDir, 'custom-dir-1')
  const customDir2 = path.join(tmpDir, 'custom-dir-2')
  const customDir3 = path.join(tmpDir, 'custom-dir-3')
  const notADirFile = path.join(tmpDir, 'regular-file')
  const dummyWorker = path.join(tmpDir, 'dummy-worker.cjs')
  fs.mkdirSync(baseDir, { recursive: true })
  fs.mkdirSync(customDir1, { recursive: true })
  fs.mkdirSync(customDir2, { recursive: true })
  fs.mkdirSync(customDir3, { recursive: true })
  fs.writeFileSync(notADirFile, 'not a dir')
  fs.writeFileSync(dummyWorker, 'process.exit(0)\n')

  const modelBytes = Buffer.from('fake-onnx-model-bytes')
  const tokenBytes = Buffer.from('0 <blk>\n')
  const vadBytes = Buffer.from('fake-vad-bytes')
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
  const assets = {
    model: { name: 'model.int8.onnx', url: 'https://example.com/m', bytes: modelBytes.length, sha256: sha(modelBytes) },
    tokens: { name: 'tokens.txt', url: 'https://example.com/t', bytes: tokenBytes.length, sha256: sha(tokenBytes) },
    vad: { name: 'silero_vad.onnx', url: 'https://example.com/v', bytes: vadBytes.length, sha256: sha(vadBytes) },
  }

  let fetchCalls = 0
  const failingFetch = async (url, init) => {
    fetchCalls += 1
    if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    return {
      ok: false,
      status: 503,
      headers: { get: () => null },
      body: null,
      arrayBuffer: async () => new ArrayBuffer(0),
    }
  }

  const mgr = createLocalSpeechManager({
    dataRoot: baseDir,
    defaultEnabled: true,
    workerPath: dummyWorker,
    assets,
    modelOrigins: ['https://example.com'],
    fetchImpl: failingFetch,
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
  })

  try {
    // 1. prepare({ modelDir: newDir }) hitting download failure MUST report phase='failed' & real error, NOT E_ABORTED!
    let caught = null
    try {
      await mgr.prepare({ modelDir: customDir1 })
    } catch (err) {
      caught = err
    }
    assert.ok(caught, 'prepare({ modelDir }) with failing download must reject')
    assert.notEqual(caught.code, 'E_ABORTED', `real download error must not be misclassified as E_ABORTED (got ${caught.code})`)
    const st1 = await mgr.status()
    assert.equal(st1.phase, 'failed', `expected phase='failed', got '${st1.phase}'`)
    assert.ok(st1.error && st1.error.code && st1.error.code !== 'E_ABORTED')

    // 2. prepare({ modelDir: regularFile }) hitting directory validation failure MUST report E_SPEECH_DIR_INVALID & phase='failed'
    let dirErr = null
    try {
      await mgr.prepare({ modelDir: notADirFile })
    } catch (err) {
      dirErr = err
    }
    assert.ok(dirErr, 'prepare({ modelDir: regularFile }) must reject')
    assert.notEqual(dirErr.code, 'E_ABORTED', `invalid dir error must not be misclassified as E_ABORTED (got ${dirErr.code})`)
    const st2 = await mgr.status()
    assert.equal(st2.phase, 'failed')

    // 3. Concurrent cancelPrepare() called immediately while prepare({ modelDir }) is applying config MUST cancel (never re-arm & download)!
    const callsBeforeCancel = fetchCalls
    const prepCancel = mgr.prepare({ modelDir: customDir2 })
    mgr.cancelPrepare()
    await assert.rejects(() => prepCancel, { code: 'E_ABORTED' })
    assert.equal(fetchCalls, callsBeforeCancel, 'cancelled prepare({ modelDir }) must not re-arm AbortController and start downloading')
    const st3 = await mgr.status()
    assert.equal(st3.phase, 'unprepared')

    // 4. Concurrent configure({ enabled: false }) while prepare({ modelDir }) is running MUST also cancel cleanly without clobbering enabled=false!
    const callsBeforeDisable = fetchCalls
    const prepDisable = mgr.prepare({ modelDir: customDir3 })
    await mgr.configure({ enabled: false })
    await assert.rejects(() => prepDisable, { code: 'E_ABORTED' })
    assert.equal(fetchCalls, callsBeforeDisable, 'disabled prepare({ modelDir }) must not re-arm and start downloading')
    assert.equal((await mgr.status()).enabled, false, 'concurrent configure({ enabled: false }) must not be overwritten by cancelled prepare')
  } finally {
    mgr.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// =========================================================================
// 2. Browser Host Security & Crash Recovery
// =========================================================================

test('browser-host: blocks ws:// and wss:// loopback gateway bypass, rejects control chars in URL, and handles destroyed webContents cleanly', () => {
  let beforeReqHandler = null
  const createdViews = []
  class MockView {
    constructor() {
      let destroyed = false
      const wc = Object.assign(new EventEmitter(), {
        isDestroyed: () => destroyed,
        getURL: () => 'https://example.com/',
        getTitle: () => 'Example',
        isLoading: () => false,
        navigationHistory: {
          getActiveIndex: () => { if (destroyed) throw new Error('Object has been destroyed'); return 0 },
          getAllEntries: () => [{ url: 'https://example.com/' }],
          goToIndex: () => {},
        },
        loadURL: () => Promise.resolve(),
        reload: () => {},
        stop: () => {},
        setWindowOpenHandler: () => {},
        close: () => { destroyed = true },
        _destroySilently: () => { destroyed = true },
      })
      this.webContents = wc
      createdViews.push(this)
    }
    setBackgroundColor() {}
    setBounds() {}
    setVisible() {}
  }

  const partition = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    webRequest: { onBeforeRequest: (fn) => { beforeReqHandler = fn } },
  })
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: () => {} }),
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 820 }),
    contentView: { addChildView() {}, removeChildView() {} },
  })
  const isAppUrl = (u) => { try { return new URL(u).origin === 'http://127.0.0.1:41999' } catch { return false } }
  const host = createBrowserHost({ WebContentsView: MockView, session: { fromPartition: () => partition }, getWindow: () => win, isAppUrl })

  // Control chars in browserUrl must be rejected
  assert.throws(() => browserUrl('https://example.com/\r\nX-Inject: 1', isAppUrl), /E_BROWSER_URL/)
  assert.throws(() => browserUrl('https://example.com/\tfoo', isAppUrl), /E_BROWSER_URL/)

  host.open({ id: 'tab_ws', url: 'https://example.com' })
  assert.equal(typeof beforeReqHandler, 'function')

  const checkCancel = (url) => {
    let result = null
    beforeReqHandler({ url }, (r) => { result = r })
    return result.cancel
  }

  // HTTP to app loopback -> blocked
  assert.equal(checkCancel('http://127.0.0.1:41999/api/v1/sessions'), true)
  // WebSocket to app loopback -> MUST ALSO BE BLOCKED!
  assert.equal(checkCancel('ws://127.0.0.1:41999/api/v1/ws'), true, 'ws:// to app loopback gateway MUST be cancelled')
  assert.equal(checkCancel('wss://127.0.0.1:41999/api/v1/ws'), true, 'wss:// to app loopback gateway MUST be cancelled')
  // Normal external WebSocket -> allowed
  assert.equal(checkCancel('wss://echo.example.com/socket'), false)
  // file:// -> blocked
  assert.equal(checkCancel('file:///etc/passwd'), true)

  // Destroyed webContents (before destroyed event fires) -> action/navigate/layout return E_BROWSER_CLOSED cleanly
  createdViews[0].webContents._destroySilently()
  assert.throws(() => host.action({ id: 'tab_ws', action: 'reload' }), /E_BROWSER_CLOSED/)
  assert.throws(() => host.navigate({ id: 'tab_ws', url: 'https://example.org' }), /E_BROWSER_CLOSED/)
  assert.throws(() => host.layout({ id: 'tab_ws', visible: true, bounds: { x: 0, y: 50, width: 400, height: 400 } }), /E_BROWSER_CLOSED/)
})

// =========================================================================
// 3. Downloads Security & Cancel Isolation
// =========================================================================

test('downloads: rejects embedded credentials, encoded traversal, Windows reserved names, symlink reveal, and duplicate-id cancel clobber', async () => {
  const allowed = ['http://127.0.0.1:4242']
  // Embedded credentials in URL must be rejected
  assert.equal(isAllowedDownloadUrl('http://user:pass@127.0.0.1:4242/api/v1/attachments/att_1', allowed), false)
  // Percent-encoded traversal in pathname must be rejected
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/attachments/%2e%2e%2fsecret', allowed), false)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/attachments/foo%5cbar', allowed), false)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:4242/api/v1/attachments/..', allowed), false)

  // Windows reserved filenames & trailing dots/spaces
  assert.notEqual(sanitizeDownloadFilename('CON').toUpperCase(), 'CON')
  assert.notEqual(sanitizeDownloadFilename('CON.txt').toUpperCase(), 'CON.TXT')
  assert.notEqual(sanitizeDownloadFilename('nul').toUpperCase(), 'NUL')
  assert.notEqual(sanitizeDownloadFilename('COM1.dmg').toUpperCase(), 'COM1.DMG')
  assert.equal(sanitizeDownloadFilename('report.pdf...  '), 'report.pdf')

  // Duplicate-id cancel isolation & symlink refusal on reveal/open
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-dl-adv-'))
  const reqHandlers = []
  const srv = http.createServer((req, res) => {
    reqHandlers.push({ req, res })
    if (req.url === '/api/v1/attachments/fast') {
      res.writeHead(200, { 'content-length': '2' })
      res.end('ok')
      return
    }
    if (req.url === '/api/v1/attachments/slow') {
      res.writeHead(200, { 'content-length': '100' })
      res.write('partial')
      // Hold open until cancelled
    }
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${srv.address().port}`

  const ipcHandles = new Map()
  const revealed = []
  registerDownloadIpc({
    app: { getPath: () => tmpDir },
    ipcMain: { handle: (ch, fn) => ipcHandles.set(ch, fn) },
    shell: { showItemInFolder: (p) => revealed.push(p), openPath: async () => '' },
    trusted: () => {},
    getWindow: () => null,
    getAllowedOrigins: () => [origin],
  })

  try {
    // 1. Download a legitimate file, then replace it with a symlink -> reveal/open MUST refuse symlink!
    const okRes = await ipcHandles.get('aa:download:start')({}, {
      id: 'dl_sym',
      url: `${origin}/api/v1/attachments/fast`,
      filename: 'legit.txt',
    })
    assert.equal(okRes.ok, true)
    const saved = okRes.value.path
    const secretFile = path.join(tmpDir, 'secret.txt')
    fs.writeFileSync(secretFile, 'secret')
    fs.unlinkSync(saved)
    fs.symlinkSync(secretFile, saved)

    const revRes = await ipcHandles.get('aa:download:reveal')({}, saved)
    assert.equal(revRes.ok, false, 'reveal must refuse a symlink replacing a downloaded file')
    assert.equal(revealed.length, 0)

    // 2. Two overlapping downloads with the same id: first finishes/cancels without deleting second's cancel handle
    const slow1 = ipcHandles.get('aa:download:start')({}, {
      id: 'same_id',
      url: `${origin}/api/v1/attachments/slow`,
      filename: 'one.bin',
    })
    await new Promise((r) => setTimeout(r, 40))
    const slow2 = ipcHandles.get('aa:download:start')({}, {
      id: 'same_id',
      url: `${origin}/api/v1/attachments/slow`,
      filename: 'two.bin',
    })
    await new Promise((r) => setTimeout(r, 40))
    // Cancelling same_id must cancel slow2 (the active one), and slow1 should already have been cleanly cancelled/superseded
    const cancelRes = await ipcHandles.get('aa:download:cancel')({}, 'same_id')
    assert.equal(cancelRes.ok, true)
    const [r1, r2] = await Promise.all([slow1, slow2])
    assert.equal(r1.ok, false)
    assert.equal(r2.ok, false)
  } finally {
    for (const h of reqHandlers) { try { h.res.destroy() } catch {} }
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// =========================================================================
// 4. Session Log NaN/Infinity Poisoning & Queue Collision
// =========================================================================

test('session-log: rejects NaN/Infinity/negative seqs without resetting lastSeq and serializes colliding sanitized IDs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sesslog-adv-'))
  try {
    const log = createSessionLog(dir)
    log.append('hub1', 'ses_1', [
      { seq: 10, kind: 'text_delta', text: 'hello' },
    ])
    assert.equal(log.meta('hub1', 'ses_1').lastSeq, 10)

    // Inject invalid seq values (NaN, Infinity, -1, float) -> MUST NOT poison lastSeq to 0 or null!
    log.append('hub1', 'ses_1', [
      { seq: Number.NaN, kind: 'text_delta', text: 'bad1' },
      { seq: Number.POSITIVE_INFINITY, kind: 'text_delta', text: 'bad2' },
      { seq: -5, kind: 'text_delta', text: 'bad3' },
      { seq: 11.5, kind: 'text_delta', text: 'bad4' },
    ])
    assert.equal(log.meta('hub1', 'ses_1').lastSeq, 10, 'invalid seqs must not reset meta.lastSeq')
    assert.deepEqual(log.read('hub1', 'ses_1').map((e) => e.seq), [10])

    // Same test on async path
    await log.appendAsync('hub1', 'ses_1', [
      { seq: Number.NaN, kind: 'text_delta', text: 'bad' },
      { seq: 12, kind: 'text_delta', text: 'good' },
    ])
    assert.equal((await log.metaAsync('hub1', 'ses_1')).lastSeq, 12)

    // Colliding sanitized IDs (`a/b` and `ab`) run concurrently without writeAtomicAsync temp-file ENOENT collisions
    const results = await Promise.all([
      log.appendAsync('hub1', 'a/b', [{ seq: 1, kind: 'text_delta', text: 'x' }]),
      log.appendAsync('hub1', 'ab', [{ seq: 2, kind: 'text_delta', text: 'y' }]),
      log.setMetaAsync('hub1', 'a/b', { lastSeq: 1 }),
      log.setMetaAsync('hub1', 'ab', { lastSeq: 2 }),
    ])
    assert.equal(results.length, 4)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// =========================================================================
// 5. Local Terminal CWD File Check, Duplicate ID Leak, Listener Leak & Cap
// =========================================================================

test('local-terminal: resolveTerminalCwd rejects regular files and null bytes, and IPC prevents duplicate-id PTY leaks & listener buildup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-term-adv-'))
  const aFile = path.join(tmpDir, 'not-a-directory.txt')
  fs.writeFileSync(aFile, 'hello')

  try {
    // Regular file must fall back to home, NOT return the file path!
    assert.equal(resolveTerminalCwd(aFile, tmpDir), tmpDir)
    assert.equal(resolveTerminalCwd(`${tmpDir}\0/evil`, tmpDir), tmpDir)

    // Test IPC lifecycle with mocked node-pty injected via Module._load
    const Module = require('node:module')
    const origLoad = Module._load
    const spawned = []
    const fakePty = {
      spawn: (_shell, _args, opts) => {
        const proc = {
          pid: 9000 + spawned.length,
          opts,
          killed: false,
          _onData: null,
          _onExit: null,
          onData(fn) { this._onData = fn },
          onExit(fn) { this._onExit = fn },
          write() {},
          resize(c, r) {
            assert.equal(Number.isInteger(c) && Number.isInteger(r), true, 'resize cols/rows must be integers')
          },
          kill() { this.killed = true },
        }
        spawned.push(proc)
        return proc
      },
    }

    const ipcHandles = new Map()
    const appEmitter = Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => tmpDir,
    })

    // Ensure loadPty finds our fakePty cleanly by intercepting require on the candidate path
    const origExistsSync = fs.existsSync
    fs.existsSync = (p) => (String(p).endsWith(path.join('node-pty', 'package.json')) ? true : origExistsSync(p))
    Module._load = function (request, parent, isMain) {
      if (String(request).endsWith('node-pty')) return fakePty
      return origLoad.apply(this, arguments)
    }

    let termHost
    try {
      termHost = registerLocalTerminal({
        ipcMain: { handle: (ch, fn) => ipcHandles.set(ch, fn) },
        trusted: () => {},
        app: appEmitter,
        getWindow: () => null,
      })
    } finally {
      Module._load = origLoad
      fs.existsSync = origExistsSync
    }

    const sender = Object.assign(new EventEmitter(), {
      id: 42,
      isDestroyed: () => false,
      send() {},
    })
    const ev = { sender }

    // Open terminal id='t1' twice -> first PTY MUST be killed and its delayed onExit MUST NOT delete the second PTY!
    const r1 = await ipcHandles.get('aa:terminal:open')(ev, { id: 't1', cols: 80.9, rows: 24.7, cwd: tmpDir })
    assert.equal(r1.ok, true)
    assert.equal(r1.value.cols, 80)
    assert.equal(r1.value.rows, 24)
    const proc1 = spawned[0]

    const r2 = await ipcHandles.get('aa:terminal:open')(ev, { id: 't1', cols: 100, rows: 30, cwd: tmpDir })
    assert.equal(r2.ok, true)
    assert.equal(proc1.killed, true, 're-opening duplicate terminal id must kill previous PTY to avoid orphan leak')
    const proc2 = spawned[1]

    // Delayed exit of proc1 must NOT remove proc2 from records!
    proc1._onExit({ exitCode: 0 })
    const resizeRes = await ipcHandles.get('aa:terminal:resize')(ev, { id: 't1', cols: 90.4, rows: 28.8 })
    assert.equal(resizeRes.ok, true, 'old PTY exit must not evict new active PTY record')

    // Opening multiple terminals must attach at most 1 'destroyed' listener per sender (no listener leak)
    for (let i = 2; i <= 6; i++) {
      const r = await ipcHandles.get('aa:terminal:open')(ev, { id: `t${i}`, cols: 80, rows: 24, cwd: tmpDir })
      assert.equal(r.ok, true)
    }
    assert.equal(sender.listenerCount('destroyed'), 1, 'must attach only one destroyed listener per sender')

    // Enforce MAX_TERMINALS cap (16)
    for (let i = 7; i <= 16; i++) {
      const r = await ipcHandles.get('aa:terminal:open')(ev, { id: `t${i}`, cols: 80, rows: 24, cwd: tmpDir })
      assert.equal(r.ok, true)
    }
    const overflowRes = await ipcHandles.get('aa:terminal:open')(ev, { id: 't17', cols: 80, rows: 24, cwd: tmpDir })
    assert.equal(overflowRes.ok, false)
    assert.equal(overflowRes.error.code, 'E_TERMINAL_LIMIT')

    termHost.disposeAll()
    assert.equal(proc2.killed, true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
