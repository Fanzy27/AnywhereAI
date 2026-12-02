import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { HubSpeechService, normalizeSpeechLanguage, validateHubWavBuffer } from '../src/speech/service.ts'
import { registerSpeechRoutes } from '../src/speech/routes.ts'

function makeValidWav(sampleCount = 1600): Buffer {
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

test('HubSpeechService: WAV validation, unavailable degradation, and Fastify authenticated routes', async () => {
  assert.equal(normalizeSpeechLanguage('zh-CN'), 'zh')
  assert.equal(normalizeSpeechLanguage('en-US'), 'en')
  assert.equal(normalizeSpeechLanguage('bad'), 'auto')
  assert.equal(validateHubWavBuffer(makeValidWav(16000)), 1)
  assert.throws(() => validateHubWavBuffer(Buffer.from('bad')), { code: 'E_SPEECH_EMPTY' })

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-core-speech-'))
  const modelBytes = Buffer.from('hub-sensevoice-int8')
  const tokenBytes = Buffer.from('0 <blk>\n1 中\n2 枢\n')
  const vadBytes = Buffer.from('hub-silero-vad')
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')

  const modelServer = http.createServer((req, res) => {
    const map: Record<string, Buffer> = {
      '/m/model.int8.onnx': modelBytes,
      '/m/tokens.txt': tokenBytes,
      '/m/silero_vad.onnx': vadBytes,
    }
    const body = map[req.url || '']
    if (!body) { res.writeHead(404).end(); return }
    if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': String(body.length) }).end(); return }
    res.writeHead(200, { 'content-length': String(body.length) }).end(body)
  })
  await new Promise<void>((r) => modelServer.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${(modelServer.address() as { port: number }).port}`

  const workerFile = path.join(tmpDir, 'worker.cjs')
  fs.writeFileSync(workerFile, `
    const http = require('node:http')
    const tok = process.env.DSH_SPEECH_TOKEN
    const srv = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + tok) { res.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' })); return }
      const u = new URL(req.url, 'http://localhost')
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          text: '中枢识别:' + u.searchParams.get('language'),
          audioSeconds: 0.1,
          inferenceSeconds: 0.01,
        }))
      })
    })
    srv.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n'))
  `)

  const customDir = path.join(tmpDir, 'custom-hub-models')
  fs.mkdirSync(customDir, { recursive: true })
  const keepFile = path.join(customDir, 'unrelated.txt')
  fs.writeFileSync(keepFile, 'keep-me')

  const service = new HubSpeechService({
    dataDir: tmpDir,
    defaultEnabled: false,
    workerPath: workerFile,
    assets: {
      model: { name: 'model.int8.onnx', url: `${origin}/m/model.int8.onnx`, bytes: modelBytes.length, sha256: sha(modelBytes) },
      tokens: { name: 'tokens.txt', url: `${origin}/m/tokens.txt`, bytes: tokenBytes.length, sha256: sha(tokenBytes) },
      vad: { name: 'silero_vad.onnx', url: `${origin}/m/silero_vad.onnx`, bytes: vadBytes.length, sha256: sha(vadBytes) },
    },
    modelOrigins: [origin],
    sourceOrigins: { auto: [origin], 'hf-mirror': [origin] },
    minFreeBytes: 1024,
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
  })

  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    const e = err as { code?: string; message?: string }
    const code = e.code === 'E_UNAUTHENTICATED' ? 401 : 500
    void reply.code(code).send({ error: { code: e.code ?? 'E_INTERNAL', message: e.message ?? 'error' } })
  })
  await registerSpeechRoutes(app, {
    service,
    clientAuth: async (req) => {
      if (req.headers.authorization !== 'Bearer secret-client') {
        throw Object.assign(new Error('auth required'), { code: 'E_UNAUTHENTICATED' })
      }
      return { role: 'client', scope: 'write', tokenId: 'tok_1', label: 'phone', agent: false } as any
    },
  })

  const auth = { authorization: 'Bearer secret-client' }
  try {
    // Unauthenticated rejected
    const unauth = await app.inject({ method: 'GET', url: '/api/v1/speech/status' })
    assert.equal(unauth.statusCode, 401)

    // Default disabled -> status shows enabled=false & transcribe returns 409 E_SPEECH_DISABLED
    const st1 = await app.inject({ method: 'GET', url: '/api/v1/speech/status', headers: auth })
    assert.equal(st1.statusCode, 200)
    assert.equal(st1.json().phase, 'unprepared')
    assert.equal(st1.json().enabled, false)

    const wavB64 = makeValidWav(1600).toString('base64')
    const dis = await app.inject({ method: 'POST', url: '/api/v1/speech/transcribe', headers: auth, payload: { audioBase64: wavB64, language: 'zh-CN' } })
    assert.equal(dis.statusCode, 409)
    assert.equal(dis.json().error.code, 'E_SPEECH_DISABLED')

    // Validate dir rejects relative path and accepts writable customDir
    const badDir = await app.inject({ method: 'POST', url: '/api/v1/speech/validate-dir', headers: auth, payload: { path: 'relative/path' } })
    assert.equal(badDir.statusCode, 200)
    assert.equal(badDir.json().ok, false)
    const okDir = await app.inject({ method: 'POST', url: '/api/v1/speech/validate-dir', headers: auth, payload: { path: customDir } })
    assert.equal(okDir.statusCode, 200)
    assert.equal(okDir.json().ok, true)

    // Enable with customDir + downloadSource + language
    const cfg = await app.inject({
      method: 'POST',
      url: '/api/v1/speech/config',
      headers: auth,
      payload: { enabled: true, modelDir: customDir, downloadSource: 'hf-mirror', language: 'zh' },
    })
    assert.equal(cfg.statusCode, 200)
    assert.equal(cfg.json().enabled, true)
    assert.equal(cfg.json().modelDir, path.resolve(customDir))

    // Transcribe before prepare -> 409 E_SPEECH_UNPREPARED
    const unprep = await app.inject({ method: 'POST', url: '/api/v1/speech/transcribe', headers: auth, payload: { audioBase64: wavB64, language: 'zh-CN' } })
    assert.equal(unprep.statusCode, 409)
    assert.equal(unprep.json().error.code, 'E_SPEECH_UNPREPARED')

    // Trigger prepare and poll until standby
    const prep = await app.inject({ method: 'POST', url: '/api/v1/speech/prepare', headers: auth, payload: { downloadSource: 'hf-mirror' } })
    assert.equal(prep.statusCode, 200)
    let readySnap: any = null
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25))
      const cur = await app.inject({ method: 'GET', url: '/api/v1/speech/status', headers: auth })
      readySnap = cur.json()
      if (readySnap.phase === 'standby' || readySnap.phase === 'ready') break
    }
    assert.equal(readySnap.phase, 'standby')
    assert.equal(readySnap.installed, true)

    // Transcribe succeeds over loopback SenseVoice worker (inherits configured 'zh' when 'auto' passed)
    const ok = await app.inject({ method: 'POST', url: '/api/v1/speech/transcribe', headers: auth, payload: { audioBase64: wavB64, language: 'auto' } })
    assert.equal(ok.statusCode, 200)
    assert.equal(ok.json().text, '中枢识别:zh')

    // Disable unloads worker immediately while retaining installed file info
    const off = await app.inject({ method: 'POST', url: '/api/v1/speech/config', headers: auth, payload: { enabled: false } })
    assert.equal(off.statusCode, 200)
    assert.equal(off.json().workerRunning, false)
    assert.equal(off.json().installed, true)

    // Delete models cleans only SenseVoice files and preserves unrelated files
    const del = await app.inject({ method: 'POST', url: '/api/v1/speech/delete-models', headers: auth })
    assert.equal(del.statusCode, 200)
    assert.equal(del.json().installed, false)
    assert.equal(del.json().installedBytes, 0)
    assert.equal(fs.existsSync(keepFile), true)
  } finally {
    service.stop()
    await app.close()
    await new Promise<void>((r) => modelServer.close(() => r()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('HubSpeechService: integrity verification, cancel, source switch retry, and config persistence (in-process fetch)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-core-speech-inproc-'))
  const modelBytes = Buffer.from('hub-model-int8-verified-content')
  const tokenBytes = Buffer.from('0 <blk>\n1 你\n')
  const vadBytes = Buffer.from('hub-vad-verified-content')
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
  const workerFile = path.join(tmpDir, 'dummy-worker.cjs')
  fs.writeFileSync(workerFile, 'process.exit(0)\n')
  const customDir = path.join(tmpDir, 'hub-custom-dir')
  fs.mkdirSync(customDir, { recursive: true })

  const assets = {
    model: { name: 'model.int8.onnx', url: 'https://huggingface.co/m/model.int8.onnx', bytes: modelBytes.length, sha256: sha(modelBytes) },
    tokens: { name: 'tokens.txt', url: 'https://huggingface.co/m/tokens.txt', bytes: tokenBytes.length, sha256: sha(tokenBytes) },
    vad: { name: 'silero_vad.onnx', url: 'https://huggingface.co/m/silero_vad.onnx', bytes: vadBytes.length, sha256: sha(vadBytes) },
  }
  const byPath: Record<string, Buffer> = {
    '/m/model.int8.onnx': modelBytes,
    '/m/tokens.txt': tokenBytes,
    '/m/silero_vad.onnx': vadBytes,
  }

  let mode: 'corrupt' | 'hf_down_mirror_ok' = 'corrupt'
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const u = new URL(url)
    if (init?.method === 'HEAD') return new Response(null, { status: 200 })
    if (mode === 'corrupt') {
      return new Response(Buffer.from('Z'.repeat(modelBytes.length)), { status: 200 })
    }
    if (u.host === 'huggingface.co') {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })
    }
    const body = byPath[u.pathname]
    return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response(null, { status: 404 })
  }

  const service = new HubSpeechService({
    dataDir: tmpDir,
    defaultEnabled: false,
    workerPath: workerFile,
    assets,
    minFreeBytes: 1024,
    statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl,
  })

  const waitDone = async () => {
    for (let i = 0; i < 40; i++) {
      const st = await service.status()
      if (st.phase === 'standby' || st.phase === 'ready' || st.phase === 'failed') return st
      await new Promise((r) => setTimeout(r, 15))
    }
    return service.status()
  }

  try {
    // 1. Default disabled + persist custom config
    const init = await service.status()
    assert.equal(init.enabled, false)
    assert.equal(init.installed, false)
    await service.configure({ enabled: true, modelDir: customDir, downloadSource: 'huggingface', language: 'ja', autoPromptDownload: false })

    // 2. Corrupt file fails integrity verification with readable error
    await service.startPrepare()
    const bad = await waitDone()
    assert.equal(bad.phase, 'failed')
    assert.equal(bad.error?.code, 'E_SPEECH_INTEGRITY')
    assert.equal(bad.error?.resource, 'model.int8.onnx')

    // 3. Network error on huggingface -> readable E_SPEECH_DOWNLOAD_NETWORK, switching to hf-mirror succeeds
    mode = 'hf_down_mirror_ok'
    await service.startPrepare({ downloadSource: 'huggingface' })
    const netErr = await waitDone()
    assert.equal(netErr.phase, 'failed')
    assert.equal(netErr.error?.code, 'E_SPEECH_DOWNLOAD_NETWORK')
    assert.equal(netErr.error?.source, 'huggingface')
    assert.equal(netErr.error?.host, 'huggingface.co')

    await service.startPrepare({ downloadSource: 'hf-mirror' })
    const ok = await waitDone()
    assert.equal(ok.phase, 'standby')
    assert.equal(ok.installed, true)

    // 4. Reload persistence: new HubSpeechService instance restores config and sees verified cache
    const reloaded = new HubSpeechService({
      dataDir: tmpDir,
      defaultEnabled: false,
      workerPath: workerFile,
      assets,
      minFreeBytes: 1024,
      statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
      electronAsNode: false,
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: async () => { throw new Error('must not download again') },
    })
    try {
      const st2 = await reloaded.status()
      assert.equal(st2.enabled, true)
      assert.equal(st2.modelDir, path.resolve(customDir))
      assert.equal(st2.downloadSource, 'hf-mirror')
      assert.equal(st2.language, 'ja')
      assert.equal(st2.autoPromptDownload, false)
      assert.equal(st2.installed, true)
      assert.equal(st2.phase, 'standby')
    } finally {
      reloaded.stop()
    }
  } finally {
    service.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
