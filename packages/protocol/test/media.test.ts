import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ERROR_REGISTRY,
  MAX_IMAGE_INPUT_DIMENSION,
  MAX_IMAGE_INPUT_PIXELS,
  MAX_SVG_INPUT_BYTES,
  classifyFailure,
  canonicalizeImageMime,
  classifyUpstreamMediaError,
  exceedsImageExpansionGuard,
  exceedsImagePixelLimits,
  formatAttachmentMediaError,
  imageMimeFromFileName,
  isRawInvalidArgumentError,
  isUpstreamMediaRejection,
  parseNoticeMediaError,
  replaceFileExtensionForMime,
  sniffImageBytes,
  sniffNonImageSignature,
} from '../src/index.ts'

const REAL_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const REAL_1X1_WEBP_VP8L = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64')
const REAL_1X1_WEBP_VP8 = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64')
const REAL_1X1_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const REAL_1X1_BMP = Buffer.from('Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA////AA==', 'base64')

test('media: sniffImageBytes detects PNG, JPEG, WebP (VP8/VP8L/VP8X), GIF (static/animated), BMP, TIFF, AVIF, HEIC, HEIF, ICO, JP2, JXL, SVG', () => {
  const png = sniffImageBytes(REAL_1X1_PNG)
  assert.equal(png?.mime, 'image/png')
  assert.equal(png?.width, 1)
  assert.equal(png?.height, 1)
  assert.equal(png?.hasAlpha, true)

  // Minimal JPEG with SOF0 32x16
  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    0x00, 0x10, // height = 16
    0x00, 0x20, // width = 32
    0x01, 0x01, 0x11, 0x00,
  ])
  const jpgInfo = sniffImageBytes(jpeg)
  assert.equal(jpgInfo?.mime, 'image/jpeg')
  assert.equal(jpgInfo?.width, 32)
  assert.equal(jpgInfo?.height, 16)

  const vp8l = sniffImageBytes(REAL_1X1_WEBP_VP8L)
  assert.equal(vp8l?.mime, 'image/webp')
  assert.equal(vp8l?.subformat, 'VP8L')
  assert.equal(vp8l?.width, 1)
  assert.equal(vp8l?.height, 1)

  const vp8 = sniffImageBytes(REAL_1X1_WEBP_VP8)
  assert.equal(vp8?.mime, 'image/webp')
  assert.equal(vp8?.subformat, 'VP8')
  assert.equal(vp8?.width, 1)
  assert.equal(vp8?.height, 1)

  // VP8X animated + alpha 640x480
  const vp8x = Buffer.alloc(30)
  vp8x.write('RIFF', 0, 'ascii')
  vp8x.writeUInt32LE(22, 4)
  vp8x.write('WEBPVP8X', 8, 'ascii')
  vp8x.writeUInt32LE(10, 16)
  vp8x[20] = 0x12 // alpha + animation
  vp8x[24] = 639 & 0xff; vp8x[25] = (639 >> 8) & 0xff; vp8x[26] = 0
  vp8x[27] = 479 & 0xff; vp8x[28] = (479 >> 8) & 0xff; vp8x[29] = 0
  const vp8xInfo = sniffImageBytes(vp8x)
  assert.equal(vp8xInfo?.mime, 'image/webp')
  assert.equal(vp8xInfo?.subformat, 'VP8X')
  assert.equal(vp8xInfo?.animated, true)
  assert.equal(vp8xInfo?.hasAlpha, true)
  assert.equal(vp8xInfo?.width, 640)
  assert.equal(vp8xInfo?.height, 480)

  const gif = sniffImageBytes(REAL_1X1_GIF)
  assert.equal(gif?.mime, 'image/gif')
  assert.equal(gif?.width, 1)
  assert.equal(gif?.height, 1)
  assert.equal(gif?.animated, undefined)

  const bmp = sniffImageBytes(REAL_1X1_BMP)
  assert.equal(bmp?.mime, 'image/bmp')
  assert.equal(bmp?.width, 1)
  assert.equal(bmp?.height, 1)
  // Plain text starting with "BM" must NOT false-positive as BMP
  assert.equal(sniffImageBytes(Buffer.from('BM hello world this is plain text')), undefined)

  // TIFF LE, BE, BigTIFF
  assert.equal(sniffImageBytes(Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00]))?.mime, 'image/tiff')
  assert.equal(sniffImageBytes(Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x08]))?.mime, 'image/tiff')
  assert.equal(sniffImageBytes(Buffer.from([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00]))?.mime, 'image/tiff')

  // ISOBMFF: AVIF, HEIC, HEIF
  const makeFtyp = (major: string, compat: string[] = []) => {
    const size = 16 + compat.length * 4
    const b = Buffer.alloc(size)
    b.writeUInt32BE(size, 0)
    b.write('ftyp', 4, 'ascii')
    b.write(major, 8, 'ascii')
    compat.forEach((c, i) => b.write(c, 16 + i * 4, 'ascii'))
    return b
  }
  assert.equal(sniffImageBytes(makeFtyp('avif', ['mif1']))?.mime, 'image/avif')
  assert.equal(sniffImageBytes(makeFtyp('mif1', ['avif']))?.mime, 'image/avif')
  assert.equal(sniffImageBytes(makeFtyp('heic', ['mif1']))?.mime, 'image/heic')
  assert.equal(sniffImageBytes(makeFtyp('mif1', ['heic']))?.mime, 'image/heic')
  assert.equal(sniffImageBytes(makeFtyp('mif1', ['heif']))?.mime, 'image/heif')

  // ICO, JP2, JXL
  assert.equal(sniffImageBytes(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]))?.mime, 'image/x-icon')
  assert.equal(sniffImageBytes(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))?.mime, 'image/jp2')
  assert.equal(sniffImageBytes(Buffer.from([0xff, 0x0a, 0x00, 0x00]))?.mime, 'image/jxl')

  // Clean SVG vs unsafe XSS SVG
  const cleanSvg = sniffImageBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>'))
  assert.equal(cleanSvg?.mime, 'image/svg+xml')
  assert.equal(cleanSvg?.svgUnsafe, false)
  const xssSvg = sniffImageBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))
  assert.equal(xssSvg?.mime, 'image/svg+xml')
  assert.equal(xssSvg?.svgUnsafe, true)
  const handlerSvg = sniffImageBytes(Buffer.from('<svg onload="alert(1)"/>'))
  assert.equal(handlerSvg?.svgUnsafe, true)
  const externalSvg = sniffImageBytes(Buffer.from('<svg><image href="https://evil.test/x.png"/></svg>'))
  assert.equal(externalSvg?.svgUnsafe, true)
})

