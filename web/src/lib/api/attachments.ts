/**
 * Live-mode attachment client: client-side image compression, XHR upload with real progress,
 * and authenticated blob-URL LRU cache so bearer tokens never appear in `<img src>` URLs.
 */
import { ApiError, errorFromResponse } from './client'
import { hubClient } from './index'
import { onTransportReset } from './transportReset'
import type { InputAttachment } from '../../../../packages/protocol/src/deliver.ts'
import {
  CONVERTIBLE_IMAGE_MIMES,
  IMAGE_EXT_TO_MIME_MAP,
  IMAGE_MIME_TO_EXT_MAP,
  MAX_SVG_INPUT_BYTES,
  canonicalizeImageMime,
  exceedsImagePixelLimits,
  imageMimeFromFileName,
  replaceFileExtensionForMime,
  sniffImageBytes,
  sniffNonImageSignature,
  type SniffedImageInfo,
} from '../../../../packages/protocol/src/media.ts'
import type { UserAttachment } from '../agentEvents'

const MAX_COMPRESS_BYTES = 1_048_576
const MAX_PNG_OUTPUT_BYTES = 1_572_864
const MAX_ALPHA_PNG_OUTPUT_BYTES = 3_670_016
const MAX_JPEG_TARGET_BYTES = 3_670_016
const MAX_IMAGE_DIM = 2048
const BLOB_LRU_MAX = 100
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000
const MAX_UPLOAD_TIMEOUT_MS = 600_000
const ATTACHMENT_READ_TIMEOUT_MS = 30_000

const activeAttachmentReadCtls = new Set<AbortController>()
onTransportReset(() => {
  for (const ctl of [...activeAttachmentReadCtls]) {
    try { ctl.abort() } catch { /* ignore */ }
  }
  activeAttachmentReadCtls.clear()
})

function createAttachmentFetchControl(
  timeoutMs: number,
  externalSignal?: AbortSignal,
  registerForReset = true,
): { ctl: AbortController; isTimedOut: () => boolean; cleanup: () => void } {
  const ctl = new AbortController()
  let timedOut = false
  if (registerForReset) activeAttachmentReadCtls.add(ctl)
  const onExternalAbort = () => ctl.abort()
  if (externalSignal) {
    if (externalSignal.aborted) ctl.abort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => { timedOut = true; ctl.abort() }, Math.max(1_000, timeoutMs))
  ;(timer as unknown as { unref?: () => void }).unref?.()
  return {
    ctl,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      if (registerForReset) activeAttachmentReadCtls.delete(ctl)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = IMAGE_EXT_TO_MIME_MAP
const MIME_TO_IMAGE_EXT: Readonly<Record<string, string>> = IMAGE_MIME_TO_EXT_MAP

const BROWSER_NATIVE_DECODE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
])

function extOf(name: string | undefined): string {
  if (!name) return ''
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  const base = slash >= 0 ? name.slice(slash + 1) : name
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot).toLowerCase() : ''
}

/** Resolve a file's MIME type with canonical image alias normalization and safe image extension fallback. */
export function inferAttachmentMediaType(file: { type?: string; name?: string }): string {
  const raw = canonicalizeImageMime(file.type) ?? ''
  if (raw && raw !== 'application/octet-stream') return raw
  const mapped = IMAGE_EXT_TO_MIME[extOf(file.name)]
  if (mapped) return mapped
  return raw || 'application/octet-stream'
}

/**
 * Sniff true binary image format from a Blob/File (never trusting extensions alone).
 * For SVG candidates (declared `.svg`/`image/svg+xml` or leading 8 KiB containing `<svg`, `<?xml`,
 * or `<!doctype svg`), scans full bytes up to `MAX_SVG_INPUT_BYTES` (512 KiB) and fails closed if oversized.
 */
