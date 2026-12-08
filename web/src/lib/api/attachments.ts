/**
 * Live-mode attachment client: client-side image compression, XHR upload with real progress,
 * and authenticated blob-URL LRU cache so bearer tokens never appear in `<img src>` URLs.
 */
import { ApiError, errorFromResponse } from './client'
import { hubClient } from './index'
import type { InputAttachment } from '../../../../packages/protocol/src/deliver.ts'
import type { UserAttachment } from '../agentEvents'

const MAX_COMPRESS_BYTES = 1_048_576
const MAX_IMAGE_DIM = 2048
const BLOB_LRU_MAX = 100
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000
const MAX_UPLOAD_TIMEOUT_MS = 600_000

const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
}

const MIME_TO_IMAGE_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
}

const INLINE_RASTER_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

function extOf(name: string | undefined): string {
  if (!name) return ''
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  const base = slash >= 0 ? name.slice(slash + 1) : name
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot).toLowerCase() : ''
}

/** Resolve a file's MIME type with safe image extension fallback when browsers/WebViews report empty or generic MIME. */
export function inferAttachmentMediaType(file: { type?: string; name?: string }): string {
  const raw = (file.type ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (raw && raw !== 'application/octet-stream') return raw
  const mapped = IMAGE_EXT_TO_MIME[extOf(file.name)]
  if (mapped) return mapped
  return raw || 'application/octet-stream'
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

export function invalidateAttachmentBlobUrl(
  id: string,
  client: { connection(): { url: string; token: string } } = hubClient,
): void {
  let cacheKey: string
  try {
    cacheKey = `${client.connection().url}\u0000${id}`
  } catch {
    return
  }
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

async function loadImageDimensions(file: File): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; close?: () => void } | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file)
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
  const objUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('image decode failed'))
      el.src = objUrl
    })
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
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

/**
 * Compress large raster images (> 1 MiB or > 2048px) and transcode browser-decodable non-inline formats
 * (e.g. HEIC on Safari/iOS, BMP, TIFF, AVIF) to WebP (fallback JPEG) at 0.85 quality.
 * Skips non-images, animated GIFs (`image/gif`), and blocked SVGs (`image/svg+xml`).
 */
export async function compressImageIfNeeded(file: File): Promise<{ blob: Blob; mediaType: string; name: string }> {
  const type = inferAttachmentMediaType(file)
  const name = normalizeAttachmentName(file.name, type, type.startsWith('image/') ? 'image' : 'file')
  if (!type.startsWith('image/') || type === 'image/gif' || type === 'image/svg+xml' || typeof document === 'undefined') {
    return { blob: file, mediaType: type, name }
  }
  const decoded = await loadImageDimensions(file)
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
    return { blob: file, mediaType: type, name }
  }
  try {
    const maxSide = Math.max(decoded.width, decoded.height)
    const needsTranscode = !INLINE_RASTER_IMAGE_MIMES.has(type)
    if (!needsTranscode && file.size <= MAX_COMPRESS_BYTES && maxSide <= MAX_IMAGE_DIM) {
      return { blob: file, mediaType: type, name }
    }
    const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : 1
    const targetW = Math.max(1, Math.round(decoded.width * scale))
    const targetH = Math.max(1, Math.round(decoded.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = targetW
    canvas.height = targetH
    const ctx = canvas.getContext('2d')
    if (!ctx) return { blob: file, mediaType: type, name }
    decoded.draw(ctx, targetW, targetH)

    let out = await canvasToBlob(canvas, 'image/webp', 0.85)
    let outType = 'image/webp'
    let ext = 'webp'
    if (!out || out.type !== 'image/webp') {
      out = await canvasToBlob(canvas, 'image/jpeg', 0.85)
      outType = 'image/jpeg'
      ext = 'jpg'
    }
    if (!out || (!needsTranscode && out.size >= file.size && maxSide <= MAX_IMAGE_DIM)) {
      return { blob: file, mediaType: type, name }
    }
    return { blob: out, mediaType: outType, name: replaceExt(name, ext) }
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
  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers,
    body: file,
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  let json: unknown = null
  const text = await res.text()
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
    const res = await fetch(client.urlOf(path), {
      headers: { authorization: `Bearer ${token}` },
      cache: 'force-cache',
    })
    if (!res.ok) {
      const json = await res.json().catch(() => null)
      throw errorFromResponse(res.status, json)
    }
    const blob = await res.blob()
    const objUrl = URL.createObjectURL(blob)
    setBlobLru(cacheKey, objUrl)
    return objUrl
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
  const res = await fetch(client.urlOf(path), {
    headers: { authorization: `Bearer ${token}` },
    signal: opts.signal,
    cache: 'no-store',
  })
  if (!res.ok) {
    const json = await res.json().catch(() => null)
    throw errorFromResponse(res.status, json)
  }
  const declaredLen = Number(res.headers.get('content-length') ?? '0')
  if (opts.maxBytes && Number.isFinite(declaredLen) && declaredLen > opts.maxBytes) {
    throw new ApiError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(opts.maxBytes)} byte preview cap`, 413)
  }
  const buf = await res.arrayBuffer()
  if (opts.maxBytes && buf.byteLength > opts.maxBytes) {
    throw new ApiError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(opts.maxBytes)} byte preview cap`, 413)
  }
  const bytes = new Uint8Array(buf)
  const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  return { bytes, mimeType, size: bytes.byteLength }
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