test('media: sniffNonImageSignature catches HTML/PDF/ZIP/JSON disguised as images and MIME aliases canonicalize cleanly', () => {
  assert.equal(sniffNonImageSignature(Buffer.from('<!DOCTYPE html><html><body>404</body></html>')), 'text/html')
  assert.equal(sniffNonImageSignature(Buffer.from('%PDF-1.7\n')), 'application/pdf')
  assert.equal(sniffNonImageSignature(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])), 'application/zip')
  assert.equal(sniffNonImageSignature(Buffer.from('{"error":"not found"}')), 'application/json')
  assert.equal(sniffNonImageSignature(REAL_1X1_PNG), undefined)

  assert.equal(canonicalizeImageMime('image/jpg'), 'image/jpeg')
  assert.equal(canonicalizeImageMime('IMAGE/X-PNG; charset=utf-8'), 'image/png')
  assert.equal(canonicalizeImageMime('image/x-ms-bmp'), 'image/bmp')
  assert.equal(canonicalizeImageMime('image/tif'), 'image/tiff')
  assert.equal(canonicalizeImageMime('image/vnd.microsoft.icon'), 'image/x-icon')
  assert.equal(canonicalizeImageMime('image/heic-sequence'), 'image/heic')
  assert.equal(imageMimeFromFileName('photo.HEIC'), 'image/heic')
  assert.equal(imageMimeFromFileName('icon.ico'), 'image/x-icon')
  assert.equal(replaceFileExtensionForMime('image.webp', 'image/png'), 'image.png')
  assert.equal(replaceFileExtensionForMime('photo.heic', 'image/jpeg'), 'photo.jpg')

  // Expansion guard detects sparse high-resolution screenshots
  assert.equal(exceedsImageExpansionGuard(1200, 4800, 13_358), true)
  assert.equal(exceedsImageExpansionGuard(2048, 1152, 8_012), true)
  assert.equal(exceedsImageExpansionGuard(100, 100, 2_000), false)
})