export async function sniffBlobImageInfo(
  blob: Blob,
  opts?: { name?: string; declaredType?: string },
): Promise<{
  sniffed?: SniffedImageInfo
  nonImage?: string
}> {
  if (!blob || typeof blob.slice !== 'function' || blob.size === 0) return {}
  try {
    const headLen = Math.min(blob.size, 8192)
    const slice = blob.slice(0, headLen)
    const headBuf = typeof slice.arrayBuffer === 'function' ? new Uint8Array(await slice.arrayBuffer()) : undefined
    if (!headBuf || headBuf.length === 0) return {}

    const blobName = (blob as Blob & { name?: unknown }).name
    const fileName = opts?.name ?? (typeof blobName === 'string' ? blobName : undefined)
    const declaredMime = canonicalizeImageMime(opts?.declaredType ?? blob.type)
    const isDeclaredSvg = declaredMime === 'image/svg+xml' || imageMimeFromFileName(fileName) === 'image/svg+xml'

    let hasNul = false
    for (let i = 0; i < headBuf.length; i++) {
      if (headBuf[i] === 0x00) { hasNul = true; break }
    }
    let headText = ''
    if (!hasNul) {
      for (let i = 0; i < headBuf.length; i++) headText += String.fromCharCode(headBuf[i]!)
    }
    const hasExplicitSvgHead = !hasNul && /(?:<\s*svg\b|<!doctype\s+svg\b)/i.test(headText)
    const hasSvgOrXmlHead = hasExplicitSvgHead || (!hasNul && /<\?xml\b/i.test(headText))

    if (isDeclaredSvg || hasSvgOrXmlHead) {
      if (blob.size > MAX_SVG_INPUT_BYTES) {
        if (isDeclaredSvg || hasExplicitSvgHead) {
          return { sniffed: { mime: 'image/svg+xml', hasAlpha: true, svgUnsafe: true } }
        }
      } else if (blob.size > headLen) {
        const fullSlice = blob.slice(0, blob.size)
        const fullBuf = typeof fullSlice.arrayBuffer === 'function' ? new Uint8Array(await fullSlice.arrayBuffer()) : undefined
        if (fullBuf && fullBuf.length > 0) {
          const fullSniffed = sniffImageBytes(fullBuf)
          if (fullSniffed) return { sniffed: fullSniffed }
          const fullNonImg = sniffNonImageSignature(fullBuf)
          return fullNonImg ? { nonImage: fullNonImg } : {}
        }
      }
    }

    const sniffed = sniffImageBytes(headBuf)
    if (sniffed) return { sniffed }
    const nonImage = sniffNonImageSignature(headBuf)
    return nonImage ? { nonImage } : {}
  } catch {
    return {}
  }
}

/** True when a picked/dropped/pasted File represents an image (by MIME or safe image extension). */
export function isImageFile(file: { type?: string; name?: string }): boolean {
  return inferAttachmentMediaType(file).startsWith('image/')
}

/** True when a transcript/draft attachment should render as an inline image (never SVG). */
export function isImageAttachment(att: { kind?: string; mediaType?: string; name?: string }): boolean {
  const mt = inferAttachmentMediaType({ type: att.mediaType, name: att.name })
  if (mt === 'image/svg+xml') return false
  if (att.kind === 'image') return true
  return mt.startsWith('image/')
}

/** Ensure nameless clipboard/mobile images receive a filename with extension so downstream adapters & downloads work. */
export function normalizeAttachmentName(rawName: string | undefined, mediaType: string, kind: 'image' | 'file' | 'paste'): string {
  const trimmed = (rawName ?? '').trim()
  if (trimmed) return trimmed
  if (kind === 'image') {
    const ext = MIME_TO_IMAGE_EXT[mediaType.toLowerCase()]
    return ext ? `image.${ext}` : 'image.png'
  }
  return kind === 'paste' ? 'paste.txt' : 'file'
}

/** Extract files from ClipboardEvent / DragEvent DataTransfer, falling back to `items` when `files` is empty (common for pasted images). */
export function extractFilesFromDataTransfer(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return []
  if (dt.files && dt.files.length > 0) return Array.from(dt.files)
  const out: File[] = []
  const items = dt.items
  if (!items || items.length === 0) return out
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (!it || it.kind !== 'file') continue
    const f = it.getAsFile()
    if (f) out.push(f)
  }
  return out
}

const blobUrlCache = new Map<string, string>()
const blobInflight = new Map<string, Promise<string>>()

