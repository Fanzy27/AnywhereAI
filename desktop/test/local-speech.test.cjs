'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const {
  installMicrophonePermissions,
  getMicPermissionStatus,
  requestMicPermission,
} = require('../src/microphone-permissions.cjs')
const {
  normalizeLanguage,
  normalizeDownloadSource,
  originsForDownloadSource,
  validateWavBuffer,
  validateModelDirectory,
  resolveSenseVoicePackageDir,
  loadAssetsManifest,
  createLocalSpeechManager,
} = require('../src/local-speech.cjs')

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

test('microphone-permissions: allows main-frame audio-only owned origin and prompts macOS systemPreferences', async () => {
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

  let macStatus = 'not-determined'
  let askCalls = 0
  const fakeSysPrefs = {
    getMediaAccessStatus: () => macStatus,
    askForMediaAccess: async () => { askCalls += 1; macStatus = 'granted'; return true },
  }

  installMicrophonePermissions({
    session: fakeSession,
    getWindow: () => fakeWin,
    isAppUrl,
    systemPreferences: fakeSysPrefs,
    platform: 'darwin',
  })

  // Existing permissions still granted
  assert.equal(checkHandler(mainWc, 'notifications', 'http://127.0.0.1:41234/', {}), true)
  assert.equal(checkHandler(mainWc, 'clipboard-sanitized-write', 'http://127.0.0.1:41234/', {}), true)
  assert.equal(checkHandler(mainWc, 'geolocation', 'http://127.0.0.1:41234/', {}), false)

  // Before macOS grant, permission check is false
  assert.equal(checkHandler(mainWc, 'media', 'http://127.0.0.1:41234/', { isMainFrame: true, mediaType: 'audio' }), false)

  // Reject video, audio+video, foreign origin, subframe, and non-main WebContents
  const req = (wc, perm, details) => new Promise((r) => reqHandler(wc, perm, r, details))
  assert.equal(await req(mainWc, 'media', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/', mediaTypes: ['video'] }), false)
  assert.equal(await req(mainWc, 'media', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/', mediaTypes: ['audio', 'video'] }), false)
  assert.equal(await req(mainWc, 'media', { isMainFrame: false, requestingUrl: 'http://127.0.0.1:41234/', mediaTypes: ['audio'] }), false)
  assert.equal(await req(mainWc, 'media', { isMainFrame: true, requestingUrl: 'https://evil.example/', mediaTypes: ['audio'] }), false)
  assert.equal(await req(otherWc, 'media', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/', mediaTypes: ['audio'] }), false)
  assert.equal(askCalls, 0)

  // Valid main-frame audio request triggers macOS askForMediaAccess
  assert.equal(await req(mainWc, 'media', { isMainFrame: true, requestingUrl: 'http://127.0.0.1:41234/', mediaTypes: ['audio'] }), true)
  assert.equal(askCalls, 1)
  assert.equal(checkHandler(mainWc, 'media', 'http://127.0.0.1:41234/', { isMainFrame: true, mediaType: 'audio' }), true)
  assert.equal(getMicPermissionStatus({ systemPreferences: fakeSysPrefs, platform: 'darwin' }), 'granted')

  // Denied macOS status returns false without re-prompting
  macStatus = 'denied'
  const denied = await requestMicPermission({ systemPreferences: fakeSysPrefs, platform: 'darwin' })
  assert.deepEqual(denied, { granted: false, status: 'denied' })
  assert.equal(askCalls, 1)
})

test('local-speech: WAV validation, language normalization, and bundled DSH manifest discovery', () => {
  assert.equal(normalizeLanguage('zh-CN'), 'zh')
  assert.equal(normalizeLanguage('en-US'), 'en')
  assert.equal(normalizeLanguage('yue'), 'yue')
  assert.equal(normalizeLanguage('unknown-XX'), 'auto')

  const wav = makeValidWav(16000)
  assert.equal(validateWavBuffer(wav), 1)
  assert.throws(() => validateWavBuffer(Buffer.from('not-wav')), { code: 'E_SPEECH_EMPTY' })
  const badRate = makeValidWav(1600)
  badRate.writeUInt32LE(44100, 24)
  assert.throws(() => validateWavBuffer(badRate), { code: 'E_SPEECH_INVALID_AUDIO' })

  const pkgDir = resolveSenseVoicePackageDir({ isPackaged: false })
  const manifest = loadAssetsManifest(pkgDir)
  assert.equal(manifest.model.name, 'model.int8.onnx')
  assert.equal(manifest.tokens.name, 'tokens.txt')
  assert.equal(manifest.vad.name, 'silero_vad.onnx')
  assert.ok(fs.existsSync(path.join(pkgDir, 'lib', 'worker.js')))
})

test('local-speech: verified model download, loopback worker handshake, transcription, and cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-test-'))
  const modelBytes = Buffer.from('fake-sensevoice-model-bytes-v1')
  const tokenBytes = Buffer.from('0 <blk>\n1 你\n2 好\n')
  const vadBytes = Buffer.from('fake-silero-vad-bytes-v1')
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

  // Start local mock model server + mock worker script
  const files = {
    '/m/model.int8.onnx': modelBytes,
    '/m/tokens.txt': tokenBytes,
    '/m/silero_vad.onnx': vadBytes,
  }
  const server = http.createServer((req, res) => {
    const body = files[req.url]
    if (!body) { res.writeHead(404).end(); return }
    if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': String(body.length) }).end(); return }
    res.writeHead(200, { 'content-length': String(body.length) }).end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  const workerFile = path.join(tmpDir, 'mock-worker.cjs')
  fs.writeFileSync(workerFile, `
    const http = require('node:http')
    const cfg = JSON.parse(process.argv[2])
    const tok = process.env.DSH_SPEECH_TOKEN
    if (!tok || tok.length !== 64 || !cfg.model || !cfg.tokens || !cfg.vad) process.exit(2)
    const srv = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + tok) { res.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' })); return }
      const u = new URL(req.url, 'http://localhost')
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const buf = Buffer.concat(chunks)
        const lang = u.searchParams.get('language')
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          text: '本地识别:' + lang + ':' + buf.length,
          audioSeconds: 0.1,
          inferenceSeconds: 0.01,
        }))
      })
    })
    srv.listen(0, '127.0.0.1', () => {
      process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n')
    })
  `)

  const phases = []
  const cfgFile = path.join(tmpDir, 'speech-config.json')
  const customModelsDir = path.join(tmpDir, 'custom-models')
  fs.mkdirSync(customModelsDir, { recursive: true })
  const unrelatedUserFile = path.join(customModelsDir, 'keep-my-notes.txt')
  fs.writeFileSync(unrelatedUserFile, 'must-not-be-deleted')

  // Second failing origin simulates unreachable mirror so source-switching retry is tested
  const deadSrv = http.createServer((_req, res) => { res.writeHead(503).end('mirror down') })
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r))
  const deadOrigin = `http://127.0.0.1:${deadSrv.address().port}`

  const manager = createLocalSpeechManager({
    dataRoot: path.join(tmpDir, 'models'),
    configPath: cfgFile,
    defaultEnabled: false,
    workerPath: workerFile,
    assets: {
      model: { name: 'model.int8.onnx', url: `${origin}/m/model.int8.onnx`, bytes: modelBytes.length, sha256: sha(modelBytes) },
      tokens: { name: 'tokens.txt', url: `${origin}/m/tokens.txt`, bytes: tokenBytes.length, sha256: sha(tokenBytes) },
      vad: { name: 'silero_vad.onnx', url: `${origin}/m/silero_vad.onnx`, bytes: vadBytes.length, sha256: sha(vadBytes) },
    },
    modelOrigins: [origin],
    sourceOrigins: {
      auto: [origin],
      huggingface: [deadOrigin],
      'hf-mirror': [origin],
    },
    minFreeBytes: 1024,
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
    idleTimeoutMs: 60_000,
    onStatus: (s) => phases.push(s.phase),
  })

  try {
    const init = await manager.status()
    assert.equal(init.available, true)
    assert.equal(init.enabled, false)
    assert.equal(init.workerRunning, false)
    assert.equal(init.phase, 'unprepared')

    // Disabled by default -> transcribe is refused with E_SPEECH_DISABLED
    const wavBase64 = makeValidWav(1600).toString('base64')
    await assert.rejects(() => manager.transcribe({ audioBase64: wavBase64, language: 'zh-CN' }), { code: 'E_SPEECH_DISABLED' })

    // Enable feature & set custom model directory + language
    const enabledSnap = await manager.configure({ enabled: true, modelDir: customModelsDir, downloadSource: 'huggingface', language: 'zh' })
    assert.equal(enabledSnap.enabled, true)
    assert.equal(enabledSnap.modelDir, path.resolve(customModelsDir))
    assert.equal(enabledSnap.downloadSource, 'huggingface')

    // Transcribing before preparation fails explicitly with E_SPEECH_UNPREPARED
    await assert.rejects(() => manager.transcribe({ audioBase64: wavBase64, language: 'zh-CN' }), { code: 'E_SPEECH_UNPREPARED' })

    // Download via unreachable source fails with readable HTTP error, then switching to hf-mirror succeeds!
    await assert.rejects(() => manager.prepare(), { code: 'E_SPEECH_DOWNLOAD_HTTP' })
    const failedSnap = await manager.status()
    assert.equal(failedSnap.phase, 'failed')
    assert.equal(failedSnap.error?.source, 'huggingface')

    const prepared = await manager.prepare({ downloadSource: 'hf-mirror' })
    assert.equal(prepared.phase, 'standby')
    assert.equal(prepared.installed, true)
    assert.equal(prepared.installedBytes, modelBytes.length + tokenBytes.length + vadBytes.length)
    assert.ok(phases.includes('downloading'))
    assert.ok(phases.includes('verifying'))

    // Transcribe boots worker and returns transcript
    const out = await manager.transcribe({ audioBase64: wavBase64, language: 'auto' })
    assert.equal(out.text, `本地识别:zh:${makeValidWav(1600).length}`)
    const runningSnap = await manager.status()
    assert.equal(runningSnap.phase, 'ready')
    assert.equal(runningSnap.workerRunning, true)

    // Turning feature OFF immediately unloads worker (frees RAM) while keeping model location info
    const offSnap = await manager.configure({ enabled: false })
    assert.equal(offSnap.enabled, false)
    assert.equal(offSnap.workerRunning, false)
    assert.equal(offSnap.installed, true)
    assert.equal(offSnap.phase, 'standby')
    await assert.rejects(() => manager.transcribe({ audioBase64: wavBase64 }), { code: 'E_SPEECH_DISABLED' })

    // Deleting models removes only managed model files and preserves unrelated user files in the folder
    const deletedSnap = await manager.deleteModels()
    assert.equal(deletedSnap.installed, false)
    assert.equal(deletedSnap.installedBytes, 0)
    assert.equal(deletedSnap.phase, 'unprepared')
    assert.equal(fs.existsSync(unrelatedUserFile), true, 'deleteModels must never touch unrelated user files')
  } finally {
    manager.shutdown()
    await new Promise((r) => server.close(r))
    await new Promise((r) => deadSrv.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('local-speech: directory validation checks absolute path, file vs dir, writability, and free space', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-dir-'))
  try {
    assert.equal(normalizeDownloadSource('hf-mirror'), 'hf-mirror')
    assert.equal(normalizeDownloadSource('huggingface'), 'huggingface')
    assert.equal(normalizeDownloadSource('bogus'), 'auto')
    assert.deepEqual(originsForDownloadSource('huggingface'), ['https://huggingface.co'])
    assert.deepEqual(originsForDownloadSource('hf-mirror'), ['https://hf-mirror.com'])

    const rel = await validateModelDirectory('relative/dir')
    assert.equal(rel.ok, false)
    assert.equal(rel.errorCode, 'E_SPEECH_DIR_INVALID')

    const filePath = path.join(tmpDir, 'not-a-dir')
    fs.writeFileSync(filePath, 'x')
    const notDir = await validateModelDirectory(filePath)
    assert.equal(notDir.ok, false)
    assert.equal(notDir.errorCode, 'E_SPEECH_DIR_NOT_DIR')

    const lowSpace = await validateModelDirectory(tmpDir, {
      recommendedBytes: 1024 * 1024 * 1024,
      statfsImpl: async () => ({ bavail: 100, bsize: 4096 }),
    })
    assert.equal(lowSpace.ok, false)
    assert.equal(lowSpace.writable, true)
    assert.equal(lowSpace.enoughSpace, false)
    assert.equal(lowSpace.errorCode, 'E_SPEECH_DIR_NO_SPACE')

    const okDir = await validateModelDirectory(path.join(tmpDir, 'new-subdir'), {
      recommendedBytes: 1024,
      statfsImpl: async () => ({ bavail: 10000, bsize: 4096 }),
    })
    assert.equal(okDir.ok, true)
    assert.equal(okDir.writable, true)
    assert.equal(okDir.enoughSpace, true)

    // Non-writable directory is rejected with E_SPEECH_DIR_NOT_WRITABLE (skip when running as root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roDir = path.join(tmpDir, 'readonly-dir')
      fs.mkdirSync(roDir, { mode: 0o500 })
      try {
        const roRes = await validateModelDirectory(roDir, {
          recommendedBytes: 1024,
          statfsImpl: async () => ({ bavail: 10000, bsize: 4096 }),
        })
        assert.equal(roRes.ok, false)
        assert.equal(roRes.writable, false)
        assert.equal(roRes.errorCode, 'E_SPEECH_DIR_NOT_WRITABLE')
      } finally {
        fs.chmodSync(roDir, 0o700)
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('local-speech: cancel download, checksum integrity check, source switch retry, and config persistence (in-process fetch)', async () => {
  const { ReadableStream } = require('node:stream/web')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-inproc-'))
  const modelBytes = Buffer.from('sensevoice-int8-payload-abcdefghij')
  const tokenBytes = Buffer.from('0 <blk>\n1 语\n2 音\n')
  const vadBytes = Buffer.from('silero-vad-payload-123456')
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
  const workerFile = path.join(tmpDir, 'dummy-worker.cjs')
  fs.writeFileSync(workerFile, 'process.exit(0)\n')
  const cfgFile = path.join(tmpDir, 'speech-config.json')
  const customDir = path.join(tmpDir, 'models-custom')
  fs.mkdirSync(customDir, { recursive: true })

  const assets = {
    model: { name: 'model.int8.onnx', url: 'https://huggingface.co/m/model.int8.onnx', bytes: modelBytes.length, sha256: sha(modelBytes) },
    tokens: { name: 'tokens.txt', url: 'https://huggingface.co/m/tokens.txt', bytes: tokenBytes.length, sha256: sha(tokenBytes) },
    vad: { name: 'silero_vad.onnx', url: 'https://huggingface.co/m/silero_vad.onnx', bytes: vadBytes.length, sha256: sha(vadBytes) },
  }
  const byPath = {
    '/m/model.int8.onnx': modelBytes,
    '/m/tokens.txt': tokenBytes,
    '/m/silero_vad.onnx': vadBytes,
  }

  let mode = 'corrupt' // 'corrupt' | 'hang' | 'network_hf_ok_mirror'
  let mirrorDownloads = 0
  let onFirstChunk
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    if (init.method === 'HEAD') return new Response(null, { status: 200 })
    if (mode === 'corrupt') {
      const bad = Buffer.from('X'.repeat(modelBytes.length))
      return new Response(bad, { status: 200 })
    }
    if (mode === 'hang') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(modelBytes.subarray(0, 6))
          onFirstChunk?.()
          init.signal?.addEventListener('abort', () => {
            try { controller.error(new Error('aborted')) } catch {}
          }, { once: true })
        },
      })
      return new Response(stream, { status: 200 })
    }
    if (mode === 'network_hf_ok_mirror') {
      if (u.host === 'huggingface.co') {
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) })
      }
      mirrorDownloads += 1
      const body = byPath[u.pathname]
      if (!body) return new Response(null, { status: 404 })
      return new Response(body, { status: 200 })
    }
    return new Response(null, { status: 500 })
  }

  const manager = createLocalSpeechManager({
    dataRoot: path.join(tmpDir, 'default-models'),
    configPath: cfgFile,
    defaultEnabled: false,
    workerPath: workerFile,
    assets,
    minFreeBytes: 1024,
    statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
    fetchImpl,
  })

  try {
    await manager.configure({
      enabled: true,
      modelDir: customDir,
      downloadSource: 'huggingface',
      language: 'yue',
      inputDeviceId: 'mic-usb-01',
      autoPromptDownload: false,
    })

    // 1. Corrupted bytes fail SHA-256 integrity check and leave no corrupt model file
    await assert.rejects(() => manager.prepare(), { code: 'E_SPEECH_INTEGRITY' })
    const badSnap = await manager.status()
    assert.equal(badSnap.phase, 'failed')
    assert.equal(badSnap.installed, false)
    assert.equal(badSnap.error?.code, 'E_SPEECH_INTEGRITY')
    assert.equal(badSnap.error?.resource, 'model.int8.onnx')
    assert.equal(fs.existsSync(path.join(customDir, 'sensevoice-onnx', 'model.int8.onnx')), false)

    // 2. Cancellation mid-stream aborts cleanly & deletes .part temporary files
    mode = 'hang'
    const firstChunkSeen = new Promise((r) => { onFirstChunk = r })
    const prepPromise = manager.prepare()
    await firstChunkSeen
    manager.cancelPrepare()
    await assert.rejects(() => prepPromise, { code: 'E_ABORTED' })
    const afterCancel = await manager.status()
    assert.equal(afterCancel.phase, 'unprepared')
    const leftParts = fs.readdirSync(path.join(customDir, 'sensevoice-onnx')).filter((f) => f.endsWith('.part'))
    assert.deepEqual(leftParts, [])

    // 3. Network timeout on huggingface -> readable E_SPEECH_DOWNLOAD_TIMEOUT, then switch source to hf-mirror succeeds
    mode = 'network_hf_ok_mirror'
    await assert.rejects(() => manager.prepare({ downloadSource: 'huggingface' }), { code: 'E_SPEECH_DOWNLOAD_TIMEOUT' })
    const timeoutSnap = await manager.status()
    assert.equal(timeoutSnap.phase, 'failed')
    assert.equal(timeoutSnap.error?.code, 'E_SPEECH_DOWNLOAD_TIMEOUT')
    assert.equal(timeoutSnap.error?.source, 'huggingface')
    assert.equal(timeoutSnap.error?.host, 'huggingface.co')

    const okSnap = await manager.prepare({ downloadSource: 'hf-mirror' })
    assert.equal(okSnap.phase, 'standby')
    assert.equal(okSnap.installed, true)
    assert.equal(mirrorDownloads, 3)

    // 4. Restart persistence: new manager instance restores all settings and detects verified cache with 0 downloads
    const manager2 = createLocalSpeechManager({
      dataRoot: path.join(tmpDir, 'default-models'),
      configPath: cfgFile,
      defaultEnabled: false,
      workerPath: workerFile,
      assets,
      minFreeBytes: 1024,
      statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
      electronAsNode: false,
      platform: 'darwin',
      arch: 'arm64',
      systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
      fetchImpl: async () => { throw new Error('must not fetch when cache is already verified') },
    })
    try {
      const restored = await manager2.status()
      assert.equal(restored.enabled, true)
      assert.equal(restored.modelDir, path.resolve(customDir))
      assert.equal(restored.downloadSource, 'hf-mirror')
      assert.equal(restored.language, 'yue')
      assert.equal(restored.inputDeviceId, 'mic-usb-01')
      assert.equal(restored.autoPromptDownload, false)
      assert.equal(restored.installed, true)
      assert.equal(restored.phase, 'standby')
    } finally {
      manager2.shutdown()
    }
  } finally {
    manager.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