test('media: classifyFailure, E_UNSUPPORTED_MEDIA, and upstream media error round-tripping never leak raw 400 INVALID_ARGUMENT', () => {
  assert.equal(ERROR_REGISTRY.E_UNSUPPORTED_MEDIA.http, 422)
  assert.equal(ERROR_REGISTRY.E_UNSUPPORTED_MEDIA.retryable, false)

  // classifyFailure now classifies INVALID_ARGUMENT (code 400) & image errors as invalid_request (never 'unknown')
  assert.equal(classifyFailure('INVALID_ARGUMENT (code 400): Request contains an invalid argument.'), 'invalid_request')
  assert.equal(classifyFailure('INVALID_ARGUMENT (code 400): Unable to process input image.'), 'invalid_request')
  assert.equal(classifyFailure('Invalid prompt: prompt[1]: image: invalid image/webp payload: image header format "image/png" does not match image/webp'), 'invalid_request')
  assert.equal(classifyFailure('decoded image size 23040000 bytes exceeds 1024x expansion limit for 13358-byte input'), 'invalid_request')
  assert.equal(classifyFailure('Could not process image'), 'invalid_request')

  // Upstream media rejection classification with image attachments
  assert.equal(isUpstreamMediaRejection('INVALID_ARGUMENT (code 400): Request contains an invalid argument.', true), true)
  assert.equal(isUpstreamMediaRejection('INVALID_ARGUMENT (code 400): Request contains an invalid argument.', false), false)
  assert.equal(isRawInvalidArgumentError('INVALID_ARGUMENT (code 400): Request contains an invalid argument.'), true)

  const classified = classifyUpstreamMediaError('INVALID_ARGUMENT (code 400): Request contains an invalid argument.', {
    executor: 'Antigravity',
    attachments: [{ name: 'image.webp', kind: 'image', mediaType: 'image/png', originalMediaType: 'image/webp' }],
  })
  assert.ok(classified)
  assert.equal(classified.code, 'E_UNSUPPORTED_MEDIA')
  assert.equal(classified.fileName, 'image.webp')
  assert.equal(classified.declaredMediaType, 'image/webp')
  assert.equal(classified.executor, 'Antigravity')

  const formatted = formatAttachmentMediaError(classified)
  assert.ok(formatted.includes('image.webp'))
  assert.ok(formatted.includes('image/webp'))
  assert.ok(formatted.includes('Antigravity'))
  assert.ok(formatted.includes('PNG, JPEG'))
  assert.ok(!formatted.includes('INVALID_ARGUMENT (code 400)'))

  // Round-trip via parseNoticeMediaError for localized UI display
  const parsed = parseNoticeMediaError('E_UNSUPPORTED_MEDIA', formatted)
  assert.ok(parsed)
  assert.equal(parsed.fileName, 'image.webp')
  assert.equal(parsed.declaredMediaType, 'image/webp')
  assert.equal(parsed.executor, 'Antigravity')
  assert.equal(parsed.reason, 'upstream_rejected')

  // Header mismatch & expansion limit parse to exact specific reasons
  const mismatch = classifyUpstreamMediaError(
    'Invalid prompt: prompt[1]: image: invalid image/webp payload: image header format "image/png" does not match image/webp',
    { executor: 'Antigravity', attachments: [{ name: 'image.webp', kind: 'image', mediaType: 'image/webp' }] },
  )
  assert.equal(mismatch?.reason, 'mime_mismatch')
  assert.equal(mismatch?.detectedMediaType, 'image/png')

  const expansion = classifyUpstreamMediaError(
    'decoded image size 23040000 bytes exceeds 1024x expansion limit for 13358-byte input',
    { executor: 'Antigravity', attachments: [{ name: 'tall.webp', kind: 'image', mediaType: 'image/webp' }] },
  )
  assert.equal(expansion?.reason, 'expansion_limit')
})

