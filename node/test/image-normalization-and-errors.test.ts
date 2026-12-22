import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sniffImageBytes, type SessionEventDraft } from '@anywhereai/protocol'
import { AttachmentCache } from '../src/attachments.ts'
import {
  buildFfmpegTranscodeArgs,
  buildImageMagickTranscodeArgs,
  normalizeImageAttachment,
  transcodeImageFile,
} from '../src/image-normalize.ts'
import { buildAcpPromptBlocks, createDialectAcpAdapter } from '../src/adapters/acp.ts'
import { buildClaudeUserContent } from '../src/adapters/claude-sdk.ts'
import { buildCodexUserInputs } from '../src/adapters/codex.ts'
import type { LocalAttachment } from '../src/adapters/types.ts'
import { waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-img-norm-')))

const REAL_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const REAL_1X1_WEBP_VP8L = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64')
const REAL_1X1_WEBP_VP8 = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64')
const REAL_1X1_BMP = Buffer.from('Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA////AA==', 'base64')

test('AttachmentCache normalizes real WebP & BMP to universal PNG/JPEG, aligns magic bytes on MIME mismatch, and flags corrupt/fake images', async () => {
  const root = tmp()
  const blobs = new Map<string, { data: Buffer; contentType: string }>([
    ['/api/v1/attachments/att_webp_vp8l', { data: REAL_1X1_WEBP_VP8L, contentType: 'image/webp' }],
    ['/api/v1/attachments/att_webp_vp8', { data: REAL_1X1_WEBP_VP8, contentType: 'image/webp' }],
    ['/api/v1/attachments/att_bmp', { data: REAL_1X1_BMP, contentType: 'image/bmp' }],
    // Mismatched: real PNG bytes declared as image/webp
    ['/api/v1/attachments/att_png_as_webp', { data: REAL_1X1_PNG, contentType: 'image/webp' }],
    // Mismatched: HTML page saved as image.webp
    ['/api/v1/attachments/att_html_as_webp', { data: Buffer.from('<!DOCTYPE html><html><body>Error</body></html>'), contentType: 'image/webp' }],
    // Corrupt WebP header with truncated garbage
    ['/api/v1/attachments/att_corrupt_webp', { data: Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 \x00\x00\x00\x00bad'), contentType: 'image/webp' }],
    // Malicious SVG
    ['/api/v1/attachments/att_xss_svg', { data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), contentType: 'image/svg+xml' }],
  ])

  const srv = createServer((req: IncomingMessage, res) => {
    const entry = blobs.get(req.url ?? '')
    if (!entry) { res.statusCode = 404; res.end(); return }
    res.setHeader('content-type', entry.contentType)
    res.setHeader('content-length', String(entry.data.length))
    res.end(entry.data)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port

  try {
    const cache = new AttachmentCache({
      rootDir: join(root, 'attachments'),
      hubUrl: `ws://127.0.0.1:${String(port)}/api/v1/link`,
      getToken: () => 'tok-test',
    })
    const prepared = await cache.prepare('ses_norm_1', [
      { id: 'att_webp_vp8l', name: 'image.webp', kind: 'image', mediaType: 'image/webp', size: REAL_1X1_WEBP_VP8L.length, ref: '/api/v1/attachments/att_webp_vp8l' },
      { id: 'att_webp_vp8', name: 'lossy.webp', kind: 'image', mediaType: 'image/webp', size: REAL_1X1_WEBP_VP8.length, ref: '/api/v1/attachments/att_webp_vp8' },
      { id: 'att_bmp', name: 'screen.bmp', kind: 'image', mediaType: 'image/bmp', size: REAL_1X1_BMP.length, ref: '/api/v1/attachments/att_bmp' },
      { id: 'att_png_as_webp', name: 'mislabeled.webp', kind: 'image', mediaType: 'image/webp', size: REAL_1X1_PNG.length, ref: '/api/v1/attachments/att_png_as_webp' },
      { id: 'att_html_as_webp', name: 'error.webp', kind: 'image', mediaType: 'image/webp', size: 46, ref: '/api/v1/attachments/att_html_as_webp' },
      { id: 'att_corrupt_webp', name: 'broken.webp', kind: 'image', mediaType: 'image/webp', size: 23, ref: '/api/v1/attachments/att_corrupt_webp' },
      { id: 'att_xss_svg', name: 'xss.svg', kind: 'image', mediaType: 'image/svg+xml', size: 68, ref: '/api/v1/attachments/att_xss_svg' },
    ])

    // On macOS (/usr/bin/sips) or Linux with magick/ffmpeg, WebP & BMP transcode cleanly to PNG/JPEG
    const canTranscode = process.platform === 'darwin' && existsSync('/usr/bin/sips')
    const [vp8l, vp8, bmp, pngAsWebp, htmlAsWebp, corruptWebp, xssSvg] = prepared

    if (canTranscode) {
      for (const item of [vp8l!, vp8!, bmp!]) {
        assert.equal(item.imageError, undefined, `${item.name} should normalize without error`)
        assert.ok(item.mediaType === 'image/png' || item.mediaType === 'image/jpeg', `${item.name} got ${item.mediaType}`)
        assert.ok(item.base64Image, `${item.name} must produce base64Image`)
        const decoded = Buffer.from(item.base64Image!, 'base64')
        assert.equal(sniffImageBytes(decoded)?.mime, item.mediaType, `${item.name} bytes must 100% match mediaType`)
        assert.ok(item.normalizedLocalPath && existsSync(item.normalizedLocalPath), `${item.name} must write normalizedLocalPath`)
        assert.equal(sniffImageBytes(readFileSync(item.normalizedLocalPath!))?.mime, item.mediaType)
      }
      assert.equal(vp8l!.originalMediaType, 'image/webp')
      assert.equal(bmp!.originalMediaType, 'image/bmp')
    }

    // PNG bytes declared as image/webp -> auto-corrected to truthful image/png with zero error (even without external tools!)
    assert.equal(pngAsWebp!.imageError, undefined)
    assert.equal(pngAsWebp!.mediaType, 'image/png')
    assert.equal(pngAsWebp!.originalMediaType, 'image/webp')
    assert.ok(pngAsWebp!.base64Image)
    assert.equal(sniffImageBytes(Buffer.from(pngAsWebp!.base64Image!, 'base64'))?.mime, 'image/png')

    // HTML disguised as image/webp -> structured E_UNSUPPORTED_MEDIA (mime_mismatch), NO base64Image
    assert.equal(htmlAsWebp!.base64Image, undefined)
    assert.equal(htmlAsWebp!.imageError?.code, 'E_UNSUPPORTED_MEDIA')
    assert.equal(htmlAsWebp!.imageError?.reason, 'mime_mismatch')
    assert.equal(htmlAsWebp!.imageError?.detectedMediaType, 'text/html')

    // Corrupt WebP -> structured E_UNSUPPORTED_MEDIA, NO base64Image
    assert.equal(corruptWebp!.base64Image, undefined)
    assert.equal(corruptWebp!.imageError?.code, 'E_UNSUPPORTED_MEDIA')

    // Unsafe SVG -> structured blocked_svg error, NO base64Image
    assert.equal(xssSvg!.base64Image, undefined)
    assert.equal(xssSvg!.imageError?.code, 'E_UNSUPPORTED_MEDIA')
    assert.equal(xssSvg!.imageError?.reason, 'blocked_svg')
  } finally {
    await new Promise<void>((r) => srv.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('normalizeImageAttachment fails closed with transcode_unavailable when no external decoder exists for HEIC/AVIF/WebP', async () => {
  const root = tmp()
  try {
    const webpPath = join(root, 'image.webp')
    writeFileSync(webpPath, REAL_1X1_WEBP_VP8L)
    const out = await normalizeImageAttachment({
      filePath: webpPath,
      data: REAL_1X1_WEBP_VP8L,
      name: 'image.webp',
      kind: 'image',
      declaredMediaType: 'image/webp',
      disableExternalTools: true,
    })
    assert.equal(out.data, undefined)
    assert.equal(out.imageError?.code, 'E_UNSUPPORTED_MEDIA')
    assert.equal(out.imageError?.reason, 'transcode_unavailable')
    assert.equal(out.imageError?.detectedMediaType, 'image/webp')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P1-1 / P1-2 / P2-1: pixel bombs, SVG XXE/oversized/unrecognized, ImageMagick coder+limits, ffmpeg -nostdin, and scrubbed child env', async () => {
  const root = tmp()
  try {
    // 1) 100000x100000 PNG bomb blocked pre-decode with expansion_limit
    const hugePng = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(hugePng, 0)
    hugePng.writeUInt32BE(13, 8)
    hugePng.write('IHDR', 12, 'ascii')
    hugePng.writeUInt32BE(100_000, 16)
    hugePng.writeUInt32BE(100_000, 20)
    hugePng[25] = 6
    const hugePngPath = join(root, 'bomb.png')
    writeFileSync(hugePngPath, hugePng)
    const pngBombOut = await normalizeImageAttachment({
      filePath: hugePngPath,
      data: hugePng,
      name: 'bomb.png',
      kind: 'image',
      declaredMediaType: 'image/png',
    })
    assert.equal(pngBombOut.data, undefined)
    assert.equal(pngBombOut.imageError?.code, 'E_UNSUPPORTED_MEDIA')
    assert.equal(pngBombOut.imageError?.reason, 'expansion_limit')

    // 2) 65535x65535 GIF bomb blocked pre-passthrough with expansion_limit
    const hugeGif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x3b])
    const hugeGifPath = join(root, 'bomb.gif')
    writeFileSync(hugeGifPath, hugeGif)
    const gifBombOut = await normalizeImageAttachment({
      filePath: hugeGifPath,
      data: hugeGif,
      name: 'bomb.gif',
      kind: 'image',
      declaredMediaType: 'image/gif',
    })
    assert.equal(gifBombOut.data, undefined)
    assert.equal(gifBombOut.imageError?.code, 'E_UNSUPPORTED_MEDIA')
    assert.equal(gifBombOut.imageError?.reason, 'expansion_limit')

    // 3) SVG XXE (<!DOCTYPE svg [ <!ENTITY ...> ]>), 520 KiB trailing XSS SVG, and unrecognized bytes declared image/svg+xml ALL fail closed with blocked_svg
    const svgCases: Array<[string, Buffer]> = [
      ['xxe.svg', Buffer.from('<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><svg><text>&xxe;</text></svg>')],
      ['big-xss.svg', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(520 * 1024)}<script>alert(1)</script></svg>`)],
      ['obfuscated.svg', Buffer.from('   not really starting with svg root tag at all   ')],
    ]
    for (const [fname, buf] of svgCases) {
      const p = join(root, fname)
      writeFileSync(p, buf)
      const res = await normalizeImageAttachment({
        filePath: p,
        data: buf,
        name: fname,
        kind: 'image',
        declaredMediaType: 'image/svg+xml',
      })
      assert.equal(res.data, undefined, `${fname} must produce no output data`)
      assert.equal(res.imageError?.code, 'E_UNSUPPORTED_MEDIA', `${fname} must error with E_UNSUPPORTED_MEDIA`)
      assert.equal(res.imageError?.reason, 'blocked_svg', `${fname} must fail closed as blocked_svg`)
    }

    // 4) ImageMagick coder prefix + resource limits & ffmpeg -nostdin
    const magickWebp = buildImageMagickTranscodeArgs({
      filePath: '/tmp/a.webp',
      sourceMime: 'image/webp',
      targetFormat: 'png',
      maxDimension: 2048,
      quality: 84,
      tmpOut: '/tmp/out.png',
    })
    assert.ok(magickWebp)
    assert.deepEqual(magickWebp.slice(0, 6), ['-limit', 'area', '256MB', '-limit', 'memory', '256MB', '-limit', 'map', '512MB'].slice(0, 6))
    assert.deepEqual(magickWebp.slice(0, 9), ['-limit', 'area', '256MB', '-limit', 'memory', '256MB', '-limit', 'map', '512MB'])
    assert.equal(magickWebp[9], 'webp:/tmp/a.webp[0]')

    const magickHeic = buildImageMagickTranscodeArgs({
      filePath: '/tmp/photo.heic',
      sourceMime: 'image/heic',
      targetFormat: 'jpeg',
      maxDimension: 2048,
      quality: 84,
      tmpOut: '/tmp/out.jpg',
    })
    assert.ok(magickHeic)
    assert.equal(magickHeic[9], 'heic:/tmp/photo.heic[0]')

    // Disallowed/unknown MIME never gets passed to ImageMagick without a safe coder
    assert.equal(
      buildImageMagickTranscodeArgs({
        filePath: '/tmp/evil.mvg',
        sourceMime: 'image/x-mvg',
        targetFormat: 'png',
        maxDimension: 2048,
        quality: 84,
        tmpOut: '/tmp/out.png',
      }),
      undefined,
    )

    const ffmpegArgs = buildFfmpegTranscodeArgs({
      filePath: '/tmp/a.webp',
      targetFormat: 'png',
      maxDimension: 2048,
      quality: 84,
      tmpOut: '/tmp/out.png',
    })
    assert.equal(ffmpegArgs[0], '-nostdin')

    // 5) Every transcode child process receives scrubChildEnv(process.env) (no secret leakage) + hardened args
    const prevSecrets = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      AA_HUB_TOKEN: process.env.AA_HUB_TOKEN,
      DATABASE_URL: process.env.DATABASE_URL,
    }
    process.env.OPENAI_API_KEY = 'sk-secret-openai'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-secret'
    process.env.AA_HUB_TOKEN = 'aa-hub-secret'
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db'
    try {
      const webpPath = join(root, 'sample.webp')
      writeFileSync(webpPath, REAL_1X1_WEBP_VP8L)
      const calls: Array<{ bin: string; args: readonly string[]; env?: Record<string, string> }> = []
      await transcodeImageFile({
        filePath: webpPath,
        data: REAL_1X1_WEBP_VP8L,
        sourceMime: 'image/webp',
        targetFormat: 'png',
        knownWidth: 1,
        knownHeight: 1,
        _execFile: async (bin, args, options) => {
          calls.push({ bin, args, env: options.env })
          throw new Error('simulated tool unavailable')
        },
      })
      assert.ok(calls.length >= 3, `expected magick/convert/ffmpeg/dwebp attempts, got ${calls.map((c) => c.bin).join(', ')}`)
      for (const c of calls) {
        assert.ok(c.env, `${c.bin} must pass explicit scrubbed env`)
        assert.equal(c.env.OPENAI_API_KEY, undefined, `${c.bin} leaked OPENAI_API_KEY`)
        assert.equal(c.env.ANTHROPIC_API_KEY, undefined, `${c.bin} leaked ANTHROPIC_API_KEY`)
        assert.equal(c.env.AA_HUB_TOKEN, undefined, `${c.bin} leaked AA_HUB_TOKEN`)
        assert.equal(c.env.DATABASE_URL, undefined, `${c.bin} leaked DATABASE_URL`)
      }
      const magickCall = calls.find((c) => c.bin === 'magick')
      assert.ok(magickCall)
      assert.ok(magickCall.args.includes(`webp:${webpPath}[0]`))
      assert.ok(magickCall.args.includes('-limit'))
      const ffmpegCall = calls.find((c) => c.bin === 'ffmpeg')
      assert.ok(ffmpegCall)
      assert.equal(ffmpegCall.args[0], '-nostdin')
    } finally {
      for (const [k, v] of Object.entries(prevSecrets)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Adapters verify magic bytes, prefer normalizedLocalPath, and omit errored/SVG images (ACP, Claude, Codex)', () => {
  const mismatchedAtt: LocalAttachment = {
    id: 'att_mis',
    name: 'image.webp',
    kind: 'image',
    mediaType: 'image/webp', // deliberately wrong!
    localPath: '/tmp/raw/image.webp',
    normalizedLocalPath: '/tmp/raw/image.webp.norm.png',
    base64Image: REAL_1X1_PNG.toString('base64'),
  }
  const erroredAtt: LocalAttachment = {
    id: 'att_bad',
    name: 'broken.heic',
    kind: 'image',
    mediaType: 'image/heic',
    localPath: '/tmp/raw/broken.heic',
    imageError: {
      code: 'E_UNSUPPORTED_MEDIA',
      reason: 'transcode_unavailable',
      fileName: 'broken.heic',
      declaredMediaType: 'image/heic',
    },
  }
  const svgAtt: LocalAttachment = {
    id: 'att_svg',
    name: 'diagram.svg',
    kind: 'image',
    mediaType: 'image/svg+xml',
    localPath: '/tmp/raw/diagram.svg',
  }

  // ACP corrects mimeType to real image/png, uses normalizedLocalPath, skips erroredAtt image block
  const acpBlocks = buildAcpPromptBlocks('Check', [mismatchedAtt, erroredAtt], true)
  const acpImg = acpBlocks.find((b) => b.type === 'image') as any
  assert.ok(acpImg)
  assert.equal(acpImg.mimeType, 'image/png')
  assert.equal(acpBlocks.filter((b) => b.type === 'image').length, 1)
  assert.match((acpBlocks[0] as any).text, /image\.webp\.norm\.png/)

  // Claude corrects media_type to real image/png, uses normalizedLocalPath, skips erroredAtt image block
  const claudeBlocks = buildClaudeUserContent('Check', [mismatchedAtt, erroredAtt])
  const claudeImg = claudeBlocks.find((b) => b.type === 'image') as any
  assert.ok(claudeImg)
  assert.equal(claudeImg.source.media_type, 'image/png')
  assert.equal(claudeBlocks.filter((b) => b.type === 'image').length, 1)
  assert.match((claudeBlocks[0] as any).text, /image\.webp\.norm\.png/)

  // Codex uses normalizedLocalPath for valid images and skips errored/SVG images from localImage
  const codexInputs = buildCodexUserInputs('Check', [mismatchedAtt, erroredAtt, svgAtt])
  const localImages = codexInputs.filter((b) => b.type === 'localImage') as any[]
  assert.equal(localImages.length, 1)
  assert.equal(localImages[0].path, '/tmp/raw/image.webp.norm.png')
})

test('Antigravity ACP adapter fails fast on preflight imageError, auto-retries safe JPEG on 400, and never leaks raw INVALID_ARGUMENT (code 400)', async () => {
  const root = tmp()
  const fakeAgy = join(root, 'fake-agy.mjs')
  const stateFile = join(root, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ mode: 'fail_once_then_ok', attempts: 0 }))
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const statePath = ${JSON.stringify(stateFile)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (!msg.id) return
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } })
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-test-1' } })
  }
  if (msg.method === 'session/prompt') {
    const st = JSON.parse(readFileSync(statePath, 'utf8'))
    st.attempts += 1
    st.lastMimes = (msg.params.prompt || []).filter(b => b.type === 'image').map(b => b.mimeType)
    writeFileSync(statePath, JSON.stringify(st))
    const sid = msg.params.sessionId
    if (st.mode === 'fail_once_then_ok' && st.attempts === 1) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\\n' } } } })
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
    if (st.mode === 'always_400') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\\n' } } } })
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered image OK' } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
  )
  chmodSync(fakeAgy, 0o755)

  const pngPath = join(root, 'shot.png')
  writeFileSync(pngPath, REAL_1X1_PNG)
  const adapter = createDialectAcpAdapter('antigravity', { command: fakeAgy })

  try {
    const session = await adapter.open({ sessionId: 'agy-s1', cwd: root })
    const evs: SessionEventDraft[] = []
    session.onEvent((e) => evs.push(e))

    // 1) Preflight imageError fails fast without invoking fake-agy session/prompt at all
    await session.prompt('11111111-1111-4111-8111-111111111111', 'look', { kind: 'user' }, [{
      id: 'att_err',
      name: 'bad.webp',
      kind: 'image',
      mediaType: 'image/webp',
      localPath: join(root, 'bad.webp'),
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: 'corrupt_image',
        fileName: 'bad.webp',
        declaredMediaType: 'image/webp',
      },
    }])
    const ended1 = evs.find((e) => e.kind === 'turn_ended') as any
    assert.ok(ended1)
    assert.equal(ended1.outcome.kind, 'failed')
    assert.equal(ended1.outcome.failure, 'invalid_request')
    assert.match(ended1.outcome.reason, /bad\.webp/)
    assert.match(ended1.outcome.reason, /PNG, JPEG/)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).attempts, 0, 'preflight must not hit upstream')

    // 2) Upstream returns INVALID_ARGUMENT (code 400) on 1st attempt -> auto safe-JPEG fallback succeeds seamlessly on macOS!
    if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
      const beforeLen = evs.length
      await session.prompt('22222222-2222-4222-8222-222222222222', 'describe', { kind: 'user' }, [{
        id: 'att_ok',
        name: 'image.webp',
        kind: 'image',
        mediaType: 'image/png',
        originalMediaType: 'image/webp',
        localPath: pngPath,
        base64Image: REAL_1X1_PNG.toString('base64'),
      }])
      await waitFor(() => evs.slice(beforeLen).some((e) => e.kind === 'turn_ended'), 5000, 'fallback retry turn')
      const ended2 = evs.slice(beforeLen).find((e) => e.kind === 'turn_ended') as any
      assert.equal(ended2.outcome.kind, 'completed')
      const txt2 = evs.slice(beforeLen).filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join('')
      assert.equal(txt2, 'Recovered image OK')
      const st = JSON.parse(readFileSync(stateFile, 'utf8'))
      assert.equal(st.attempts, 2)
      assert.deepEqual(st.lastMimes, ['image/jpeg'])
    }

    // 3) Upstream persistently returns INVALID_ARGUMENT (code 400) -> translated to clear structured error, NEVER raw 400!
    writeFileSync(stateFile, JSON.stringify({ mode: 'always_400', attempts: 0 }))
    const beforeLen3 = evs.length
    await session.prompt('33333333-3333-4333-8333-333333333333', 'describe', { kind: 'user' }, [{
      id: 'att_fail',
      name: 'image.webp',
      kind: 'image',
      mediaType: 'image/png',
      originalMediaType: 'image/webp',
      localPath: pngPath,
      base64Image: REAL_1X1_PNG.toString('base64'),
    }])
    await waitFor(() => evs.slice(beforeLen3).some((e) => e.kind === 'turn_ended'), 5000, 'always_400 turn')
    const turn3Evs = evs.slice(beforeLen3)
    const ended3 = turn3Evs.find((e) => e.kind === 'turn_ended') as any
    assert.equal(ended3.outcome.kind, 'failed')
    assert.equal(ended3.outcome.failure, 'invalid_request')
    assert.match(ended3.outcome.reason, /image\.webp/)
    assert.match(ended3.outcome.reason, /Antigravity/)
    assert.match(ended3.outcome.reason, /PNG, JPEG/)
    assert.ok(!ended3.outcome.reason.includes('INVALID_ARGUMENT (code 400)'), 'must NEVER leak raw INVALID_ARGUMENT (code 400)')
    const leakedText = turn3Evs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join('')
    assert.equal(leakedText, '', 'must not flush raw ⚠ INVALID_ARGUMENT banner into assistant text')
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