function blobCacheKeyOf(
  id: string,
  client: { connection(): { url: string; token: string } } = hubClient,
): string | null {
  if (!id) return null
  try {
    const url = client.connection().url
    return url ? `${url}\u0000${id}` : null
  } catch {
    return null
  }
}

/** Synchronously look up an already-cached attachment object URL (refreshes LRU recency on hit). */
export function peekAttachmentBlobUrl(
  id: string,
  client: { connection(): { url: string; token: string } } = hubClient,
): string | null {
  const cacheKey = blobCacheKeyOf(id, client)
  if (!cacheKey) return null
  const hit = blobUrlCache.get(cacheKey)
  if (!hit) return null
  blobUrlCache.delete(cacheKey)
  blobUrlCache.set(cacheKey, hit)
  return hit
}

/** Adopt a local `blob:` preview URL into the LRU cache under the uploaded attachment id so echo renders with 0-frame flash. */
export function seedAttachmentBlobUrl(
  id: string,
  url: string,
  client: { connection(): { url: string; token: string } } = hubClient,
): boolean {
  if (!url || !url.startsWith('blob:')) return false
  const cacheKey = blobCacheKeyOf(id, client)
  if (!cacheKey) return false
  setBlobLru(cacheKey, url)
  return true
}

/** True when `url` is currently owned by the attachment blob LRU cache (callers must not eagerly revoke it). */
export function isAttachmentBlobUrlCached(url: string | undefined): boolean {
  if (!url || !url.startsWith('blob:')) return false
  for (const v of blobUrlCache.values()) {
    if (v === url) return true
  }
  return false
}

export function invalidateAttachmentBlobUrl(
  id: string,
  client: { connection(): { url: string; token: string } } = hubClient,
): void {
  const cacheKey = blobCacheKeyOf(id, client)
  if (!cacheKey) return
  const existing = blobUrlCache.get(cacheKey)
  if (existing) {
    blobUrlCache.delete(cacheKey)
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(existing)
  }
}

function setBlobLru(key: string, url: string): void {
  if (blobUrlCache.has(key)) {
    const old = blobUrlCache.get(key)
    blobUrlCache.delete(key)
    if (old && old !== url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(old)
  }
  blobUrlCache.set(key, url)
  while (blobUrlCache.size > BLOB_LRU_MAX) {
    const oldest = blobUrlCache.keys().next().value
    if (oldest === undefined) break
    const oldUrl = blobUrlCache.get(oldest)
    blobUrlCache.delete(oldest)
    if (oldUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(oldUrl)
  }
}

export function clearAttachmentBlobCache(): void {
  for (const u of blobUrlCache.values()) {
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(u)
  }
  blobUrlCache.clear()
}

function replaceExt(name: string, nextExt: string): string {
  const base = name.replace(/\.[^.\/\\]+$/, '')
  return `${base || 'image'}.${nextExt}`
}

async function loadImageDimensions(
  source: Blob,
  opts?: { isSvg?: boolean },
): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; close?: () => void } | null> {
  if (!opts?.isSvg && typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(source)
      return {
        width: bmp.width,
        height: bmp.height,
        draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h),
        close: () => bmp.close?.(),
      }
    } catch {
      // fall through to <img>
    }
  }
  if (typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') return null
  const objUrl = URL.createObjectURL(source)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('image decode failed'))
      el.src = objUrl
    })
    const w = img.naturalWidth || img.width || (opts?.isSvg ? 1024 : 0)
    const h = img.naturalHeight || img.height || (opts?.isSvg ? 1024 : 0)
    return {
      width: w,
      height: h,
      draw: (ctx, dw, dh) => ctx.drawImage(img, 0, 0, dw, dh),
    }
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(objUrl)
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), type, quality)
    } catch {
      resolve(null)
    }
  })
}

export interface CompressImageOptions {
  /** When true (chat attachments), rasterize clean static SVG files to safe PNG in the browser. */
  rasterizeSvg?: boolean
}

