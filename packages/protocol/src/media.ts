/**
 * Isomorphic image magic-byte sniffing, MIME canonicalization, expansion-guard checks, and structured
 * media-rejection error helpers shared across Protocol, Core, DeviceNode, Agents, and Web UI. Own work.
 */

export const UNIVERSAL_MODEL_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
])

export const INLINE_COMPAT_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
])

export const ALL_IMAGE_INPUT_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'image/tiff',
  'image/x-icon',
  'image/jp2',
  'image/jxl',
  'image/svg+xml',
])

export const CONVERTIBLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'image/tiff',
  'image/x-icon',
  'image/jp2',
  'image/jxl',
  'image/svg+xml',
])

export const IMAGE_MIME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/jfif': 'image/jpeg',
  'image/x-png': 'image/png',
  'image/x-webp': 'image/webp',
  'image/x-ms-bmp': 'image/bmp',
  'image/x-bmp': 'image/bmp',
  'image/ms-bmp': 'image/bmp',
  'image/x-tiff': 'image/tiff',
  'image/tif': 'image/tiff',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/ico': 'image/x-icon',
  'image/icon': 'image/x-icon',
  'image/heic-sequence': 'image/heic',
  'image/heif-sequence': 'image/heif',
  'image/svg': 'image/svg+xml',
  'image/jpx': 'image/jp2',
  'image/jpm': 'image/jp2',
})

export const IMAGE_EXT_TO_MIME_MAP: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.bmp': 'image/bmp',
  '.dib': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.jp2': 'image/jp2',
  '.j2k': 'image/jp2',
  '.jxl': 'image/jxl',
  '.svg': 'image/svg+xml',
})

export const IMAGE_MIME_TO_EXT_MAP: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/jp2': 'jp2',
  'image/jxl': 'jxl',
  'image/svg+xml': 'svg',
})

export const SUPPORTED_IMAGE_FORMATS_TEXT = 'PNG, JPEG, WebP, GIF, AVIF, HEIC/HEIF, BMP, TIFF, SVG'
export const UNIVERSAL_IMAGE_FORMATS_TEXT = 'PNG, JPEG'

/** Hard pre-decode pixel dimension and area caps to block memory DoS / decompression bombs. */
export const MAX_IMAGE_INPUT_DIMENSION = 16_384
export const MAX_IMAGE_INPUT_PIXELS = 64_000_000
/** Maximum SVG byte length scanned & accepted (oversized SVGs fail closed as unsafe). */
export const MAX_SVG_INPUT_BYTES = 512 * 1024

/** True when declared or decoded image dimensions exceed safe pre-decode bounds. */
export function exceedsImagePixelLimits(
  width: number | undefined,
  height: number | undefined,
  maxDimension = MAX_IMAGE_INPUT_DIMENSION,
  maxPixels = MAX_IMAGE_INPUT_PIXELS,
): boolean {
  if (width !== undefined && (!Number.isFinite(width) || width <= 0 || width > maxDimension)) return true
  if (height !== undefined && (!Number.isFinite(height) || height <= 0 || height > maxDimension)) return true
  if (width !== undefined && height !== undefined && width * height > maxPixels) return true
  return false
}

export function canonicalizeImageMime(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!base) return undefined
  return IMAGE_MIME_ALIASES[base] ?? base
}

export function imageMimeFromFileName(name: string | undefined | null): string | undefined {
  if (!name) return undefined
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  const base = slash >= 0 ? name.slice(slash + 1) : name
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return IMAGE_EXT_TO_MIME_MAP[base.slice(dot).toLowerCase()]
}

export function replaceFileExtensionForMime(name: string, mimeType: string): string {
  const ext = IMAGE_MIME_TO_EXT_MAP[canonicalizeImageMime(mimeType) ?? '']
  if (!ext) return name
  const trimmed = name.trim()
  if (!trimmed) return `image.${ext}`
  const base = trimmed.replace(/\.[^./\\]+$/, '')
  return `${base || 'image'}.${ext}`
}

