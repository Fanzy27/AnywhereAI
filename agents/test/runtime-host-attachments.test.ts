import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
// @ts-expect-error production runtime is plain ESM
import { buildCommandSubmittedAttachments, buildPromptContent, resolveRasterImage, sendPromptWithAttachments } from '../runtime/host-attachments.mjs'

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
    { type: 'text', text: '[Attached file: gone.pdf (unavailable on host)]' },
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