/**
 * Sniff true binary image format, normalize wide/non-universal formats (WebP, AVIF, HEIC/HEIF, BMP, TIFF,
 * ICO, and safe SVG when `rasterizeSvg` is set) plus oversized PNG/JPEG (> 1 MiB or > 2048px) into
 * universally supported `image/png` or `image/jpeg` so every multimodal executor (Antigravity/ACP, Claude,
 * Codex, DSH) receives truthful, high-compatibility bytes.
 * Rejects non-image payloads masquerading as images and corrupted browser-native images with structured errors.
 */
export async function compressImageIfNeeded(
  file: File,
  opts?: CompressImageOptions,
): Promise<{ blob: Blob; mediaType: string; name: string }> {
  const declaredType = inferAttachmentMediaType(file)
  const declaredName = normalizeAttachmentName(file.name, declaredType, declaredType.startsWith('image/') ? 'image' : 'file')
  const { sniffed, nonImage } = await sniffBlobImageInfo(file, { name: file.name, declaredType })

  // Detect non-image payloads masquerading as images (e.g. HTML error page saved as image.webp / .png)
  if (!sniffed && nonImage && declaredType.startsWith('image/')) {
    throw new ApiError(
      'E_UNSUPPORTED_MEDIA',
      `File "${declaredName}" does not contain valid image data (detected ${nonImage})`,
      422,
      {
        reason: 'mime_mismatch',
        fileName: declaredName,
        mime: declaredType,
        declaredMediaType: declaredType,
        detectedMediaType: nonImage,
      },
    )
  }

  const effectiveType = sniffed?.mime ?? declaredType
  const name = sniffed?.mime && sniffed.mime !== declaredType && effectiveType !== 'image/svg+xml'
    ? replaceFileExtensionForMime(declaredName, effectiveType)
    : declaredName

  if (!effectiveType.startsWith('image/')) {
    return { blob: file, mediaType: effectiveType, name }
  }

  // Pre-decode pixel dimension & area hard cap (blocks memory DoS / decompression bombs before createImageBitmap or upload)
  if (sniffed && exceedsImagePixelLimits(sniffed.width, sniffed.height)) {
    throw new ApiError(
      'E_UNSUPPORTED_MEDIA',
      `Image "${declaredName}" exceeds maximum safe pixel dimensions (${sniffed.width}x${sniffed.height})`,
      422,
      {
        reason: 'expansion_limit',
        fileName: declaredName,
        mime: effectiveType,
        declaredMediaType: declaredType,
        detectedMediaType: sniffed.mime,
      },
    )
  }

  const canBrowserDecode = typeof document !== 'undefined' && (
    typeof createImageBitmap === 'function' ||
    (typeof Image === 'function' && typeof URL.createObjectURL === 'function')
  )

  // SVG handling: fail closed on active XSS/XXE/external-ref/oversized/unverified SVGs; optionally rasterize clean static SVG -> PNG
  if (effectiveType === 'image/svg+xml') {
    if (!sniffed || sniffed.svgUnsafe) {
      throw new ApiError(
        'E_VALIDATION',
        `SVG "${declaredName}" contains blocked active scripts or external references`,
        400,
        { reason: 'svg_unsafe', mime: 'image/svg+xml', fileName: declaredName },
      )
    }
    if (!opts?.rasterizeSvg || !canBrowserDecode) {
      return { blob: file, mediaType: effectiveType, name: declaredName }
    }
    const svgBlob = file.type === 'image/svg+xml' ? file : new Blob([file], { type: 'image/svg+xml' })
    const decoded = await loadImageDimensions(svgBlob, { isSvg: true })
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      throw new ApiError(
        'E_UNSUPPORTED_MEDIA',
        `SVG "${declaredName}" could not be rendered as an image`,
        422,
        { reason: 'corrupt_image', fileName: declaredName, mime: 'image/svg+xml' },
      )
    }
    try {
      const maxSide = Math.max(decoded.width, decoded.height)
      const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : (maxSide < 512 ? Math.min(2, 512 / maxSide) : 1)
      const targetW = Math.max(1, Math.round(decoded.width * scale))
      const targetH = Math.max(1, Math.round(decoded.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = targetW
      canvas.height = targetH
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        throw new ApiError('E_UNSUPPORTED_MEDIA', 'canvas unavailable', 422, { reason: 'transcode_unavailable', fileName: declaredName, mime: 'image/svg+xml' })
      }
      decoded.draw(ctx, targetW, targetH)
      const out = await canvasToBlob(canvas, 'image/png', 1)
      if (!out) {
        throw new ApiError('E_UNSUPPORTED_MEDIA', 'SVG conversion failed', 422, { reason: 'transcode_unavailable', fileName: declaredName, mime: 'image/svg+xml' })
      }
      return { blob: out, mediaType: 'image/png', name: replaceExt(declaredName, 'png') }
    } finally {
      decoded.close?.()
    }
  }

  // Animated GIF: keep as image/gif when valid so motion is preserved
  if (effectiveType === 'image/gif') {
    if (sniffed) {
      return { blob: file, mediaType: 'image/gif', name }
    }
    if (!canBrowserDecode) {
      return { blob: file, mediaType: effectiveType, name }
    }
  }

  if (!canBrowserDecode) {
    return { blob: file, mediaType: effectiveType, name }
  }

  // Re-wrap with truthful MIME when declared MIME disagreed with sniffed bytes so browser decoder succeeds
  const decodeSource: Blob = file.type && canonicalizeImageMime(file.type) === effectiveType
    ? file
    : new Blob([file], { type: effectiveType })
  const decoded = await loadImageDimensions(decodeSource)
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
    // Browser cannot decode HEIC/HEIF/TIFF/AVIF/JP2/JXL on some platforms -> upload truthful bytes so DeviceNode transcodes them.
    if (sniffed && !BROWSER_NATIVE_DECODE_MIMES.has(sniffed.mime)) {
      return { blob: file, mediaType: effectiveType, name }
    }
    // Browser-native format (PNG/JPEG/WebP/GIF/BMP) or unknown garbage failed decode -> fail fast with clear error!
    throw new ApiError(
      'E_UNSUPPORTED_MEDIA',
      `Image "${declaredName}" appears corrupted or unreadable (${effectiveType})`,
      422,
      {
        reason: 'corrupt_image',
        fileName: declaredName,
        mime: effectiveType,
        declaredMediaType: declaredType,
        ...(sniffed?.mime ? { detectedMediaType: sniffed.mime } : {}),
      },
    )
  }

  try {
    if (exceedsImagePixelLimits(decoded.width, decoded.height)) {
      throw new ApiError(
        'E_UNSUPPORTED_MEDIA',
        `Image "${declaredName}" exceeds maximum safe pixel dimensions (${decoded.width}x${decoded.height})`,
        422,
        {
          reason: 'expansion_limit',
          fileName: declaredName,
          mime: effectiveType,
          declaredMediaType: declaredType,
          ...(sniffed?.mime ? { detectedMediaType: sniffed.mime } : {}),
        },
      )
    }
    const maxSide = Math.max(decoded.width, decoded.height)
    const needsTranscode = CONVERTIBLE_IMAGE_MIMES.has(effectiveType)
    if (!needsTranscode && file.size <= MAX_COMPRESS_BYTES && maxSide <= MAX_IMAGE_DIM) {
      return { blob: file, mediaType: effectiveType, name }
    }

    const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : 1
    const targetW = Math.max(1, Math.round(decoded.width * scale))
    const targetH = Math.max(1, Math.round(decoded.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = targetW
    canvas.height = targetH
    const ctx = canvas.getContext('2d')
    if (!ctx) return { blob: file, mediaType: effectiveType, name }
    decoded.draw(ctx, targetW, targetH)

    // Always target universally compatible PNG / JPEG (never emit WebP, which triggers upstream 400 / 1024x expansion limits).
    const preferPng = effectiveType === 'image/png'
      || effectiveType === 'image/webp'
      || effectiveType === 'image/bmp'
      || effectiveType === 'image/x-icon'
      || sniffed?.hasAlpha === true

    let pngOut: Blob | null = null
    if (preferPng) {
      pngOut = await canvasToBlob(canvas, 'image/png', 1)
      const pngCap = sniffed?.hasAlpha === true ? MAX_ALPHA_PNG_OUTPUT_BYTES : MAX_PNG_OUTPUT_BYTES
      if (pngOut && pngOut.size > 0 && pngOut.size <= pngCap) {
        if (!needsTranscode && effectiveType === 'image/png' && pngOut.size >= file.size && maxSide <= MAX_IMAGE_DIM) {
          return { blob: file, mediaType: 'image/png', name }
        }
        return { blob: pngOut, mediaType: 'image/png', name: replaceExt(name, 'png') }
      }
    }

    // Composite onto white background before JPEG encoding so transparent regions never turn black
    const jpgCanvas = document.createElement('canvas')
    jpgCanvas.width = targetW
    jpgCanvas.height = targetH
    const jpgCtx = jpgCanvas.getContext('2d')
    if (jpgCtx) {
      jpgCtx.fillStyle = '#ffffff'
      jpgCtx.fillRect(0, 0, targetW, targetH)
      jpgCtx.drawImage(canvas, 0, 0)
    }
    let jpgOut = await canvasToBlob(jpgCtx ? jpgCanvas : canvas, 'image/jpeg', 0.88)
    if (jpgOut && jpgOut.size > MAX_JPEG_TARGET_BYTES) {
      const smaller = await canvasToBlob(jpgCtx ? jpgCanvas : canvas, 'image/jpeg', 0.78)
      if (smaller && smaller.size > 0 && smaller.size < jpgOut.size) jpgOut = smaller
    }
    if (jpgOut && jpgOut.size > 0) {
      if (!needsTranscode && effectiveType === 'image/jpeg' && jpgOut.size >= file.size && maxSide <= MAX_IMAGE_DIM) {
        return { blob: file, mediaType: 'image/jpeg', name }
      }
      return { blob: jpgOut, mediaType: 'image/jpeg', name: replaceExt(name, 'jpg') }
    }
    if (pngOut && pngOut.size > 0) {
      return { blob: pngOut, mediaType: 'image/png', name: replaceExt(name, 'png') }
    }
    return { blob: file, mediaType: effectiveType, name }
  } finally {
    decoded.close?.()
  }
}

export interface UploadAttachmentOptions {
  name: string
  kind: 'image' | 'file' | 'paste'
  mediaType?: string
  sessionId?: string
  timeoutMs?: number
  onProgress?: (pct: number) => void
  signal?: AbortSignal
  client?: { connection(): { url: string; token: string }; urlOf(path: string): string }
}

/**
 * Upload raw attachment bytes to `POST /api/v1/attachments` with Bearer auth and real XHR upload progress.
 * Falls back to `fetch` in non-DOM test runtimes where `XMLHttpRequest` is absent.
 */
export async function uploadAttachment(file: File | Blob, opts: UploadAttachmentOptions): Promise<InputAttachment> {
  const client = opts.client ?? hubClient
  const { token } = client.connection()
  const uploadUrl = client.urlOf('/api/v1/attachments')
  const mediaType = (opts.mediaType || (file instanceof File ? file.type : '') || 'application/octet-stream').trim() || 'application/octet-stream'

  if (typeof XMLHttpRequest !== 'undefined') {
    return new Promise<InputAttachment>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      let settled = false
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        opts.signal?.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = () => {
        try { xhr.abort() } catch { /* ignore */ }
        done(() => reject(new ApiError('E_ABORTED', 'upload aborted')))
      }
      if (opts.signal?.aborted) {
        reject(new ApiError('E_ABORTED', 'upload aborted'))
        return
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      const computedTimeout = Math.min(
        MAX_UPLOAD_TIMEOUT_MS,
        Math.max(DEFAULT_UPLOAD_TIMEOUT_MS, Math.ceil((file.size / (1024 * 1024)) * 5_000)),
      )
      xhr.open('POST', uploadUrl, true)
      xhr.timeout = opts.timeoutMs ?? computedTimeout
      xhr.setRequestHeader('authorization', `Bearer ${token}`)
      xhr.setRequestHeader('content-type', mediaType)
      xhr.setRequestHeader('x-attachment-name', encodeURIComponent(opts.name))
      xhr.setRequestHeader('x-attachment-kind', opts.kind)
      if (opts.sessionId) xhr.setRequestHeader('x-session-id', opts.sessionId)

      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable || ev.total <= 0) return
        const pct = Math.min(99, Math.max(0, Math.round((ev.loaded / ev.total) * 100)))
        opts.onProgress?.(pct)
      }
      xhr.onload = () => {
        let json: unknown = null
        try { json = xhr.responseText ? JSON.parse(xhr.responseText) : null } catch { json = null }
        if (xhr.status >= 200 && xhr.status < 300) {
          const att = (json as { attachment?: InputAttachment } | null)?.attachment
          if (!att || typeof att.id !== 'string') {
            done(() => reject(new ApiError('E_VALIDATION', 'invalid attachment response', xhr.status)))
            return
          }
          opts.onProgress?.(100)
          done(() => resolve(att))
          return
        }
        done(() => reject(errorFromResponse(xhr.status, json)))
      }
      xhr.onerror = () => done(() => reject(new ApiError('E_NETWORK', 'upload failed')))
      xhr.ontimeout = () => done(() => reject(new ApiError('E_TIMEOUT', 'upload timed out')))
      xhr.onabort = () => done(() => reject(new ApiError('E_ABORTED', 'upload aborted')))
      xhr.send(file)
    })
  }

  opts.onProgress?.(0)
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': mediaType,
    'x-attachment-name': encodeURIComponent(opts.name),
    'x-attachment-kind': opts.kind,
  }
  if (opts.sessionId) headers['x-session-id'] = opts.sessionId
  const computedTimeout = Math.min(
    MAX_UPLOAD_TIMEOUT_MS,
    Math.max(DEFAULT_UPLOAD_TIMEOUT_MS, Math.ceil((file.size / (1024 * 1024)) * 5_000)),
  )
  const bounded = createAttachmentFetchControl(opts.timeoutMs ?? computedTimeout, opts.signal, false)
  let res: Response
  let text = ''
  try {
    res = await fetch(uploadUrl, {
      method: 'POST',
      headers,
      body: file,
      signal: bounded.ctl.signal,
    })
    text = await res.text()
  } catch (err) {
    if (opts.signal?.aborted) throw new ApiError('E_ABORTED', 'upload aborted')
    if (bounded.isTimedOut()) throw new ApiError('E_TIMEOUT', 'upload timed out')
    throw err
  } finally {
    bounded.cleanup()
  }
  let json: unknown = null
  if (text) { try { json = JSON.parse(text) } catch { json = null } }
  if (!res.ok) throw errorFromResponse(res.status, json)
  const att = (json as { attachment?: InputAttachment } | null)?.attachment
  if (!att || typeof att.id !== 'string') throw new ApiError('E_VALIDATION', 'invalid attachment response', res.status)
  opts.onProgress?.(100)
  return att
}