export interface SniffedImageInfo {
  readonly mime: string
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly animated?: boolean | undefined
  readonly hasAlpha?: boolean | undefined
  readonly subformat?: string | undefined
  readonly svgUnsafe?: boolean | undefined
}

function asciiAt(bytes: Uint8Array, start: number, len: number): string {
  if (start < 0 || start + len > bytes.length) return ''
  let s = ''
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[start + i]!)
  return s
}

function u16be(b: Uint8Array, off: number): number {
  return ((b[off]! << 8) | b[off + 1]!) >>> 0
}

function u16le(b: Uint8Array, off: number): number {
  return (b[off]! | (b[off + 1]! << 8)) >>> 0
}

function u32be(b: Uint8Array, off: number): number {
  return (((b[off]! << 24) >>> 0) + (b[off + 1]! << 16) + (b[off + 2]! << 8) + b[off + 3]!) >>> 0
}

function u32le(b: Uint8Array, off: number): number {
  return ((b[off]! + (b[off + 1]! << 8) + (b[off + 2]! << 16) + ((b[off + 3]! << 24) >>> 0))) >>> 0
}

function parsePngInfo(b: Uint8Array): SniffedImageInfo {
  let width: number | undefined
  let height: number | undefined
  let hasAlpha: boolean | undefined
  if (b.length >= 26 && asciiAt(b, 12, 4) === 'IHDR') {
    const w = u32be(b, 16)
    const h = u32be(b, 20)
    if (w > 0 && h > 0) {
      width = w
      height = h
    }
    const colorType = b[25]!
    // PNG colorType 4 (greyscale+alpha) or 6 (RGBA)
    if (colorType === 4 || colorType === 6) hasAlpha = true
  }
  // Quick scan of initial chunks for tRNS transparency chunk
  if (!hasAlpha && b.length >= 33) {
    let off = 8
    const limit = Math.min(b.length, 4096)
    let steps = 0
    while (off + 8 <= limit && steps++ < 32) {
      const len = u32be(b, off)
      const chunkType = asciiAt(b, off + 4, 4)
      if (chunkType === 'tRNS') {
        hasAlpha = true
        break
      }
      if (chunkType === 'IDAT' || chunkType === 'IEND') break
      const next = off + 12 + len
      if (next <= off || next > limit) break
      off = next
    }
  }
  return {
    mime: 'image/png',
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(hasAlpha !== undefined ? { hasAlpha } : {}),
  }
}

