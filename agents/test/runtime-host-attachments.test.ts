import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
// @ts-expect-error production runtime is plain ESM
import { HOST_ATTACHMENT_NOTE_PREFIX, buildCommandSubmittedAttachments, buildPromptContent, formatAttachmentReference, formatModelImageFallbackNote, isModelDoesNotSupportImagesError, isUnsupportedImageError, mapDshCommandErrorCode, resolveRasterImage, sendPromptWithAttachments, sniffImageMagic, sniffRasterMime } from '../runtime/host-attachments.mjs'
// @ts-expect-error production runtime is plain ESM
import { DshProjector } from '../runtime/projector.mjs'

async function collectStream(iterable: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of iterable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function makeMockCtx() {
  let seq = 0
  const uploads: Array<{ sessionId: string; name?: string; bytes: Buffer; receiptId: string }> = []
  const fileUploads = {
    async uploadStream(req: { sessionId: string; data: AsyncIterable<Uint8Array>; name?: string }) {
      const bytes = await collectStream(req.data)
      const receiptId = `rcpt-${++seq}`
      uploads.push({ sessionId: req.sessionId, ...(req.name ? { name: req.name } : {}), bytes, receiptId })
      return { receiptId, file: { attachmentId: `att-${seq}`, name: req.name ?? 'file', bytes: bytes.byteLength } }
    },
  }
  const ctx = {
    get(name: string) {
      if (name === 'fileUploads') return fileUploads
      return undefined
    },
  }
  return { ctx, uploads }
}

test('raster images use base64Image or localPath and strip data URL prefixes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-img-'))
  try {
    const imgPath = join(dir, 'photo.jpg')
    const rawJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
    writeFileSync(imgPath, rawJpg)

    const { ctx, uploads } = makeMockCtx()
    const content = await buildPromptContent({
      ctx,
      sessionId: 'dsh-s1',
      text: 'inspect both images',
      attachments: [
        {
          id: 'a1',
          name: 'inline.png',
          kind: 'image',
          mediaType: 'image/png',
          localPath: join(dir, 'unused.png'),
          base64Image: 'data:image/png;base64,iVBORw0KGgo=',
        },
        {
          id: 'a2',
          name: 'photo.jpg',
          kind: 'image',
          mediaType: 'image/jpeg',
          localPath: imgPath,
        },
      ],
    })

    assert.equal(uploads.length, 0)
    assert.deepEqual(content, [
      { type: 'text', text: 'inspect both images' },
      { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'inline.png' },
      { type: 'image', mediaType: 'image/jpeg', data: rawJpg.toString('base64'), name: 'photo.jpg' },
      { type: 'text', text: '[Attached image: inline.png (image/png, attachment_id=a1)]' },
      { type: 'text', text: `[Attached image: photo.jpg (image/jpeg, attachment_id=a2) at ${imgPath}]` },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-image files (.pdf, .ts, .json, .zip) and non-raster images (heic, svg) stream through fileUploads to receiptIds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-files-'))
  try {
    const pdfPath = join(dir, 'spec.pdf')
    const tsPath = join(dir, 'index.ts')
    const heicPath = join(dir, 'live.heic')
    const svgPath = join(dir, 'icon.svg')
    writeFileSync(pdfPath, '%PDF-1.7\n')
    writeFileSync(tsPath, 'export const ok = true\n')
    writeFileSync(heicPath, Buffer.from([0, 1, 2, 3]))
    writeFileSync(svgPath, '<svg></svg>')

    const { ctx, uploads } = makeMockCtx()
    const content = await buildPromptContent({
      ctx,
      sessionId: 'dsh-s2',
      text: '',
      attachments: [
        { id: 'f1', name: 'spec.pdf', kind: 'file', mediaType: 'application/pdf', localPath: pdfPath },
        { id: 'f2', name: 'index.ts', kind: 'file', mediaType: 'text/typescript', localPath: tsPath },
        { id: 'f3', name: 'live.heic', kind: 'image', mediaType: 'image/heic', localPath: heicPath },
        { id: 'f4', name: 'icon.svg', kind: 'image', mediaType: 'image/svg+xml', localPath: svgPath },
      ],
    })

    assert.equal(uploads.length, 4)
    assert.equal(uploads[0]!.bytes.toString('utf8'), '%PDF-1.7\n')
    assert.equal(uploads[1]!.bytes.toString('utf8'), 'export const ok = true\n')
    assert.deepEqual(content, [
      { type: 'file', receiptId: 'rcpt-1' },
      { type: 'file', receiptId: 'rcpt-2' },
      { type: 'file', receiptId: 'rcpt-3' },
      { type: 'file', receiptId: 'rcpt-4' },
      { type: 'text', text: `[Attached file: spec.pdf (application/pdf, attachment_id=f1) at ${pdfPath}]` },
      { type: 'text', text: `[Attached file: index.ts (text/typescript, attachment_id=f2) at ${tsPath}]` },
      { type: 'text', text: `[Attached image: live.heic (image/heic, attachment_id=f3) at ${heicPath}]` },
      { type: 'text', text: `[Attached image: icon.svg (image/svg+xml, attachment_id=f4) at ${svgPath}]` },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendPromptWithAttachments retries with forceFiles=true when model rejects image modality', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-fallback-'))
  try {
    const pngPath = join(dir, 'chart.png')
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    writeFileSync(pngPath, pngBytes)

    const { ctx, uploads } = makeMockCtx()
    const promptCalls: Array<{ requestId: string; sessionId: string; mode: string; content: unknown[] }> = []
    const controller = {
      async prompt(req: { requestId: string; sessionId: string; mode: string; content: unknown[] }) {
        promptCalls.push(req)
        if (promptCalls.length === 1) {
          throw Object.assign(new Error('Model "deepseek-v3" does not support image input.'), {
            details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
          })
        }
        return { accepted: true }
      },
    }

    const res = await sendPromptWithAttachments({
      ctx,
      controller,
      sessionId: 'dsh-text-only',
      requestId: 'req-1',
      text: 'describe chart',
      attachments: [
        { id: 'img-1', name: 'chart.png', kind: 'image', mediaType: 'image/png', localPath: pngPath },
      ],
    })

    assert.deepEqual(res, { accepted: true })
    assert.equal(promptCalls.length, 2)
    assert.equal((promptCalls[0]!.content[1] as { type: string }).type, 'image')
    assert.equal((promptCalls[1]!.content[1] as { type: string; receiptId?: string }).type, 'file')
    assert.equal((promptCalls[1]!.content[1] as { receiptId?: string }).receiptId, 'rcpt-1')
    assert.equal(promptCalls[1]!.requestId, 'req-1')
    assert.deepEqual(uploads[0]!.bytes, pngBytes)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing or unreadable localPath degrades gracefully to descriptive text without crashing send', async () => {
  const { ctx } = makeMockCtx()
  const promptCalls: Array<{ content: unknown[] }> = []
  const controller = {
    async prompt(req: { content: unknown[] }) {
      promptCalls.push(req)
      return { accepted: true }
    },
  }

  const res = await sendPromptWithAttachments({
    ctx,
    controller,
    sessionId: 'dsh-s3',
    requestId: 'req-missing',
    text: '',
    attachments: [
      { id: 'missing-1', name: 'gone.pdf', kind: 'file', mediaType: 'application/pdf', localPath: '/nonexistent/path/gone.pdf' },
    ],
  })

  assert.deepEqual(res, { accepted: true })
  assert.deepEqual(promptCalls[0]!.content, [
    { type: 'text', text: '[Attached file: gone.pdf (application/pdf, attachment_id=missing-1, unavailable on host)]' },
  ])
})

test('buildCommandSubmittedAttachments always returns an array and stages images and files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-cmd-att-'))
  try {
    const txtPath = join(dir, 'notes.txt')
    writeFileSync(txtPath, 'hello')
    const { ctx } = makeMockCtx()

    const empty = await buildCommandSubmittedAttachments({ ctx, sessionId: 's1', attachments: undefined })
    assert.ok(Array.isArray(empty))
    assert.equal(empty.length, 0)

    const mixed = await buildCommandSubmittedAttachments({
      ctx,
      sessionId: 's1',
      attachments: [
        { id: 'i1', name: 'a.png', kind: 'image', mediaType: 'image/png', base64Image: 'AAAA', localPath: '' },
        { id: 'f1', name: 'notes.txt', kind: 'file', mediaType: 'text/plain', localPath: txtPath },
      ],
    })
    assert.deepEqual(mixed, [
      { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'a.png' },
      { type: 'file', receiptId: 'rcpt-1' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveRasterImage strips multi-parameter Data URLs and embedded whitespace cleanly', async () => {
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const wrappedDataUrl = `data:image/png;charset=utf-8;name=dot.png;base64,${pngB64.slice(0, 24)}\r\n ${pngB64.slice(24)}`
  const resolved = await resolveRasterImage({
    id: 'img-param',
    name: 'dot.png',
    kind: 'image',
    mediaType: 'image/png',
    base64Image: wrappedDataUrl,
  })
  assert.deepEqual(resolved, {
    mediaType: 'image/png',
    data: pngB64,
    name: 'dot.png',
  })
})

const desktopNm = new URL('../../desktop/runtime/node_modules', import.meta.url).pathname
const hasRealAttachmentStore = existsSync(join(desktopNm, '@deepseek-ai', 'dsh-attachment', 'lib', 'index.js'))
  && existsSync(join(desktopNm, '@deepseek-ai', 'dsh-attachment-local', 'lib', 'index.js'))

if (hasRealAttachmentStore) {
  test('multi-parameter Data URLs with whitespace pass real DSH 0.2.2-rc.1 LocalAttachmentStore & admitEncodedImages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-real-att-'))
    try {
      const [{ Context }, { admitEncodedImages }, { LocalAttachmentStore }] = await Promise.all([
        import(pathToFileURL(join(desktopNm, '@deepseek-ai', 'cordis', 'lib', 'index.js')).href),
        import(pathToFileURL(join(desktopNm, '@deepseek-ai', 'dsh-attachment', 'lib', 'index.js')).href),
        import(pathToFileURL(join(desktopNm, '@deepseek-ai', 'dsh-attachment-local', 'lib', 'index.js')).href),
      ])
      const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      const dataUrl = `data:image/png;charset=utf-8;base64,${pngB64.slice(0, 20)}\n  ${pngB64.slice(20)}`
      const { ctx } = makeMockCtx()
      const content = await buildPromptContent({
        ctx,
        sessionId: 'dsh-real-att',
        text: 'check image',
        attachments: [{ id: 'a1', name: 'pixel.png', kind: 'image', mediaType: 'image/png', base64Image: dataUrl }],
      })
      const imgPart = content.find((p: any) => p.type === 'image') as { mediaType: string; data: string; name?: string }
      assert.equal(imgPart.data, pngB64)

      const cordisCtx = new Context()
      const store = new LocalAttachmentStore(cordisCtx, { dshHome: dir })
      const refs = await admitEncodedImages(store, [imgPart])
      assert.equal(refs.length, 1)
      assert.ok(refs[0]!.mediaType === 'image/png' || refs[0]!.mediaType === 'image/webp')
      await cordisCtx.fiber.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('sniffRasterMime corrects mismatched MIME/extension before DSH image admission', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-sniff-'))
  try {
    const fakePngPath = join(dir, 'actually-jpeg.png')
    const rawJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
    writeFileSync(fakePngPath, rawJpg)

    assert.equal(sniffRasterMime(rawJpg), 'image/jpeg')
    assert.equal(sniffRasterMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
    assert.equal(sniffRasterMime(Buffer.from('GIF89a')), 'image/gif')
    assert.equal(sniffRasterMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), 'image/webp')

    const fromDisk = await resolveRasterImage({
      id: 'att_mismatch',
      name: 'actually-jpeg.png',
      kind: 'image',
      mediaType: 'image/png',
      localPath: fakePngPath,
    })
    assert.equal(fromDisk?.mediaType, 'image/jpeg')

    const fromB64 = await resolveRasterImage({
      id: 'att_mismatch_b64',
      name: 'actually-jpeg.png',
      kind: 'image',
      mediaType: 'image/png',
      base64Image: rawJpg.toString('base64'),
    })
    assert.equal(fromB64?.mediaType, 'image/jpeg')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendPromptWithAttachments degrades cleanly across image -> file -> text-path even when sharp or fileUploads fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-3tier-'))
  try {
    const pngPath = join(dir, 'shot.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    writeFileSync(pngPath, pngBytes)

    // Case 1: Model is text-only AND fileUploads.uploadStream throws ATTACHMENT_WRITE_FAILED (e.g. ProtectSystem=strict)
    const brokenFileUploadsCtx = {
      get(name: string) {
        if (name === 'fileUploads') {
          return {
            async uploadStream() {
              throw Object.assign(new Error('EROFS: read-only file system during fsync'), {
                details: { reason: 'ATTACHMENT_WRITE_FAILED' },
              })
            },
          }
        }
        return undefined
      },
    }
    const calls1: Array<{ content: Array<{ type: string; text?: string }> }> = []
    const controller1 = {
      async prompt(req: { content: Array<{ type: string; text?: string }> }) {
        calls1.push(req)
        if (calls1.length === 1) {
          throw Object.assign(new Error('Model "deepseek-flash" does not support image input.'), {
            code: 'session/attachment-invalid',
            details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
          })
        }
        return { accepted: true }
      },
    }
    const res1 = await sendPromptWithAttachments({
      ctx: brokenFileUploadsCtx,
      controller: controller1,
      sessionId: 'dsh-chief',
      requestId: 'req-ro',
      text: '把截图转给 Mac 上的 Claude',
      attachments: [{ id: 'att_abc123', name: 'shot.png', kind: 'image', mediaType: 'image/png', localPath: pngPath }],
    })
    assert.deepEqual(res1, { accepted: true })
    assert.equal(calls1.length, 2)
    assert.equal(calls1[1]!.content.length, 3)
    assert.deepEqual(calls1[1]!.content.slice(0, 2), [
      { type: 'text', text: '把截图转给 Mac 上的 Claude' },
      { type: 'text', text: `[Attached image: shot.png (image/png, attachment_id=att_abc123) at ${pngPath}]` },
    ])
    assert.equal(calls1[1]!.content[2]!.type, 'text')
    assert.ok(calls1[1]!.content[2]!.text?.startsWith(HOST_ATTACHMENT_NOTE_PREFIX))
    assert.ok(calls1[1]!.content[2]!.text?.includes('att_abc123'))
    assert.ok(calls1[1]!.content[2]!.text?.includes('Settings › Agents & models'))

    // Case 2: Tier 1 fails with missing sharp / INVALID_IMAGE, Tier 2 file receipt fails with FILE_NOT_STAGED -> Tier 3 pure text-path succeeds
    const { ctx: okUploadCtx } = makeMockCtx()
    const calls2: Array<{ content: Array<{ type: string; text?: string; receiptId?: string }> }> = []
    const controller2 = {
      async prompt(req: { content: Array<{ type: string; text?: string; receiptId?: string }> }) {
        calls2.push(req)
        if (calls2.length === 1) {
          throw Object.assign(new Error('Could not load the "sharp" module using the linux-x64 runtime'), {
            code: 'session/attachment-invalid',
            details: { reason: 'INVALID_IMAGE' },
          })
        }
        if (calls2.length === 2) {
          throw Object.assign(new Error('file receipt rejected'), {
            code: 'session/attachment-invalid',
            details: { reason: 'FILE_NOT_STAGED' },
          })
        }
        return { accepted: true }
      },
    }
    const res2 = await sendPromptWithAttachments({
      ctx: okUploadCtx,
      controller: controller2,
      sessionId: 'dsh-chief',
      requestId: 'req-3tier',
      text: 'forward this',
      attachments: [{ id: 'att_xyz789', name: 'shot.png', kind: 'image', mediaType: 'image/png', localPath: pngPath }],
    })
    assert.deepEqual(res2, { accepted: true })
    assert.equal(calls2.length, 3)
    assert.equal(calls2[0]!.content.some((p) => p.type === 'image'), true)
    assert.equal(calls2[1]!.content.some((p) => p.type === 'file'), true)
    assert.deepEqual(calls2[2]!.content, [
      { type: 'text', text: 'forward this' },
      { type: 'text', text: `[Attached image: shot.png (image/png, attachment_id=att_xyz789) at ${pngPath}]` },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isUnsupportedImageError and mapDshCommandErrorCode cover DSH attachment & session errors cleanly', () => {
  assert.equal(isUnsupportedImageError({ details: { reason: 'IMAGE_TYPE_MISMATCH' } }), true)
  assert.equal(isUnsupportedImageError({ details: { reason: 'ATTACHMENT_WRITE_FAILED' } }), true)
  assert.equal(isUnsupportedImageError({ code: 'session/attachment-invalid', message: 'bad' }), true)
  assert.equal(isUnsupportedImageError(new Error('Could not load the "sharp" module')), true)
  assert.equal(isUnsupportedImageError(new Error('INVALID_ARGUMENT (code 400): Request contains an invalid argument.')), true)
  assert.equal(isUnsupportedImageError(new Error('INVALID_ARGUMENT (code 400): Unable to process input image')), true)
  assert.equal(isUnsupportedImageError(new Error('decoded image size exceeds 1024x expansion limit')), true)
  assert.equal(isUnsupportedImageError(new Error('E_UNSUPPORTED_MEDIA: unsupported format')), true)
  assert.equal(isUnsupportedImageError(new Error('unrelated network timeout')), false)

  assert.equal(mapDshCommandErrorCode({ code: 'session/not-found' }), 'E_SESSION_NOT_FOUND')
  assert.equal(mapDshCommandErrorCode({ code: 'session/attachment-invalid' }), 'E_INPUT_REJECTED')
  assert.equal(mapDshCommandErrorCode({ code: 'E_CONFLICT' }), 'E_CONFLICT')
  assert.equal(mapDshCommandErrorCode({ code: 'unknown/err' }, 'E_DSH_COMMAND_FAILED'), 'E_DSH_COMMAND_FAILED')
  assert.equal(
    formatAttachmentReference({ id: 'att_1', name: 'pic.png', kind: 'image', mediaType: 'image/png', localPath: '/tmp/a/pic.png' }, { readable: true }),
    '[Attached image: pic.png (image/png, attachment_id=att_1) at /tmp/a/pic.png]',
  )
})

test('sniffImageMagic & resolveRasterImage guard non-raster formats, imageError, and normalizedLocalPath', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-magic-'))
  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const bmpBytes = Buffer.from([
      0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0x36, 0, 0, 0,
      40, 0, 0, 0, // BITMAPINFOHEADER (40 bytes)
    ])
    const tiffBytes = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0, 0, 0, 0])
    const avifBytes = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0])
    const heicBytes = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0])

    assert.equal(sniffImageMagic(pngBytes), 'image/png')
    assert.equal(sniffImageMagic(bmpBytes), 'image/bmp')
    assert.equal(sniffImageMagic(tiffBytes), 'image/tiff')
    assert.equal(sniffImageMagic(avifBytes), 'image/avif')
    assert.equal(sniffImageMagic(heicBytes), 'image/heic')

    // BMP/HEIC/AVIF disguised as image/png must NOT be passed as raster image/png
    const disguisedBmp = join(dir, 'disguised.png')
    writeFileSync(disguisedBmp, bmpBytes)
    assert.equal(
      await resolveRasterImage({ id: 'a_bmp', name: 'disguised.png', kind: 'image', mediaType: 'image/png', localPath: disguisedBmp }),
      undefined,
    )

    // Attachment with imageError is skipped from inline raster image blocks
    const okPng = join(dir, 'ok.png')
    writeFileSync(okPng, pngBytes)
    assert.equal(
      await resolveRasterImage({
        id: 'a_err',
        name: 'broken.png',
        kind: 'image',
        mediaType: 'image/png',
        localPath: okPng,
        imageError: { code: 'E_UNSUPPORTED_MEDIA', reason: 'corrupt_image', message: 'corrupt' },
      }),
      undefined,
    )

    // normalizedLocalPath takes precedence over raw localPath (e.g. original HEIC -> normalized PNG)
    const rawHeic = join(dir, 'photo.heic')
    const normPng = join(dir, 'photo.heic.norm.png')
    writeFileSync(rawHeic, heicBytes)
    writeFileSync(normPng, pngBytes)
    const resolved = await resolveRasterImage({
      id: 'a_norm',
      name: 'photo.heic',
      kind: 'image',
      mediaType: 'image/png',
      localPath: rawHeic,
      normalizedLocalPath: normPng,
    })
    assert.ok(resolved)
    assert.equal(resolved.mediaType, 'image/png')
    assert.equal(resolved.data, pngBytes.toString('base64'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MODEL_DOES_NOT_SUPPORT_IMAGES degradation records exact allowed paths, injects modality guidance note, and projector strips it from user bubbles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-degrade-'))
  try {
    const rawPath = join(dir, 'attachments', 'ses_1', 'att_shot_1_photo.webp')
    const normPath = `${rawPath}.norm.png`
    const stagedHostPath = join(dir, 'dsh', 'attachments', 'v1', 'files', 'abcd1234', 'photo.webp')
    mkdirSync(join(dir, 'attachments', 'ses_1'), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    writeFileSync(rawPath, Buffer.from('RIFFxxxxWEBP'))
    writeFileSync(normPath, pngBytes)

    const { ctx: baseCtx } = makeMockCtx()
    const ctx = {
      get(name: string) {
        if (name === 'attachments') {
          return {
            fileHostPath: () => stagedHostPath,
          }
        }
        return baseCtx.get(name)
      },
    }

    const allowedPaths: string[] = []
    const promptCalls: Array<{ content: any[] }> = []
    const controller = {
      async prompt(req: { content: any[] }) {
        promptCalls.push(req)
        if (promptCalls.length === 1) {
          throw Object.assign(new Error('Model "deepseek-chat" does not support image input.'), {
            details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
          })
        }
        return { accepted: true }
      },
    }

    assert.equal(isModelDoesNotSupportImagesError({ details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } }), true)

    await sendPromptWithAttachments({
      ctx,
      controller,
      sessionId: 'dsh-chief',
      requestId: 'req-mod-1',
      text: '帮我看下这张报错截图',
      attachments: [
        {
          id: 'att_shot_1',
          name: 'photo.webp',
          kind: 'image',
          mediaType: 'image/png',
          localPath: rawPath,
          normalizedLocalPath: normPath,
        },
      ],
      onAllowedReadPath: (p: string) => allowedPaths.push(p),
    })

    assert.equal(promptCalls.length, 2)
    assert.ok(allowedPaths.includes(rawPath), 'must register raw localPath')
    assert.ok(allowedPaths.includes(normPath), 'must register normalizedLocalPath')
    assert.ok(allowedPaths.includes(stagedHostPath), 'must register DSH fileHostPath')

    const tier2Content = promptCalls[1]!.content
    const lastPart = tier2Content[tier2Content.length - 1]
    assert.equal(lastPart.type, 'text')
    assert.ok(lastPart.text.startsWith(HOST_ATTACHMENT_NOTE_PREFIX))
    assert.ok(lastPart.text.includes('att_shot_1'))
    assert.ok(lastPart.text.includes('Settings › Agents & models'))
    assert.equal(
      tier2Content.some((p: any) => p.type === 'text' && p.text.includes(`at ${normPath}`)),
      true,
      'degraded reference must prefer normalizedLocalPath when readable',
    )

    // Verify DshProjector strips BOTH trailing [Anywhere attachment note: ...] and [Attached image: ...] cleanly
    const emitted: any[] = []
    const projector = new DshProjector((e: any) => emitted.push(e))
    projector.event({
      type: 'user/message',
      data: {
        id: 'm_mod_1',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '帮我看下这张报错截图' },
          { type: 'text', text: `[Attached image: photo.webp (image/png, attachment_id=att_shot_1) at ${normPath}]` },
          { type: 'text', text: formatModelImageFallbackNote([{ id: 'att_shot_1', kind: 'image', mediaType: 'image/png' }]) },
        ],
      },
    })
    const userMsg = emitted.find((e) => e.kind === 'user_message')
    assert.ok(userMsg)
    assert.equal(userMsg.input, '帮我看下这张报错截图', 'host attachment note must not leak into UI user bubble')
    assert.equal(userMsg.attachments?.[0]?.id, 'att_shot_1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('host-attachments tags onAllowedReadPath source (local vs staged) and DshProjector prevents false-positive stripping and false-negative leaks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-host-att-proj-'))
  try {
    const rawPath = join(dir, 'attachments', 'ses_1', 'att_1_doc.pdf')
    const stagedHostPath = join(dir, 'dsh', 'attachments', 'v1', 'files', 'abcd', 'doc.pdf')
    mkdirSync(join(dir, 'attachments', 'ses_1'), { recursive: true })
    writeFileSync(rawPath, Buffer.from('%PDF-1.4\n'))

    const { ctx: baseCtx } = makeMockCtx()
    const ctx = {
      get(name: string) {
        if (name === 'attachments') return { fileHostPath: () => stagedHostPath }
        return baseCtx.get(name)
      },
    }

    const recorded: Array<{ path: string; source: string | undefined }> = []
    await buildCommandSubmittedAttachments({
      ctx,
      sessionId: 'dsh-1',
      attachments: [{ id: 'att_1', name: 'doc.pdf', kind: 'file', mediaType: 'application/pdf', localPath: rawPath }],
      onAllowedReadPath: (p: string, src?: string) => recorded.push({ path: p, source: src }),
    })
    assert.deepEqual(recorded, [
      { path: rawPath, source: 'local' },
      { path: stagedHostPath, source: 'staged' },
    ])

    // 1. False-positive guard: user typing a message starting with `[Anywhere attachment note:` with NO attachments MUST stay intact
    const emitted1: any[] = []
    const p1 = new DshProjector((e: any) => emitted1.push(e))
    const userNoteText = '[Anywhere attachment note: The current model does not declare image input capability, why did I see this?]'
    p1.event({
      type: 'user/message',
      data: {
        id: 'm_fp_1',
        source: { kind: 'user' },
        content: [{ type: 'text', text: userNoteText }],
      },
    })
    assert.equal(emitted1.find((e) => e.kind === 'user_message')?.input, userNoteText)

    // 2. False-positive guard: user typing `[Anywhere attachment note: ...]` WITH an attachment (preceding `[Attached image: ...]`) MUST NOT be stripped!
    const emitted2: any[] = []
    const p2 = new DshProjector((e: any) => emitted2.push(e))
    p2.event({
      type: 'user/message',
      data: {
        id: 'm_fp_2',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: userNoteText },
          { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'text', text: `[Attached image: shot.png (image/png, attachment_id=att_fp2) at ${rawPath}]` },
        ],
      },
    })
    const msg2 = emitted2.find((e) => e.kind === 'user_message')
    assert.equal(msg2?.input, userNoteText, 'user prose before attachment refs must never be stripped')
    assert.equal(msg2?.attachments?.[0]?.id, 'att_fp2')

    // 3. False-negative guard: replay with native file block + real host fallback note (even without `[Attached ...]` text line) MUST strip the host note
    const emitted3: any[] = []
    const p3 = new DshProjector((e: any) => emitted3.push(e))
    p3.event({
      type: 'user/message',
      data: {
        id: 'm_fn_1',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '看看这个' },
          { type: 'file', attachment: { attachmentId: 'dsh-f-1', name: 'shot.png', bytes: 123 } },
          { type: 'text', text: formatModelImageFallbackNote([{ id: 'att_fn1', kind: 'image', mediaType: 'image/png' }]) },
        ],
      },
    })
    const msg3 = emitted3.find((e) => e.kind === 'user_message')
    assert.equal(msg3?.input, '看看这个', 'host fallback note must be stripped even when only native file block is present')
    assert.equal(msg3?.attachments?.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
