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

const blobUrlCache = new Map<string, string>()
const blobInflight = new Map<string, Promise<string>>()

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
 * Compress large raster images (> 1 MiB or > 2048px) to WebP (fallback JPEG) at 0.85 quality.
 * Skips non-images and animated GIFs (`image/gif`).
 */
export async function compressImageIfNeeded(file: File): Promise<{ blob: Blob; mediaType: string; name: string }> {
  const name = file.name || 'image'
  const type = file.type || 'application/octet-stream'
  if (!type.startsWith('image/') || type === 'image/gif' || typeof document === 'undefined') {
    return { blob: file, mediaType: type, name }
  }
  const decoded = await loadImageDimensions(file)
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
    return { blob: file, mediaType: type, name }
  }
  try {
    const maxSide = Math.max(decoded.width, decoded.height)
    if (file.size <= MAX_COMPRESS_BYTES && maxSide <= MAX_IMAGE_DIM) {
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
    if (!out || (out.size >= file.size && maxSide <= MAX_IMAGE_DIM)) {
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

      xhr.open('POST', uploadUrl, true)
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