function parseJpegInfo(b: Uint8Array): SniffedImageInfo {
  let width: number | undefined
  let height: number | undefined
  let off = 2
  const limit = Math.min(b.length, 65536)
  let steps = 0
  while (off + 4 <= limit && steps++ < 128) {
    if (b[off] !== 0xff) {
      off++
      continue
    }
    while (off < limit && b[off] === 0xff) off++
    if (off >= limit) break
    const marker = b[off++]!
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) break
    if (off + 2 > limit) break
    const segLen = u16be(b, off)
    if (segLen < 2 || off + segLen > limit) break
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    if (isSof && segLen >= 7 && off + 7 <= limit) {
      const h = u16be(b, off + 3)
      const w = u16be(b, off + 5)
      if (w > 0 && h > 0) {
        width = w
        height = h
      }
      break
    }
    off += segLen
  }
  return {
    mime: 'image/jpeg',
    hasAlpha: false,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

function parseGifInfo(b: Uint8Array): SniffedImageInfo {
  let width: number | undefined
  let height: number | undefined
  if (b.length >= 10) {
    const w = u16le(b, 6)
    const h = u16le(b, 8)
    if (w > 0 && h > 0) {
      width = w
      height = h
    }
  }
  // Scan GIF blocks to detect multi-frame animation (>1 Image Descriptor 0x2C)
  let frames = 0
  if (b.length >= 14) {
    let off = 10
    const packed = b[off]!
    off += 3 // packed + bg + aspect
    if ((packed & 0x80) !== 0) {
      const gctSize = 3 * (1 << ((packed & 0x07) + 1))
      off += gctSize
    }
    const limit = Math.min(b.length, 512 * 1024)
    let steps = 0
    while (off < limit && frames < 2 && steps++ < 4096) {
      const intro = b[off++]!
      if (intro === 0x3b) break // Trailer
      if (intro === 0x2c) {
        frames++
        if (frames >= 2) break
        if (off + 9 > limit) break
        const lPacked = b[off + 8]!
        off += 9
        if ((lPacked & 0x80) !== 0) {
          off += 3 * (1 << ((lPacked & 0x07) + 1))
        }
        if (off >= limit) break
        off++ // LZW minimum code size
        while (off < limit) {
          const subLen = b[off++]!
          if (subLen === 0) break
          off += subLen
        }
      } else if (intro === 0x21) {
        if (off >= limit) break
        off++ // extension label
        while (off < limit) {
          const subLen = b[off++]!
          if (subLen === 0) break
          off += subLen
        }
      } else {
        break
      }
    }
  }
  return {
    mime: 'image/gif',
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(frames >= 2 ? { animated: true } : {}),
  }
}

function parseWebpInfo(b: Uint8Array): SniffedImageInfo {
  const fourcc = b.length >= 16 ? asciiAt(b, 12, 4) : undefined
  let width: number | undefined
  let height: number | undefined
  let animated: boolean | undefined
  let hasAlpha: boolean | undefined

  if (fourcc === 'VP8X' && b.length >= 30) {
    const flags = b[20]!
    animated = (flags & 0x02) !== 0
    hasAlpha = (flags & 0x10) !== 0
    width = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16))
    height = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16))
  } else if (fourcc === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
    const bits = u32le(b, 21)
    width = (bits & 0x3fff) + 1
    height = ((bits >>> 14) & 0x3fff) + 1
    hasAlpha = ((bits >>> 28) & 1) === 1
  } else if (fourcc === 'VP8 ' && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    width = u16le(b, 26) & 0x3fff
    height = u16le(b, 28) & 0x3fff
    hasAlpha = false
  }

  return {
    mime: 'image/webp',
    ...(fourcc ? { subformat: fourcc.trim() } : {}),
    ...(width && width > 0 ? { width } : {}),
    ...(height && height > 0 ? { height } : {}),
    ...(animated !== undefined ? { animated } : {}),
    ...(hasAlpha !== undefined ? { hasAlpha } : {}),
  }
}

function parseBmpInfo(b: Uint8Array): SniffedImageInfo {
  let width: number | undefined
  let height: number | undefined
  if (b.length >= 26) {
    const dibSize = u32le(b, 14)
    if (dibSize >= 40) {
      const w = (b[18]! | (b[19]! << 8) | (b[20]! << 16) | (b[21]! << 24))
      const rawH = (b[22]! | (b[23]! << 8) | (b[24]! << 16) | (b[25]! << 24))
      if (w > 0 && rawH !== 0 && rawH !== -2147483648) {
        width = w
        height = Math.abs(rawH)
      }
    } else if (dibSize === 12 && b.length >= 22) {
      const w = u16le(b, 18)
      const h = u16le(b, 20)
      if (w > 0 && h > 0) {
        width = w
        height = h
      }
    }
  }
  return {
    mime: 'image/bmp',
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

const AVIF_BRANDS = new Set(['avif', 'avis', 'avio'])
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'])
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'heif'])

function parseIsoBmffImage(b: Uint8Array): SniffedImageInfo | undefined {
  if (b.length < 12 || asciiAt(b, 4, 4) !== 'ftyp') return undefined
  const boxSize = Math.min(b.length, Math.max(12, u32be(b, 0)))
  const brands: string[] = [asciiAt(b, 8, 4)]
  for (let off = 16; off + 4 <= boxSize && brands.length < 24; off += 4) {
    brands.push(asciiAt(b, off, 4))
  }
  for (const br of brands) {
    if (AVIF_BRANDS.has(br)) return { mime: 'image/avif', ...(br === 'avis' ? { animated: true } : {}), subformat: br }
  }
  for (const br of brands) {
    if (HEIC_BRANDS.has(br)) return { mime: 'image/heic', ...(br === 'hevc' || br === 'hevx' || br === 'heis' || br === 'hevs' ? { animated: true } : {}), subformat: br }
  }
  for (const br of brands) {
    if (HEIF_BRANDS.has(br)) return { mime: 'image/heif', ...(br === 'msf1' ? { animated: true } : {}), subformat: br }
  }
  return undefined
}

function decodeBasicXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&colon;/gi, ':')
}

function decodeBytesLossy(b: Uint8Array, maxLen: number): string {
  const len = Math.min(b.length, maxLen)
  let out = ''
  let i = 0
  while (i < len) {
    const c = b[i++]!
    if (c < 0x80) {
      out += String.fromCharCode(c)
    } else if ((c & 0xe0) === 0xc0 && i < len) {
      const c2 = b[i++]!
      out += String.fromCharCode(((c & 0x1f) << 6) | (c2 & 0x3f))
    } else if ((c & 0xf0) === 0xe0 && i + 1 < len) {
      const c2 = b[i++]!
      const c3 = b[i++]!
      out += String.fromCharCode(((c & 0x0f) << 12) | ((c2 & 0x3f) << 6) | (c3 & 0x3f))
    } else if ((c & 0xf8) === 0xf0 && i + 2 < len) {
      const c2 = b[i++]!
      const c3 = b[i++]!
      const c4 = b[i++]!
      const cp = ((c & 0x07) << 18) | ((c2 & 0x3f) << 12) | ((c3 & 0x3f) << 6) | (c4 & 0x3f)
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\uFFFD'
    } else {
      out += '\uFFFD'
    }
  }
  return out
}

function sniffSvgInfo(b: Uint8Array): SniffedImageInfo | undefined {
  if (b.length < 5) return undefined
  const nulScanLen = Math.min(b.length, 8192)
  for (let i = 0; i < nulScanLen; i++) {
    if (b[i] === 0x00) return undefined
  }
  const headLen = Math.min(b.length, 16384)
  const headText = decodeBytesLossy(b, headLen)
  const stripped = headText
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trimStart()
  const afterXml = stripped.replace(/^(?:<\?xml\b[\s\S]*?\?>\s*)?/i, '')
  const startsWithDoctypeSvg = /^<!doctype\s+svg\b/i.test(afterXml)
  const startsWithSvgRoot = /^(?:<!doctype\s+svg\b(?:\s+[^>\[]*)?(?:\[[\s\S]*?\]\s*)?>\s*)?<\s*svg\b/i.test(afterXml)
  if (!startsWithSvgRoot && !startsWithDoctypeSvg) {
    return undefined
  }
  // Fail closed on oversized SVGs (> 512 KiB) so trailing XSS/XXE payloads can never evade scanning.
  if (b.length > MAX_SVG_INPUT_BYTES) {
    return {
      mime: 'image/svg+xml',
      hasAlpha: true,
      svgUnsafe: true,
    }
  }
  const fullText = b.length > headLen ? decodeBytesLossy(b, b.length) : headText
  const noComments = fullText.replace(/<!--[\s\S]*?-->/g, '')
  const decoded = decodeBasicXmlEntities(noComments)
  const svgUnsafe =
    /<!entity\b/i.test(noComments)
    || /<!doctype\b(?:[^>"'\[]|"[^"]*"|'[^']*')*\[/i.test(noComments)
    || /<!doctype\b[^>]*\bsystem\b/i.test(noComments)
    || /<\s*script\b/i.test(noComments)
    || /<[a-z][^>]*[\s/]on[a-z]+\s*=/i.test(noComments)
    || /<\s*(?:foreignObject|iframe|embed|object|applet)\b/i.test(noComments)
    || /(?:javascript|vbscript)\s*:/i.test(decoded)
    || /data\s*:\s*text\/html/i.test(decoded)
    || /<\s*(?:set|animate)\b[^>]*attributeName\s*=\s*["']?\s*(?:on[a-z]+|href|xlink:href)/i.test(noComments)
    || /@import\b/i.test(decoded)
    || /url\(\s*["']?\s*(?:https?:|file:|\/\/)/i.test(decoded)
    || /\b(?:href|xlink:href|src)\s*=\s*["']?\s*(?:https?:|file:|\/\/)/i.test(decoded)
  return {
    mime: 'image/svg+xml',
    hasAlpha: true,
    svgUnsafe,
  }
}

/** Detect true image format (and dimensions/alpha/animation when cheap) strictly from leading magic bytes. */
export function sniffImageBytes(bytes: Uint8Array | null | undefined): SniffedImageInfo | undefined {
  if (!bytes || bytes.length < 2) return undefined
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return parsePngInfo(bytes)
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return parseJpegInfo(bytes)
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return parseGifInfo(bytes)
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return parseWebpInfo(bytes)
  }
  // BMP: BM
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    // Avoid false positive on plain ASCII text starting with "BM" (e.g. "BM hello"): verify declared BMP file size or DIB header
    if (bytes.length >= 18) {
      const dib = u32le(bytes, 14)
      if (dib === 12 || dib === 40 || dib === 52 || dib === 56 || dib === 108 || dib === 124) {
        return parseBmpInfo(bytes)
      }
    }
  }
  // TIFF: II*\0 (LE), MM\0* (BE), or BigTIFF II+\0 / MM\0+
  if (
    bytes.length >= 4
    && (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && (bytes[2] === 0x2a || bytes[2] === 0x2b) && bytes[3] === 0x00)
      || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && (bytes[3] === 0x2a || bytes[3] === 0x2b))
    )
  ) {
    return { mime: 'image/tiff' }
  }
  // ISOBMFF: AVIF / HEIC / HEIF
  const iso = parseIsoBmffImage(bytes)
  if (iso) return iso
  // ICO / CUR: 00 00 01 00 / 00 00 02 00 with count >= 1
  if (
    bytes.length >= 6
    && bytes[0] === 0x00 && bytes[1] === 0x00
    && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00
    && u16le(bytes, 4) >= 1
  ) {
    return { mime: 'image/x-icon', hasAlpha: true }
  }
  // JPEG 2000: JP2 signature box or codestream
  if (
    (bytes.length >= 12
      && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x0c
      && bytes[4] === 0x6a && bytes[5] === 0x50 && bytes[6] === 0x20 && bytes[7] === 0x20
      && bytes[8] === 0x0d && bytes[9] === 0x0a && bytes[10] === 0x87 && bytes[11] === 0x0a)
    || (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0x4f && bytes[2] === 0xff && bytes[3] === 0x51)
  ) {
    return { mime: 'image/jp2' }
  }
  // JPEG XL: naked codestream FF 0A or ISOBMFF container 00 00 00 0C 4A 58 4C 20 0D 0A 87 0A
  if (
    (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0x0a)
    || (bytes.length >= 12
      && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x0c
      && bytes[4] === 0x4a && bytes[5] === 0x58 && bytes[6] === 0x4c && bytes[7] === 0x20
      && bytes[8] === 0x0d && bytes[9] === 0x0a && bytes[10] === 0x87 && bytes[11] === 0x0a)
  ) {
    return { mime: 'image/jxl' }
  }
  // SVG markup
  return sniffSvgInfo(bytes)
}

/** Detect common non-image file signatures so files mislabeled as images (e.g. HTML error page saved as .webp) fail with an exact reason. */
export function sniffNonImageSignature(bytes: Uint8Array | null | undefined): string | undefined {
  if (!bytes || bytes.length < 4) return undefined
  if (bytes.length >= 5 && asciiAt(bytes, 0, 5) === '%PDF-') return 'application/pdf'
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)) {
    return 'application/zip'
  }
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'application/gzip'
  if (bytes.length >= 12 && asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4)
    if (brand === 'isom' || brand === 'mp41' || brand === 'mp42' || brand === 'M4V ' || brand === 'qt  ') {
      return 'video/mp4'
    }
  }
  const scanLen = Math.min(bytes.length, 512)
  for (let i = 0; i < scanLen; i++) {
    if (bytes[i] === 0x00) return undefined
  }
  const head = decodeBytesLossy(bytes, scanLen)
  const trimmed = head.replace(/^\uFEFF/, '').trimStart()
  if (/^(?:<!doctype\s+html\b|<\s*html\b|<\s*head\b|<\s*body\b|<\s*script\b)/i.test(trimmed)) {
    return 'text/html'
  }
  if (/^<\?xml\b/i.test(trimmed) && !/<\s*svg\b/i.test(trimmed)) {
    return 'application/xml'
  }
  if (/^(?:\{\s*"|\[\s*[\{"\d])/.test(trimmed)) {
    return 'application/json'
  }
  return undefined
}