/**
 * Fetch an attachment blob with Bearer auth and return a cached object URL (LRU max 100 entries).
 * Tokens never appear in DOM URLs (`<img src>` or `<a href>`).
 */
export async function fetchAttachmentBlobUrl(
  id: string,
  ref?: string,
  client: { connection(): { url: string; token: string }; urlOf(path: string): string } = hubClient,
): Promise<string> {
  const cacheKey = `${client.connection().url}\u0000${id}`
  const hit = blobUrlCache.get(cacheKey)
  if (hit) {
    // Refresh LRU recency
    blobUrlCache.delete(cacheKey)
    blobUrlCache.set(cacheKey, hit)
    return hit
  }
  const existing = blobInflight.get(cacheKey)
  if (existing) return existing

  const req = (async () => {
    const { token } = client.connection()
    const path = ref && ref.startsWith('/api/v1/attachments/') ? ref : `/api/v1/attachments/${encodeURIComponent(id)}`
    const bounded = createAttachmentFetchControl(ATTACHMENT_READ_TIMEOUT_MS)
    try {
      const res = await fetch(client.urlOf(path), {
        headers: { authorization: `Bearer ${token}` },
        cache: 'force-cache',
        signal: bounded.ctl.signal,
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        throw errorFromResponse(res.status, json)
      }
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      setBlobLru(cacheKey, objUrl)
      return objUrl
    } catch (err) {
      if (bounded.isTimedOut()) throw new ApiError('E_TIMEOUT', 'attachment fetch timed out', 0)
      throw err
    } finally {
      bounded.cleanup()
    }
  })().finally(() => {
    blobInflight.delete(cacheKey)
  })
  blobInflight.set(cacheKey, req)
  return req
}

/** Fetch raw attachment bytes with Bearer auth (used for sandboxed preview of Hub-hosted HTML/text/Markdown deliverables). */
export async function fetchAttachmentBytes(
  id: string,
  opts: {
    ref?: string
    signal?: AbortSignal
    maxBytes?: number
    client?: { connection(): { url: string; token: string }; urlOf(path: string): string }
  } = {},
): Promise<{ bytes: Uint8Array; mimeType: string; size: number }> {
  const client = opts.client ?? hubClient
  const { token } = client.connection()
  const path = opts.ref && opts.ref.startsWith('/api/v1/attachments/') ? opts.ref : `/api/v1/attachments/${encodeURIComponent(id)}`
  const bounded = createAttachmentFetchControl(ATTACHMENT_READ_TIMEOUT_MS, opts.signal)
  try {
    const res = await fetch(client.urlOf(path), {
      headers: { authorization: `Bearer ${token}` },
      signal: bounded.ctl.signal,
      cache: 'no-store',
    })
    if (!res.ok) {
      const json = await res.json().catch(() => null)
      throw errorFromResponse(res.status, json)
    }
    const declaredLen = Number(res.headers.get('content-length') ?? '0')
    if (opts.maxBytes && Number.isFinite(declaredLen) && declaredLen > opts.maxBytes) {
      try { void res.body?.cancel?.().catch(() => {}) } catch { /* ignore */ }
      throw new ApiError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(opts.maxBytes)} byte preview cap`, 413)
    }
    const buf = await res.arrayBuffer()
    if (opts.maxBytes && buf.byteLength > opts.maxBytes) {
      throw new ApiError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(opts.maxBytes)} byte preview cap`, 413)
    }
    const bytes = new Uint8Array(buf)
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
    return { bytes, mimeType, size: bytes.byteLength }
  } catch (err) {
    if (bounded.isTimedOut()) throw new ApiError('E_TIMEOUT', 'attachment fetch timed out', 0)
    throw err
  } finally {
    bounded.cleanup()
  }
}

