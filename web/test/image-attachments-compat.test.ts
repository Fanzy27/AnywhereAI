import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import enChat from '../src/i18n/en/chat.ts'
import zhChat from '../src/i18n/zh/chat.ts'
import enLive from '../src/i18n/en/live.ts'
import zhLive from '../src/i18n/zh/live.ts'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const makeT = (dict: Record<string, string>) => (k: string, p?: Record<string, string | number>) => {
  let s = dict[k] ?? k
  if (p) for (const [pk, pv] of Object.entries(p)) s = s.split(`{${pk}}`).join(String(pv))
  return s
}

const REAL_1X1_PNG = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
))
const REAL_1X1_WEBP = Uint8Array.from(Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64'))
const HEIC_HEADER = Uint8Array.from(Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic', 'latin1'))

test('Web attachments: MIME alias normalization, magic-byte sniffing, fake-image rejection, and unsafe SVG block', async () => {
  const att = await loadTs<typeof import('../src/lib/api/attachments.ts')>('../src/lib/api/attachments.ts')

  // Alias canonicalization & expanded extensions
  assert.equal(att.inferAttachmentMediaType({ type: 'image/jpg', name: 'a.jpg' }), 'image/jpeg')
  assert.equal(att.inferAttachmentMediaType({ type: 'image/x-png', name: 'a.png' }), 'image/png')
  assert.equal(att.inferAttachmentMediaType({ type: 'image/x-ms-bmp', name: 'a.bmp' }), 'image/bmp')
  assert.equal(att.inferAttachmentMediaType({ type: '', name: 'icon.ico' }), 'image/x-icon')
  assert.equal(att.inferAttachmentMediaType({ type: '', name: 'vector.svg' }), 'image/svg+xml')
  assert.equal(att.inferAttachmentMediaType({ type: '', name: 'photo.jxl' }), 'image/jxl')

  // HTML disguised as image.webp -> throws structured E_UNSUPPORTED_MEDIA (mime_mismatch)
  const fakeHtmlImg = new File([Buffer.from('<!DOCTYPE html><html><body>502</body></html>')], 'image.webp', { type: 'image/webp' })
  await assert.rejects(
    att.compressImageIfNeeded(fakeHtmlImg),
    (e: any) => e?.code === 'E_UNSUPPORTED_MEDIA' && e?.details?.reason === 'mime_mismatch' && e?.details?.fileName === 'image.webp' && e?.details?.detectedMediaType === 'text/html',
  )

  // Unsafe SVG with <script> -> throws E_VALIDATION (svg_unsafe)
  const badSvg = new File([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')], 'evil.svg', { type: 'image/svg+xml' })
  await assert.rejects(
    att.compressImageIfNeeded(badSvg, { rasterizeSvg: true }),
    (e: any) => e?.code === 'E_VALIDATION' && e?.details?.reason === 'svg_unsafe' && e?.details?.fileName === 'evil.svg',
  )

  // Real PNG bytes named image.webp -> auto-corrected to truthful image/png + image.png
  const pngAsWebp = new File([REAL_1X1_PNG], 'image.webp', { type: 'image/webp' })
  const fixed = await att.compressImageIfNeeded(pngAsWebp)
  assert.equal(fixed.mediaType, 'image/png')
  assert.equal(fixed.name, 'image.png')
})

test('Web compressImageIfNeeded converts WebP, BMP, AVIF, and clean SVG to universal PNG/JPEG (never WebP) and handles corrupt vs HEIC', async () => {
  const att = await loadTs<typeof import('../src/lib/api/attachments.ts')>('../src/lib/api/attachments.ts')

  // Minimal mocked DOM canvas + createImageBitmap to exercise browser transcoding deterministically
  const origDoc = (globalThis as any).document
  const origCreateBitmap = (globalThis as any).createImageBitmap
  const origImage = (globalThis as any).Image
  const origCreateUrl = URL.createObjectURL
  const origRevokeUrl = URL.revokeObjectURL
  const canvasMimeCalls: string[] = []
  let bitmapShouldFail = false

  ;(globalThis as any).document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') return {}
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          fillStyle: '',
          fillRect: () => {},
          drawImage: () => {},
        }),
        toBlob: (cb: (b: Blob | null) => void, mime: string) => {
          canvasMimeCalls.push(mime)
          if (mime === 'image/png') cb(new Blob([REAL_1X1_PNG], { type: 'image/png' }))
          else if (mime === 'image/jpeg') cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])], { type: 'image/jpeg' }))
          else cb(null)
        },
      }
    },
  }
  ;(globalThis as any).createImageBitmap = async () => {
    if (bitmapShouldFail) throw new Error('cannot decode')
    return { width: 1200, height: 800, close: () => {} }
  }
  ;(globalThis as any).Image = class MockImage {
    naturalWidth = 256
    naturalHeight = 256
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    set src(_v: string) {
      setTimeout(() => {
        if (bitmapShouldFail) this.onerror?.()
        else this.onload?.()
      }, 0)
    }
  }
  ;(URL as any).createObjectURL = () => 'blob:mock'
  ;(URL as any).revokeObjectURL = () => {}

  try {
    // 1. Real WebP -> transcoded to universal image/png (NEVER image/webp!)
    const webpFile = new File([REAL_1X1_WEBP], 'image.webp', { type: 'image/webp' })
    const outWebp = await att.compressImageIfNeeded(webpFile)
    assert.equal(outWebp.mediaType, 'image/png')
    assert.equal(outWebp.name, 'image.png')
    assert.ok(!canvasMimeCalls.includes('image/webp'), 'compressImageIfNeeded must never encode to image/webp')

    // 2. Clean static SVG with rasterizeSvg: true -> converted to image/png
    const cleanSvg = new File([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40"/></svg>')], 'chart.svg', { type: 'image/svg+xml' })
    const outSvg = await att.compressImageIfNeeded(cleanSvg, { rasterizeSvg: true })
    assert.equal(outSvg.mediaType, 'image/png')
    assert.equal(outSvg.name, 'chart.png')

    // 3. When browser cannot decode: valid HEIC passes through truthfully (for DeviceNode transcoding), while corrupt WebP fails fast!
    bitmapShouldFail = true
    const heicFile = new File([HEIC_HEADER], 'IMG_1234.HEIC', { type: '' })
    const outHeic = await att.compressImageIfNeeded(heicFile)
    assert.equal(outHeic.mediaType, 'image/heic')

    const corruptWebp = new File([Buffer.from('not-a-valid-webp-at-all')], 'broken.webp', { type: 'image/webp' })
    await assert.rejects(
      att.compressImageIfNeeded(corruptWebp),
      (e: any) => e?.code === 'E_UNSUPPORTED_MEDIA' && e?.details?.reason === 'corrupt_image' && e?.details?.fileName === 'broken.webp',
    )
  } finally {
    ;(globalThis as any).document = origDoc
    ;(globalThis as any).createImageBitmap = origCreateBitmap
    ;(globalThis as any).Image = origImage
    ;(URL as any).createObjectURL = origCreateUrl
    ;(URL as any).revokeObjectURL = origRevokeUrl
  }
})