/**
 * True when an image's uncompressed RGBA footprint (`width * height * 4`) exceeds `maxRatio * byteLength`
 * (e.g. highly compressed uniform UI screenshots in WebP/PNG that trigger Antigravity's 1024x expansion guard).
 */
export function exceedsImageExpansionGuard(
  width: number | undefined,
  height: number | undefined,
  byteLength: number,
  maxRatio = 900,
): boolean {
  if (!width || !height || width <= 0 || height <= 0 || byteLength <= 0) return false
  return width * height * 4 > byteLength * maxRatio
}

export type AttachmentMediaErrorReason =
  | 'corrupt_image'
  | 'mime_mismatch'
  | 'transcode_unavailable'
  | 'unsupported_format'
  | 'blocked_svg'
  | 'image_too_large'
  | 'expansion_limit'
  | 'executor_no_image_support'
  | 'upstream_rejected'

export interface AttachmentMediaError {
  readonly code: 'E_UNSUPPORTED_MEDIA'
  readonly reason: AttachmentMediaErrorReason
  readonly fileName: string
  readonly declaredMediaType?: string | undefined
  readonly detectedMediaType?: string | undefined
  readonly executor?: string | undefined
  readonly sizeBytes?: number | undefined
  readonly maxBytes?: number | undefined
  readonly rawDetail?: string | undefined
}