/** Strip client-only UI fields (`preview`, `content`, `status`, `progress`, `error`) before sending over the wire. */
export function toWireAttachments(list: readonly UserAttachment[]): InputAttachment[] {
  const out: InputAttachment[] = []
  for (const a of list) {
    if (a.status === 'uploading' || a.status === 'error') continue
    if (!a.ref) continue
    out.push({
      id: a.id,
      name: a.name,
      kind: a.kind,
      ...(a.mediaType ? { mediaType: a.mediaType } : {}),
      ...(a.size !== undefined ? { size: a.size } : {}),
      ref: a.ref,
    })
  }
  return out
}

export interface AttachmentRetentionStats {
  count: number
  totalBytes: number
  uniqueBlobs: number
  diskBytes: number
}

export interface AttachmentRetentionSettings {
  /** Days to keep Hub attachments before automatic cleanup; `null` means keep forever. */
  retentionDays: number | null
  updatedAt: number
  defaultDays: number
  minDays: number
  maxDays: number
  stats?: AttachmentRetentionStats
}

export async function fetchAttachmentSettings(
  client: { get<T>(path: string, opts?: { signal?: AbortSignal }): Promise<T> } = hubClient,
  opts?: { signal?: AbortSignal },
): Promise<AttachmentRetentionSettings> {
  const res = await client.get<{ settings: AttachmentRetentionSettings }>('/api/v1/attachments/settings', opts)
  return res.settings
}

export async function updateAttachmentSettings(
  retentionDays: number | null,
  client: { request<T>(method: string, path: string, opts?: { body?: unknown; signal?: AbortSignal }): Promise<T> } = hubClient,
  opts?: { signal?: AbortSignal },
): Promise<{ settings: AttachmentRetentionSettings; purged: number }> {
  return client.request<{ settings: AttachmentRetentionSettings; purged: number }>(
    'PATCH',
    '/api/v1/attachments/settings',
    { body: { retentionDays }, signal: opts?.signal },
  )
}