test('media P1-1: 32-bit PNG/BMP dimensions (>65535) are reported truthfully and pixel bomb limits catch huge PNG/BMP/GIF', () => {
  assert.equal(MAX_IMAGE_INPUT_DIMENSION, 16_384)
  assert.equal(MAX_IMAGE_INPUT_PIXELS, 64_000_000)

  // 100000x100000 PNG IHDR header
  const hugePng = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(hugePng, 0)
  hugePng.writeUInt32BE(13, 8)
  hugePng.write('IHDR', 12, 'ascii')
  hugePng.writeUInt32BE(100_000, 16)
  hugePng.writeUInt32BE(100_000, 20)
  hugePng[25] = 6
  const pngInfo = sniffImageBytes(hugePng)
  assert.equal(pngInfo?.mime, 'image/png')
  assert.equal(pngInfo?.width, 100_000)
  assert.equal(pngInfo?.height, 100_000)
  assert.equal(exceedsImagePixelLimits(pngInfo?.width, pngInfo?.height), true)

  // 100000x100000 BMP and top-down 100000x-100000 BMP
  const makeBmp = (w: number, rawH: number) => {
    const b = Buffer.alloc(26)
    b.write('BM', 0, 'ascii')
    b.writeUInt32LE(40, 14) // BITMAPINFOHEADER
    b.writeInt32LE(w, 18)
    b.writeInt32LE(rawH, 22)
    return b
  }
  const bmpPos = sniffImageBytes(makeBmp(100_000, 100_000))
  assert.equal(bmpPos?.width, 100_000)
  assert.equal(bmpPos?.height, 100_000)
  assert.equal(exceedsImagePixelLimits(bmpPos?.width, bmpPos?.height), true)

  const bmpTopDown = sniffImageBytes(makeBmp(80_000, -70_000))
  assert.equal(bmpTopDown?.width, 80_000)
  assert.equal(bmpTopDown?.height, 70_000)
  assert.equal(exceedsImagePixelLimits(bmpTopDown?.width, bmpTopDown?.height), true)

  // INT32_MIN height (-2147483648) is safely filtered out
  const bmpMinInt = sniffImageBytes(makeBmp(100, -2147483648))
  assert.equal(bmpMinInt?.mime, 'image/bmp')
  assert.equal(bmpMinInt?.width, undefined)
  assert.equal(bmpMinInt?.height, undefined)

  // 65535x65535 GIF bomb
  const hugeGif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x3b])
  const gifInfo = sniffImageBytes(hugeGif)
  assert.equal(gifInfo?.mime, 'image/gif')
  assert.equal(gifInfo?.width, 65535)
  assert.equal(gifInfo?.height, 65535)
  assert.equal(exceedsImagePixelLimits(gifInfo?.width, gifInfo?.height), true)

  // Area cap (9000x9000 = 81M > 64M) vs valid (4096x4096 = 16.7M <= 64M)
  assert.equal(exceedsImagePixelLimits(9000, 9000), true)
  assert.equal(exceedsImagePixelLimits(16_385, 10), true)
  assert.equal(exceedsImagePixelLimits(4096, 4096), false)
  assert.equal(exceedsImagePixelLimits(undefined, undefined), false)
})

test('media P1-2: SVG sniffing catches DOCTYPE ENTITY XXE/Billion Laughs, CSS @import/url()/src external refs, and >512KiB trailing XSS', () => {
  assert.equal(MAX_SVG_INPUT_BYTES, 512 * 1024)

  // XXE / Billion Laughs with internal DOCTYPE subset containing nested '>'
  const xxeSvg = sniffImageBytes(Buffer.from(
    '<?xml version="1.0"?><!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
  ))
  assert.equal(xxeSvg?.mime, 'image/svg+xml')
  assert.equal(xxeSvg?.svgUnsafe, true)

  const billionLaughs = sniffImageBytes(Buffer.from(
    '<!DOCTYPE svg [ <!ENTITY a "lol"> <!ENTITY b "&a;&a;"> ]><svg><text>&b;</text></svg>',
  ))
  assert.equal(billionLaughs?.mime, 'image/svg+xml')
  assert.equal(billionLaughs?.svgUnsafe, true)

  // CSS @import, url(https/file/protocol-relative), unquoted href/src
  for (const payload of [
    '<svg><style>@import url("https://evil.test/x.css");</style></svg>',
    '<svg><rect style="fill: url(https://evil.test/p.png)"/></svg>',
    '<svg><rect style="fill: url(file:///etc/passwd)"/></svg>',
    '<svg><rect style="fill: url(//evil.test/p.png)"/></svg>',
    '<svg><image href=https://evil.test/x.png /></svg>',
    '<svg><image xlink:href="file:///etc/passwd"/></svg>',
    '<svg><image src="//evil.test/x.png"/></svg>',
  ]) {
    const info = sniffImageBytes(Buffer.from(payload))
    assert.equal(info?.mime, 'image/svg+xml', `expected svg for ${payload}`)
    assert.equal(info?.svgUnsafe, true, `expected svgUnsafe=true for ${payload}`)
  }

  // Standard W3C PUBLIC DOCTYPE with brackets in body text & local fragment url(#grad) stays safe
  const cleanPublicSvg = sniffImageBytes(Buffer.from(
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><text>label [1]</text></svg>',
  ))
  assert.equal(cleanPublicSvg?.mime, 'image/svg+xml')
  assert.equal(cleanPublicSvg?.svgUnsafe, false)

  // 20 KiB SVG with trailing <script> past 8 KiB head
  const midXss = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(18_000)}<script>alert(1)</script></svg>`)
  assert.equal(sniffImageBytes(midXss)?.svgUnsafe, true)

  // 520 KiB SVG (> 512 KiB) fails closed even if payload is at the very tail
  const oversizedXss = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(520 * 1024)}<script>alert(1)</script></svg>`)
  const oversizedInfo = sniffImageBytes(oversizedXss)
  assert.equal(oversizedInfo?.mime, 'image/svg+xml')
  assert.equal(oversizedInfo?.svgUnsafe, true)
})