const UPSTREAM_MEDIA_ERROR_RE = /unable to process input image|could not process image|invalid image|unsupported image|image header format .+ does not match|invalid or corrupt image|exceeds \d+x expansion limit|image_type_mismatch|unsupported_image_type|model_does_not_support_images|does not support image(?:s| input)?|image_too_large|image_dimension_too_large|image_too_many_pixels|image exceeds \d+ mb|invalid prompt:\s*prompt\[\d+\]:\s*image:|unsupported media type.*image|image.*media.?type.*not supported/i
const UPSTREAM_INVALID_ARG_RE = /invalid_argument\s*\(code\s+400\)|request contains an invalid argument|invalid_request_error|\bstatus:\s*invalid_argument\b|-32602/i
const UPSTREAM_NON_MEDIA_INVALID_ARG_RE = /prompt is too long|context[_\s-]?length|too many tokens|maximum context|\btool_use\b|\btool_result\b|\bthinking\b|\bbudget_tokens\b|\btemperature\b|\bmax_tokens\b|\bmodel\b/i

/** True when a provider/executor error string explicitly indicates an image/media rejection (or generic HTTP 400 INVALID_ARGUMENT on an image-bearing turn, excluding clear non-media errors). */
export function isUpstreamMediaRejection(text: string, hasImageAttachments = false): boolean {
  if (!text) return false
  if (UPSTREAM_MEDIA_ERROR_RE.test(text)) return true
  if (hasImageAttachments && UPSTREAM_INVALID_ARG_RE.test(text) && !UPSTREAM_NON_MEDIA_INVALID_ARG_RE.test(text)) {
    return true
  }
  return false
}

export interface MediaAttachmentSummary {
  readonly name: string
  readonly kind?: string | undefined
  readonly mediaType?: string | undefined
  readonly originalMediaType?: string | undefined
  readonly size?: number | undefined
}