test('Web error UI: errText and formatFriendlyNotice produce clear EN/ZH messages and never leak raw INVALID_ARGUMENT (code 400)', async () => {
  const { errText } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const { formatFriendlyNotice } = await loadTs<typeof import('../src/features/chat/wikilinks.ts')>('../src/features/chat/wikilinks.ts')
  const tEn = makeT({ ...enLive, ...enChat })
  const tZh = makeT({ ...zhLive, ...zhChat })

  // Upload errors via errText
  const misEn = errText(tEn, 'E_UNSUPPORTED_MEDIA', { reason: 'mime_mismatch', fileName: 'image.webp', mime: 'image/webp', detectedMediaType: 'text/html' })
  const misZh = errText(tZh, 'E_UNSUPPORTED_MEDIA', { reason: 'mime_mismatch', fileName: 'image.webp', mime: 'image/webp', detectedMediaType: 'text/html' })
  assert.match(misEn, /image\.webp/)
  assert.match(misEn, /text\/html/)
  assert.match(misZh, /image\.webp/)
  assert.match(misZh, /text\/html/)

  const corruptZh = errText(tZh, 'E_UNSUPPORTED_MEDIA', { reason: 'corrupt_image', fileName: 'shot.webp', mime: 'image/webp' })
  assert.match(corruptZh, /shot\.webp/)
  assert.match(corruptZh, /PNG/)

  const svgEn = errText(tEn, 'E_VALIDATION', { reason: 'svg_unsafe', fileName: 'icon.svg', mime: 'image/svg+xml' })
  assert.match(svgEn, /icon\.svg/)
  assert.match(svgEn, /PNG or JPEG/i)

  // Transcript notices: structured media errors & raw upstream 400 never show raw INVALID_ARGUMENT
  const raw400Zh = formatFriendlyNotice(tZh, undefined, 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.')
  const raw400En = formatFriendlyNotice(tEn, undefined, 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.')
  assert.ok(raw400Zh && !raw400Zh.text.includes('INVALID_ARGUMENT (code 400)'))
  assert.ok(raw400En && !raw400En.text.includes('INVALID_ARGUMENT (code 400)'))
  assert.match(raw400Zh.text, /PNG|JPEG/)
  assert.match(raw400En.text, /PNG|JPEG/)

  const formattedMsg = 'Image "image.webp" (image/webp) was rejected by Antigravity. Supported input formats: PNG, JPEG, WebP, GIF, AVIF, HEIC/HEIF, BMP, TIFF, SVG (try resending as a standard PNG, JPEG image under 10 MB).'
  const noticeZh = formatFriendlyNotice(tZh, 'E_UNSUPPORTED_MEDIA', formattedMsg)
  const noticeEn = formatFriendlyNotice(tEn, 'E_UNSUPPORTED_MEDIA', formattedMsg)
  assert.ok(noticeZh && noticeZh.text.includes('image.webp') && noticeZh.text.includes('Antigravity') && noticeZh.text.includes('PNG'))
  assert.ok(noticeEn && noticeEn.text.includes('image.webp') && noticeEn.text.includes('Antigravity') && noticeEn.text.includes('PNG'))

  // P1-6: Filename & executor with parentheses parse cleanly (never showing format "(1)")
  const parenMsg = 'Image "image (1).webp" (image/webp) was rejected by Antigravity (ACP). Supported input formats: PNG, JPEG, WebP, GIF, AVIF, HEIC/HEIF, BMP, TIFF, SVG (try resending as a standard PNG, JPEG image under 10 MB).'
  const parenZh = formatFriendlyNotice(tZh, 'E_UNSUPPORTED_MEDIA', parenMsg)
  const parenEn = formatFriendlyNotice(tEn, 'E_UNSUPPORTED_MEDIA', parenMsg)
  assert.ok(parenZh && parenZh.text.includes('image (1).webp') && parenZh.text.includes('image/webp') && parenZh.text.includes('Antigravity (ACP)'))
  assert.ok(parenEn && parenEn.text.includes('image (1).webp') && parenEn.text.includes('image/webp') && parenEn.text.includes('Antigravity (ACP)'))

  // P1-6: Non-media 400 (prompt is too long) must NOT be rewritten into an image format error
  const promptTooLong = formatFriendlyNotice(tZh, undefined, 'INVALID_ARGUMENT (code 400): prompt is too long: 210000 tokens > 200000 maximum')
  assert.equal(promptTooLong, undefined)
})

test('Web P1-1 & P1-2: blocks 100000x100000 PNG / 65535x65535 GIF bombs pre-decode and blocks SVG XXE / 520KiB trailing XSS / CSS @import', async () => {
  const att = await loadTs<typeof import('../src/lib/api/attachments.ts')>('../src/lib/api/attachments.ts')

  const origDoc = (globalThis as any).document
  const origCreateBitmap = (globalThis as any).createImageBitmap
  let createBitmapCalled = 0
  ;(globalThis as any).document = { createElement: () => ({}) }
  ;(globalThis as any).createImageBitmap = async () => {
    createBitmapCalled++
    return { width: 100, height: 100, close: () => {} }
  }

  try {
    // 100000x100000 PNG bomb blocked BEFORE createImageBitmap
    const hugePng = new Uint8Array(33)
    hugePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    const pngView = new DataView(hugePng.buffer)
    pngView.setUint32(8, 13, false)
    hugePng.set([0x49, 0x48, 0x44, 0x52], 12) // IHDR
    pngView.setUint32(16, 100_000, false)
    pngView.setUint32(20, 100_000, false)
    hugePng[25] = 6
    await assert.rejects(
      att.compressImageIfNeeded(new File([hugePng], 'bomb.png', { type: 'image/png' })),
      (e: any) => e?.code === 'E_UNSUPPORTED_MEDIA' && e?.details?.reason === 'expansion_limit' && e?.details?.fileName === 'bomb.png',
    )
    assert.equal(createBitmapCalled, 0, 'PNG bomb must be rejected before createImageBitmap')

    // 65535x65535 GIF bomb blocked BEFORE passthrough/decode
    const hugeGif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x3b])
    await assert.rejects(
      att.compressImageIfNeeded(new File([hugeGif], 'bomb.gif', { type: 'image/gif' })),
      (e: any) => e?.code === 'E_UNSUPPORTED_MEDIA' && e?.details?.reason === 'expansion_limit' && e?.details?.fileName === 'bomb.gif',
    )
    assert.equal(createBitmapCalled, 0, 'GIF bomb must be rejected before createImageBitmap')

    // SVG DOCTYPE <!ENTITY> XXE
    const xxeSvg = new File(
      [Buffer.from('<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><svg><text>&xxe;</text></svg>')],
      'xxe.svg',
      { type: 'image/svg+xml' },
    )
    await assert.rejects(
      att.compressImageIfNeeded(xxeSvg, { rasterizeSvg: true }),
      (e: any) => e?.code === 'E_VALIDATION' && e?.details?.reason === 'svg_unsafe',
    )

    // 20 KiB SVG with trailing <script> past 8 KiB head (full scan up to 512 KiB catches it!)
    const tailXss20k = new File(
      [Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(18_000)}<script>alert(1)</script></svg>`)],
      'tail20k.svg',
      { type: 'image/svg+xml' },
    )
    await assert.rejects(
      att.compressImageIfNeeded(tailXss20k, { rasterizeSvg: true }),
      (e: any) => e?.code === 'E_VALIDATION' && e?.details?.reason === 'svg_unsafe',
    )

    // 520 KiB SVG (> 512 KiB) with trailing XSS rejected immediately!
    const tailXss520k = new File(
      [Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(520 * 1024)}<script>alert(1)</script></svg>`)],
      'tail520k.svg',
      { type: 'image/svg+xml' },
    )
    await assert.rejects(
      att.compressImageIfNeeded(tailXss520k, { rasterizeSvg: true }),
      (e: any) => e?.code === 'E_VALIDATION' && e?.details?.reason === 'svg_unsafe',
    )

    // CSS @import & url(https://...) exfiltration SVG rejected
    const cssImportSvg = new File(
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.test/x.css");</style></svg>')],
      'style.svg',
      { type: 'image/svg+xml' },
    )
    await assert.rejects(
      att.compressImageIfNeeded(cssImportSvg, { rasterizeSvg: true }),
      (e: any) => e?.code === 'E_VALIDATION' && e?.details?.reason === 'svg_unsafe',
    )
  } finally {
    ;(globalThis as any).document = origDoc
    ;(globalThis as any).createImageBitmap = origCreateBitmap
  }
})
