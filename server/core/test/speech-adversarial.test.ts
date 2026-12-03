/**
 * Adversarial & lifecycle regression tests for Core Hub Speech (`server/core/src/speech/{service,routes}.ts`):
 *  - Audio validation: empty/whitespace base64, invalid non-base64 chars, oversized audio (>maxAudioBytes -> 413),
 *    duration > maxDurationSeconds -> 413, non-WAV/wrong sample rate/channels/bits/truncated data chunk -> 400
 *  - Auth & validation on routes: 401 unauthenticated, 403 read-only scope on write endpoints, invalid downloadSource URL rejected
 *  - Worker lifecycle & orphan prevention:
 *    - invalid worker readiness JSON MUST kill child process (no orphan) and reset phase from 'waking' back to 'standby'
 *    - stop()/unloadWorker()/configure({ enabled: false }) called WHILE worker is booting MUST kill booting child & NOT resurrect worker
 *    - worker crashing mid-response (closing socket before end) MUST reject promptly instead of hanging 60s
 *    - queued transcribe() behind another call MUST reject with E_SPEECH_DISABLED if disabled before its turn runs
 *  - Prepare & cleanup races:
 *    - two concurrent startPrepare() calls MUST coalesce (single download pass, never duplicate parallel fetches)
 *    - deleteModels() during an active download MUST await abort cleanup and leave zero `.part` or model files behind
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { HubSpeechService, validateHubWavBuffer } from '../src/speech/service.ts'
import { registerSpeechRoutes } from '../src/speech/routes.ts'

function makeValidWav(sampleCount = 1600, opts: { sampleRate?: number; channels?: number; bitsPerSample?: number; truncateBy?: number } = {}): Buffer {
  const sampleRate = opts.sampleRate ?? 16000
  const channels = opts.channels ?? 1
  const bitsPerSample = opts.bitsPerSample ?? 16
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  const dataBytes = sampleCount * blockAlign
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVEfmt ', 8, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(byteRate, 28)
  buf.writeUInt16LE(blockAlign, 32)
  buf.writeUInt16LE(bitsPerSample, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  return opts.truncateBy ? buf.subarray(0, buf.length - opts.truncateBy) : buf
}

function makeTestAssets(tmpDir: string) {
  const modelBytes = Buffer.from('sensevoice-model-bytes-v1')
  const tokenBytes = Buffer.from('0 <blk>\n1 ok\n')
  const vadBytes = Buffer.from('silero-vad-bytes-v1')
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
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
  const writeCachedModels = (baseDir = path.join(tmpDir, 'speech-models')) => {
    fs.mkdirSync(path.join(baseDir, 'sensevoice-onnx'), { recursive: true })
    fs.mkdirSync(path.join(baseDir, 'silero'), { recursive: true })
    fs.writeFileSync(path.join(baseDir, 'sensevoice-onnx', assets.model.name), modelBytes)
    fs.writeFileSync(path.join(baseDir, 'sensevoice-onnx', assets.tokens.name), tokenBytes)
    fs.writeFileSync(path.join(baseDir, 'silero', assets.vad.name), vadBytes)
  }
  return { assets, byPath, writeCachedModels }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

test('Core Speech routes & audio validation: scope auth, strict base64, size/duration/WAV checks, arbitrary downloadSource rejected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-adv-val-'))
  const workerFile = path.join(tmpDir, 'worker.cjs')
  fs.writeFileSync(workerFile, 'process.exit(0)\n')
  const { assets, writeCachedModels } = makeTestAssets(tmpDir)
  writeCachedModels()

  const service = new HubSpeechService({
    dataDir: tmpDir,
    defaultEnabled: true,
    workerPath: workerFile,
    assets,
    minFreeBytes: 1024,
    statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
    maxAudioBytes: 100_000,
    maxDurationSeconds: 1,
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
  })

  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    const e = err as { code?: string; statusCode?: number; message?: string }
    const status = e.code === 'E_UNAUTHENTICATED' ? 401 : e.code === 'E_FORBIDDEN' ? 403 : (e.statusCode ?? 500)
    void reply.code(status).send({ error: { code: e.code ?? 'E_INTERNAL', message: e.message ?? 'error' } })
  })
  await registerSpeechRoutes(app, {
    service,
    clientAuth: async (req, need) => {
      if (req.headers.authorization === 'Bearer read-only') {
        if (need === 'write' || need === 'full') throw Object.assign(new Error('forbidden'), { code: 'E_FORBIDDEN' })
        return { kind: 'token', role: 'client', scope: 'read', deviceId: 'dev_ro' } as any
      }
      if (req.headers.authorization === 'Bearer writer') {
        return { kind: 'token', role: 'client', scope: 'write', deviceId: 'dev_w' } as any
      }
      throw Object.assign(new Error('auth required'), { code: 'E_UNAUTHENTICATED' })
    },
  })

  try {
    // 1. Auth checks: unauth=401, read-only gets status=200 but 403 on write endpoints
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/speech/status' })).statusCode, 401)
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/speech/status', headers: { authorization: 'Bearer read-only' } })).statusCode, 200)
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/speech/config', headers: { authorization: 'Bearer read-only' }, payload: { enabled: false } })).statusCode, 403)
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/speech/transcribe', headers: { authorization: 'Bearer read-only' }, payload: { audioBase64: makeValidWav(100).toString('base64') } })).statusCode, 403)

    const wHeaders = { authorization: 'Bearer writer' }

    // 2. Arbitrary URL in downloadSource rejected by Zod schema (no SSRF vector)
    const badSrc = await app.inject({
      method: 'POST',
      url: '/api/v1/speech/config',
      headers: wHeaders,
      payload: { downloadSource: 'http://169.254.169.254/latest/meta-data/' },
    })
    assert.equal(badSrc.statusCode, 400)

    // 3. Invalid non-base64 trailing characters rejected with 400 E_SPEECH_INVALID_AUDIO (Buffer.from would silently drop them!)
    const badB64 = await app.inject({
      method: 'POST',
      url: '/api/v1/speech/transcribe',
      headers: wHeaders,
      payload: { audioBase64: makeValidWav(100).toString('base64') + '!!!***' },
    })
    assert.equal(badB64.statusCode, 400)
    assert.equal(badB64.json().error.code, 'E_SPEECH_INVALID_AUDIO')

    // 4. Empty / whitespace-only audioBase64 rejected with 400 E_SPEECH_EMPTY
    const emptyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/speech/transcribe',
      headers: wHeaders,
      payload: { audioBase64: '   ' },
    })
    assert.equal(emptyRes.statusCode, 400)
    assert.equal(emptyRes.json().error.code, 'E_SPEECH_EMPTY')

    // 5. WAV header checks: wrong sample rate, stereo, 8-bit, truncated data, oversized bytes, oversized duration
    assert.throws(() => validateHubWavBuffer(makeValidWav(1600, { sampleRate: 44100 })), { code: 'E_SPEECH_INVALID_AUDIO' })
    assert.throws(() => validateHubWavBuffer(makeValidWav(1600, { channels: 2 })), { code: 'E_SPEECH_INVALID_AUDIO' })
    assert.throws(() => validateHubWavBuffer(makeValidWav(1600, { bitsPerSample: 8 })), { code: 'E_SPEECH_INVALID_AUDIO' })
    assert.throws(() => validateHubWavBuffer(makeValidWav(1600, { truncateBy: 4 })), { code: 'E_SPEECH_INVALID_AUDIO' })

    // Duration > maxDurationSeconds (1s) but bytes < maxAudioBytes (100KB) -> 413 E_SPEECH_TOO_LARGE
    const tooLong = await app.inject({
      method: 'POST',
      url: '/api/v1/speech/transcribe',
      headers: wHeaders,
      payload: { audioBase64: makeValidWav(32000).toString('base64') }, // 2.0s = 64KB
    })
    assert.equal(tooLong.statusCode, 413)
    assert.equal(tooLong.json().error.code, 'E_SPEECH_TOO_LARGE')

    // Bytes > maxAudioBytes (100KB) -> 413 E_SPEECH_TOO_LARGE
    const tooBig = await app.inject({
      method: 'POST',
      url: '/api/v1/speech/transcribe',
      headers: wHeaders,
      payload: { audioBase64: makeValidWav(60000).toString('base64') }, // ~120KB
    })
    assert.equal(tooBig.statusCode, 413)
    assert.equal(tooBig.json().error.code, 'E_SPEECH_TOO_LARGE')
  } finally {
    service.stop()
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Core Speech worker lifecycle: invalid readiness kills orphan & resets phase, stop/disable during boot kills booting child, mid-response crash rejects promptly, queued transcribe respects disable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-adv-wkr-'))
  const wavB64 = makeValidWav(1600).toString('base64')
  const makeCaseDir = (name: string) => {
    const dir = path.join(tmpDir, name)
    fs.mkdirSync(dir, { recursive: true })
    const { assets, writeCachedModels } = makeTestAssets(dir)
    writeCachedModels()
    return { dir, assets }
  }

  try {
    // Case 1: Worker emits invalid readiness JSON and stays alive -> must be killed (no orphan!) and phase MUST NOT stay stuck at 'waking'
    const c1 = makeCaseDir('c1')
    const badPidFile = path.join(c1.dir, 'bad-worker.pid')
    const badWorker = path.join(c1.dir, 'bad-worker.cjs')
    fs.writeFileSync(badWorker, `
      const fs = require('node:fs')
      fs.writeFileSync(${JSON.stringify(badPidFile)}, String(process.pid))
      process.stdout.write('NOT-VALID-JSON\\n')
      setTimeout(() => process.exit(0), 15000)
    `)
    const svc1 = new HubSpeechService({
      dataDir: c1.dir,
      defaultEnabled: true,
      workerPath: badWorker,
      assets: c1.assets,
      minFreeBytes: 1024,
      statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
      electronAsNode: false,
      platform: 'darwin',
      arch: 'arm64',
    })
    try {
      await assert.rejects(() => svc1.transcribe({ audioBase64: wavB64 }), { code: 'E_SPEECH_FAILED' })
      for (let i = 0; i < 50 && fs.existsSync(badPidFile) && isPidAlive(Number(fs.readFileSync(badPidFile, 'utf8'))); i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      const badPid = Number(fs.readFileSync(badPidFile, 'utf8'))
      assert.equal(isPidAlive(badPid), false, 'worker emitting invalid readiness JSON must be killed (no orphan process)')
      const st1 = await svc1.status()
      assert.equal(st1.phase, 'standby', `phase must reset from waking to standby on boot failure, got ${st1.phase}`)
    } finally {
      svc1.stop()
    }

    // Case 2: Slow-booting worker cancelled via stop() / configure({ enabled: false }) mid-boot MUST kill child and NOT become ready
    const c2 = makeCaseDir('c2')
    const slowPidFile = path.join(c2.dir, 'slow-worker.pid')
    const slowWorker = path.join(c2.dir, 'slow-worker.cjs')
    fs.writeFileSync(slowWorker, `
      const fs = require('node:fs')
      const http = require('node:http')
      fs.writeFileSync(${JSON.stringify(slowPidFile)}, String(process.pid))
      setTimeout(() => {
        const srv = http.createServer((_req, res) => res.writeHead(200).end('{"text":"late"}'))
        srv.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n'))
      }, 1500)
    `)
    const svc2 = new HubSpeechService({
      dataDir: c2.dir,
      defaultEnabled: true,
      workerPath: slowWorker,
      assets: c2.assets,
      minFreeBytes: 1024,
      statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
      electronAsNode: false,
      platform: 'darwin',
      arch: 'arm64',
    })
    try {
      const pErr = svc2.transcribe({ audioBase64: wavB64 }).then(() => null, (e) => e)
      // Wait for slow worker to write its pid file (it is still booting, port not emitted yet)
      for (let i = 0; i < 250 && !fs.existsSync(slowPidFile); i++) await new Promise((r) => setTimeout(r, 20))
      assert.equal(fs.existsSync(slowPidFile), true)
      const slowPid = Number(fs.readFileSync(slowPidFile, 'utf8'))
      await svc2.configure({ enabled: false })
      assert.ok((await pErr) instanceof Error, 'cancelled mid-boot transcribe must reject')
      for (let i = 0; i < 50 && isPidAlive(slowPid); i++) await new Promise((r) => setTimeout(r, 20))
      assert.equal(isPidAlive(slowPid), false, 'booting worker must be killed immediately when disabled/stopped mid-boot')
      const st2 = await svc2.status()
      assert.equal(st2.workerRunning, false, 'zombie worker must not attach after disable')
      assert.equal(st2.phase, 'standby')
    } finally {
      svc2.stop()
    }

    // Case 3: Worker crashes mid-HTTP-response (sends headers then hard-exits) -> transcribe rejects quickly (<3s)
    const c3 = makeCaseDir('c3')
    const crashWorker = path.join(c3.dir, 'crash-worker.cjs')
    fs.writeFileSync(crashWorker, `
      const http = require('node:http')
      const srv = http.createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' })
          res.write('{"text":"trun')
          setTimeout(() => process.exit(1), 20)
        })
      })
      srv.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n'))
    `)
    const svc3 = new HubSpeechService({
      dataDir: c3.dir,
      defaultEnabled: true,
      workerPath: crashWorker,
      assets: c3.assets,
      minFreeBytes: 1024,
      statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
      electronAsNode: false,
      platform: 'darwin',
      arch: 'arm64',
    })
    try {
      const t0 = Date.now()
      await assert.rejects(() => svc3.transcribe({ audioBase64: wavB64 }), { code: 'E_SPEECH_FAILED' })
      assert.ok(Date.now() - t0 < 5000, 'mid-response worker crash must fail promptly instead of hanging until 60s timeout')
    } finally {
      svc3.stop()
    }

    // Case 4: Queued transcribe() in serialTail must fail with E_SPEECH_DISABLED if disabled while waiting
    const c4 = makeCaseDir('c4')
    const delayWorker = path.join(c4.dir, 'delay-worker.cjs')
    fs.writeFileSync(delayWorker, `
      const http = require('node:http')
      const srv = http.createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'ok', audioSeconds: 0.1, inferenceSeconds: 0.1 }))
          }, 500)
        })
      })
      srv.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n'))
    `)
    const svc4 = new HubSpeechService({
      dataDir: c4.dir,
      defaultEnabled: true,
      workerPath: delayWorker,
      assets: c4.assets,
      minFreeBytes: 1024,
      statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
      electronAsNode: false,
      platform: 'darwin',
      arch: 'arm64',
    })
    try {
      const firstP = svc4.transcribe({ audioBase64: wavB64 }).then(() => null, (e) => e)
      const secondP = svc4.transcribe({ audioBase64: wavB64 }).then(() => null, (e) => e)
      await new Promise((r) => setTimeout(r, 40))
      await svc4.configure({ enabled: false })
      await firstP
      const secondErr = await secondP
      assert.equal(secondErr?.code, 'E_SPEECH_DISABLED', 'queued transcribe must re-check enabled before booting worker')
    } finally {
      svc4.stop()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Core Speech prepare races: concurrent startPrepare coalesces and deleteModels during download leaves zero .part/model files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-speech-adv-prep-'))
  const workerFile = path.join(tmpDir, 'w.cjs')
  fs.writeFileSync(workerFile, 'process.exit(0)\n')
  const { assets, byPath } = makeTestAssets(tmpDir)

  let getCount = 0
  let slowStreamMode = false
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const u = new URL(url)
    if (init?.method === 'HEAD') return new Response(null, { status: 200 })
    getCount++
    const body = byPath[u.pathname]!
    if (slowStreamMode) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(body.subarray(0, 4)))
          const t = setTimeout(() => {
            try {
              controller.enqueue(new Uint8Array(body.subarray(4)))
              controller.close()
            } catch { /* aborted */ }
          }, 200)
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(t)
            try { controller.error(new Error('aborted')) } catch { /* ignore */ }
          }, { once: true })
        },
      })
      return new Response(stream, { status: 200 })
    }
    return new Response(new Uint8Array(body), { status: 200 })
  }

  const service = new HubSpeechService({
    dataDir: tmpDir,
    defaultEnabled: true,
    workerPath: workerFile,
    assets,
    minFreeBytes: 1024,
    statfsImpl: async () => ({ bavail: 10_000, bsize: 4096 }),
    electronAsNode: false,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl,
  })

  try {
    // 1. Two concurrent startPrepare() calls MUST coalesce into 1 download pass (3 GETs total, not 6!)
    getCount = 0
    await Promise.all([
      service.startPrepare({ downloadSource: 'hf-mirror' }),
      service.startPrepare({ downloadSource: 'hf-mirror' }),
    ])
    for (let i = 0; i < 60; i++) {
      const st = await service.status()
      if (st.phase === 'standby' || st.phase === 'failed') break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(getCount, 3, `concurrent startPrepare must download each asset once (expected 3 GETs, got ${getCount})`)

    // 2. deleteModels() called mid-stream download must wait for abort and leave ZERO .part or model files
    await service.deleteModels()
    slowStreamMode = true
    await service.startPrepare({ downloadSource: 'hf-mirror' })
    await new Promise((r) => setTimeout(r, 35))
    const delSnap = await service.deleteModels()
    assert.equal(delSnap.installed, false)
    assert.equal(delSnap.phase, 'unprepared')
    await new Promise((r) => setTimeout(r, 250))
    const modelDir = path.join(tmpDir, 'speech-models', 'sensevoice-onnx')
    const leftover = fs.existsSync(modelDir) ? fs.readdirSync(modelDir) : []
    assert.deepEqual(leftover, [], `deleteModels mid-download left stale files: ${leftover.join(', ')}`)
  } finally {
    service.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