export function classifyUpstreamMediaError(
  rawText: string,
  opts?: { executor?: string | undefined; attachments?: readonly MediaAttachmentSummary[] | undefined },
): AttachmentMediaError | undefined {
  const imageAtts = (opts?.attachments ?? []).filter(
    (a) => a.kind === 'image' || Boolean(a.mediaType?.toLowerCase().startsWith('image/')) || Boolean(a.originalMediaType?.toLowerCase().startsWith('image/')),
  )
  const hasImages = imageAtts.length > 0
  if (!isUpstreamMediaRejection(rawText, hasImages)) return undefined

  const primary = imageAtts[0]
  const fileName = imageAtts.length > 1
    ? imageAtts.map((a) => a.name).join(', ')
    : (primary?.name ?? 'image')
  const declaredMediaType = primary?.originalMediaType ?? primary?.mediaType
  const executor = opts?.executor

  let reason: AttachmentMediaErrorReason = 'upstream_rejected'
  let detectedMediaType: string | undefined
  const mismatchMatch = /image header format\s+"([^"]+)"\s+does not match\s+([^\s;,)]+)/i.exec(rawText)
  if (mismatchMatch) {
    reason = 'mime_mismatch'
    detectedMediaType = mismatchMatch[1]
  } else if (/exceeds\s+\d+x\s+expansion limit/i.test(rawText)) {
    reason = 'expansion_limit'
  } else if (/image_too_large|image exceeds \d+ mb|image_dimension_too_large|image_too_many_pixels/i.test(rawText)) {
    reason = 'image_too_large'
  } else if (/model_does_not_support_images|does not support image input/i.test(rawText)) {
    reason = 'executor_no_image_support'
  } else if (/invalid or corrupt image|unable to process input image|could not process image|invalid_image/i.test(rawText)) {
    reason = 'corrupt_image'
  } else if (/unsupported_image_type|unsupported image|unsupported media type/i.test(rawText)) {
    reason = 'unsupported_format'
  } else if (/image_type_mismatch/i.test(rawText)) {
    reason = 'mime_mismatch'
  }

  return {
    code: 'E_UNSUPPORTED_MEDIA',
    reason,
    fileName,
    ...(declaredMediaType ? { declaredMediaType } : {}),
    ...(detectedMediaType ? { detectedMediaType } : {}),
    ...(executor ? { executor } : {}),
    ...(primary?.size !== undefined ? { sizeBytes: primary.size } : {}),
    rawDetail: rawText.trim().slice(0, 400),
  }
}

/**
 * Format a clear, readable English fallback message for logs, API callers, and non-localized clients,
 * while embedding structured metadata cleanly so Web/Desktop/Mobile UIs localize every field accurately.
 */
export function formatAttachmentMediaError(err: AttachmentMediaError): string {
  const file = err.fileName || 'attachment'
  const fmt = err.detectedMediaType && err.declaredMediaType && err.detectedMediaType !== err.declaredMediaType
    ? `declared ${err.declaredMediaType}, actual ${err.detectedMediaType}`
    : (err.detectedMediaType || err.declaredMediaType || 'unknown format')
  const execSuffix = err.executor ? ` by ${err.executor}` : ''
  switch (err.reason) {
    case 'mime_mismatch':
      return `Unsupported image "${file}" (${fmt}): file content does not match the image format. Please send a valid ${UNIVERSAL_IMAGE_FORMATS_TEXT} image (auto-converted formats: ${SUPPORTED_IMAGE_FORMATS_TEXT}).`
    case 'corrupt_image':
      return `Could not read image "${file}" (${fmt}): the image appears corrupted, truncated, or unreadable${execSuffix}. Please re-export or re-capture as ${UNIVERSAL_IMAGE_FORMATS_TEXT} and try again.`
    case 'blocked_svg':
      return `Blocked SVG image "${file}": contains active scripts or external references that are disallowed for security. Export it as ${UNIVERSAL_IMAGE_FORMATS_TEXT} and resend.`
    case 'transcode_unavailable':
      return `Unsupported image format "${file}" (${fmt}): automatic conversion to ${UNIVERSAL_IMAGE_FORMATS_TEXT} is unavailable on this host${execSuffix}. Please convert it to ${UNIVERSAL_IMAGE_FORMATS_TEXT} and resend.`
    case 'image_too_large':
      return `Image "${file}" (${fmt}) exceeds the size or dimension limit supported${execSuffix}. Please resize or export as ${UNIVERSAL_IMAGE_FORMATS_TEXT} under 10 MB and try again.`
    case 'expansion_limit':
      return `Image "${file}" (${fmt}) was rejected${execSuffix} because its pixel dimensions are too large relative to file size. Please resize or re-save as ${UNIVERSAL_IMAGE_FORMATS_TEXT} and try again.`
    case 'executor_no_image_support':
      return `Image "${file}" (${fmt}) is not supported${execSuffix}: the active model/executor does not accept image input. Switch to a vision-capable model or describe the content in text.`
    case 'unsupported_format':
      return `Unsupported image format "${file}" (${fmt})${execSuffix}. Supported input formats: ${SUPPORTED_IMAGE_FORMATS_TEXT} (recommended: ${UNIVERSAL_IMAGE_FORMATS_TEXT}).`
    case 'upstream_rejected':
    default:
      return `Image "${file}" (${fmt}) was rejected${execSuffix}. Supported input formats: ${SUPPORTED_IMAGE_FORMATS_TEXT} (try resending as a standard ${UNIVERSAL_IMAGE_FORMATS_TEXT} image under 10 MB).`
  }
}