test('media P1-6: parseNoticeMediaError handles parens in filename/executor and isUpstreamMediaRejection excludes non-media 400s', () => {
  // Filename with parentheses + executor with parentheses
  const formatted = formatAttachmentMediaError({
    code: 'E_UNSUPPORTED_MEDIA',
    reason: 'upstream_rejected',
    fileName: 'image (1).webp',
    declaredMediaType: 'image/webp',
    executor: 'Antigravity (ACP)',
  })
  const parsed = parseNoticeMediaError('E_UNSUPPORTED_MEDIA', formatted)
  assert.ok(parsed)
  assert.equal(parsed.fileName, 'image (1).webp')
  assert.equal(parsed.declaredMediaType, 'image/webp')
  assert.equal(parsed.executor, 'Antigravity (ACP)')
  assert.equal(parsed.reason, 'upstream_rejected')

  // Blocked SVG whose filename contains parens must NOT misparse "(1)" as format
  const blockedSvgMsg = formatAttachmentMediaError({
    code: 'E_UNSUPPORTED_MEDIA',
    reason: 'blocked_svg',
    fileName: 'icon (1).svg',
  })
  const parsedSvg = parseNoticeMediaError('E_UNSUPPORTED_MEDIA', blockedSvgMsg)
  assert.equal(parsedSvg?.fileName, 'icon (1).svg')
  assert.equal(parsedSvg?.declaredMediaType, undefined)
  assert.equal(parsedSvg?.reason, 'blocked_svg')

  // Clear non-media 400 errors must NOT blame attached images
  for (const nonMediaErr of [
    'INVALID_ARGUMENT (code 400): prompt is too long: 210000 tokens > 200000 maximum',
    'invalid_request_error: context_length exceeded',
    'INVALID_ARGUMENT (code 400): too many tokens in request',
    'invalid_request_error: maximum context length reached',
    'invalid_request_error: tool_use ids were found without tool_result blocks',
    'INVALID_ARGUMENT (code 400): thinking budget_tokens must be >= 1024',
    'INVALID_ARGUMENT (code 400): temperature must be between 0 and 1',
    'INVALID_ARGUMENT (code 400): max_tokens exceeds model limit',
    'INVALID_ARGUMENT (code 400): invalid model specified',
  ]) {
    assert.equal(isUpstreamMediaRejection(nonMediaErr, true), false, `must not blame image for: ${nonMediaErr}`)
    assert.equal(isRawInvalidArgumentError(nonMediaErr), false, `isRawInvalidArgumentError must skip: ${nonMediaErr}`)
    assert.equal(
      classifyUpstreamMediaError(nonMediaErr, { executor: 'Antigravity', attachments: [{ name: 'shot.png', kind: 'image', mediaType: 'image/png' }] }),
      undefined,
    )
  }

  // Explicit image errors that also mention "model" still classify as media rejections!
  assert.equal(isUpstreamMediaRejection('INVALID_ARGUMENT (code 400): Model "deepseek-v3" does not support image input', true), true)
  assert.equal(isUpstreamMediaRejection('INVALID_ARGUMENT (code 400): Unable to process input image for model gemini-2.5', true), true)
})