/** True when text is a raw upstream HTTP 400 / INVALID_ARGUMENT banner without clear non-media root cause. */
export function isRawInvalidArgumentError(text: string | undefined): boolean {
  if (!text) return false
  if (UPSTREAM_NON_MEDIA_INVALID_ARG_RE.test(text) && !UPSTREAM_MEDIA_ERROR_RE.test(text)) return false
  return UPSTREAM_INVALID_ARG_RE.test(text)
}

/**
 * Parse either a `formatAttachmentMediaError()` sentence or a raw upstream media/image error string
 * into structured fields for localized UI display (never showing raw `INVALID_ARGUMENT (code 400)`).
 */
export function parseNoticeMediaError(
  code: string | undefined,
  text: string | undefined,
): AttachmentMediaError | undefined {
  const raw = (text ?? '').trim()
  if (!raw && code !== 'E_UNSUPPORTED_MEDIA') return undefined

  // 1) Parse our own formatted messages so Web UI renders exact localized Chinese / English text
  if (code === 'E_UNSUPPORTED_MEDIA' || /^(?:Unsupported image|Could not read image|Blocked SVG image|Unsupported image format|Image ")/i.test(raw)) {
    const fileAndFmtMatch = /"([^"]{1,300})"\s*(?:\(([^()]{1,120})\))?/.exec(raw)
    const fileName = fileAndFmtMatch?.[1] ?? 'image'
    const fmt = fileAndFmtMatch?.[2]
    const afterFile = fileAndFmtMatch ? raw.slice(fileAndFmtMatch.index + fileAndFmtMatch[0].length) : raw
    const execMatch = /\bby\s+([A-Za-z0-9 ._()-]{1,80}?)(?::|\.(?:\s|$)| because| and|$)/.exec(afterFile)
    const executor = execMatch?.[1]?.trim()
    let reason: AttachmentMediaErrorReason = 'upstream_rejected'
    if (/file content does not match/i.test(raw)) reason = 'mime_mismatch'
    else if (/corrupted, truncated, or unreadable/i.test(raw)) reason = 'corrupt_image'
    else if (/Blocked SVG/i.test(raw)) reason = 'blocked_svg'
    else if (/automatic conversion .* unavailable/i.test(raw)) reason = 'transcode_unavailable'
    else if (/exceeds the size or dimension limit/i.test(raw)) reason = 'image_too_large'
    else if (/pixel dimensions are too large relative to file size/i.test(raw)) reason = 'expansion_limit'
    else if (/does not accept image input/i.test(raw)) reason = 'executor_no_image_support'
    else if (/Unsupported image format/i.test(raw)) reason = 'unsupported_format'
    return {
      code: 'E_UNSUPPORTED_MEDIA',
      reason,
      fileName,
      ...(fmt ? { declaredMediaType: fmt } : {}),
      ...(executor ? { executor } : {}),
      rawDetail: raw,
    }
  }

  // 2) Catch legacy/unformatted upstream image rejection notices (e.g. from older DeviceNodes)
  return classifyUpstreamMediaError(raw, {})
}
