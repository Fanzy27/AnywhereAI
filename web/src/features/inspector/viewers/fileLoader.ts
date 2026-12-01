/**
 * Authenticated session file loader for Orca multi-format previews (stat, raw streaming, HTTP Range reads, download).
 *
 * Bearer tokens stay strictly in `Authorization` headers and never enter DOM URLs (`blob:` URLs are managed and
 * revoked on tab close / session switch). Gracefully degrades to legacy `GET /files` on older device nodes or stubs.
 */
import { hubClient } from '../../../lib/api'
import { ApiError, isApiError } from '../../../lib/api/client'
import { baseName } from '../model'

export interface SessionFileStat {
  path: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
  size: number
  mtimeMs: number
  ctimeMs?: number
  mimeType?: string
}

/** Target for read-only file APIs: either a session (default string shorthand) or a specific paired device. */
export type FileApiTarget =
  | string
  | { kind: 'session'; sessionId: string }
  | { kind: 'device'; deviceId: string }

export function fileApiBase(target: FileApiTarget): string {
  if (typeof target === 'string') return `/api/v1/sessions/${encodeURIComponent(target)}/files`
  if (target.kind === 'device') return `/api/v1/devices/${encodeURIComponent(target.deviceId)}/files`
  return `/api/v1/sessions/${encodeURIComponent(target.sessionId)}/files`
}

/** 50 MiB whole-file preview ceiling (matches server `FILE_RAW_MAX_BYTES` and Orca's paged preview cap). */
export const MAX_PREVIEW_BINARY_BYTES = 52_428_800
/** 10 MiB text/notebook/CSV preview ceiling. */
export const MAX_PREVIEW_TEXT_BYTES = 10_485_760
/** PDFs above 2 MiB use incremental HTTP Range loading so page 1 renders immediately. */
export const PDF_RANGE_THRESHOLD_BYTES = 2 * 1024 * 1024

export async function statSessionFile(
  target: FileApiTarget,
  path: string,
  signal?: AbortSignal,
): Promise<{ supported: true; stat: SessionFileStat } | { supported: false } | { supported: true; error: string }> {
  try {
    const stat = await hubClient.get<SessionFileStat>(
      `${fileApiBase(target)}/stat`,
      { query: { path }, signal, retries: 0 },
    )
    if (!stat || typeof stat.kind !== 'string' || typeof stat.size !== 'number') {
      return { supported: false }
    }
    return { supported: true, stat }
  } catch (e) {
    if (isApiError(e)) {
      if (e.status === 404 && e.code !== 'E_NOT_FOUND' && e.code !== 'E_SESSION_NOT_FOUND') {
        return { supported: false }
      }
      if (e.code === 'E_UNSUPPORTED_METHOD' || e.status === 405 || e.status === 501) {
        return { supported: false }
      }
      return { supported: true, error: e.code }
    }
    return { supported: true, error: 'E_NETWORK' }
  }
}

function rawFileUrl(target: FileApiTarget, path: string, download = false): { url: string; token: string } {
  const { token } = hubClient.connection()
  const url = hubClient.urlOf(
    `${fileApiBase(target)}/raw`,
    { path, ...(download ? { download: '1' } : {}) },
  )
  return { url, token }
}

async function parseErrorCode(res: Response): Promise<string> {
  try {
    const data = await res.json() as { error?: { code?: string } }
    if (typeof data?.error?.code === 'string') return data.error.code
  } catch { /* ignore */ }
  return res.status === 404 ? 'E_NOT_FOUND' : res.status === 403 ? 'E_FORBIDDEN' : res.status === 413 ? 'E_PAYLOAD_TOO_LARGE' : 'E_INTERNAL'
}

/** Fetch full raw file bytes over authenticated HTTP (`/files/raw`). */
export async function fetchSessionFileBytes(
  target: FileApiTarget,
  path: string,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mimeType: string; size: number }> {
  const { url, token } = rawFileUrl(target, path, false)
  const res = await fetch(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    signal,
    cache: 'no-store',
  })
  if (!res.ok) {
    throw new ApiError(await parseErrorCode(res), `file raw fetch failed (${res.status})`, res.status)
  }
  const buf = await res.arrayBuffer()
  const bytes = new Uint8Array(buf)
  const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  return { bytes, mimeType, size: bytes.byteLength }
}

/** Fetch one inclusive byte range `[begin, endExclusive)` over authenticated HTTP `Range` (`206 Partial Content`). */
export async function fetchSessionFileRange(
  target: FileApiTarget,
  path: string,
  begin: number,
  endExclusive: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const { url, token } = rawFileUrl(target, path, false)
  const inclusiveEnd = Math.max(begin, endExclusive - 1)
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      range: `bytes=${String(begin)}-${String(inclusiveEnd)}`,
    },
    signal,
    cache: 'no-store',
  })
  if (!res.ok) {
    throw new ApiError(await parseErrorCode(res), `file range fetch failed (${res.status})`, res.status)
  }
  const buf = await res.arrayBuffer()
  return new Uint8Array(buf)
}

/** Create an authenticated object URL (`blob:...`) for binary image/audio/video previews. Caller must revoke it. */
export async function fetchSessionFileBlobUrl(
  target: FileApiTarget,
  path: string,
  fallbackMime: string,
  signal?: AbortSignal,
): Promise<{ blobUrl: string; mimeType: string; size: number }> {
  const { bytes, mimeType, size } = await fetchSessionFileBytes(target, path, signal)
  const effectiveMime = mimeType && mimeType !== 'application/octet-stream' ? mimeType : fallbackMime
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: effectiveMime })
  const blobUrl = URL.createObjectURL(blob)
  return { blobUrl, mimeType: effectiveMime, size }
}

const DEVICE_IMAGE_LRU_MAX = 64
const deviceImageCache = new Map<string, string>()
const deviceImageInflight = new Map<string, Promise<string>>()

/** Fetch a read-only device image over `/api/v1/devices/:id/files/raw` into a cached `blob:` URL (zero token in DOM). */
export async function fetchDeviceImageBlobUrl(
  deviceId: string,
  path: string,
  fallbackMime = 'image/png',
): Promise<string> {
  const { url: hubUrl } = hubClient.connection()
  const key = `${hubUrl}\u0000${deviceId}\u0000${path}`
  const hit = deviceImageCache.get(key)
  if (hit) {
    deviceImageCache.delete(key)
    deviceImageCache.set(key, hit)
    return hit
  }
  const inflight = deviceImageInflight.get(key)
  if (inflight) return inflight
  const req = fetchSessionFileBlobUrl({ kind: 'device', deviceId }, path, fallbackMime)
    .then(({ blobUrl }) => {
      deviceImageCache.set(key, blobUrl)
      while (deviceImageCache.size > DEVICE_IMAGE_LRU_MAX) {
        const oldest = deviceImageCache.keys().next().value
        if (oldest === undefined) break
        const oldUrl = deviceImageCache.get(oldest)
        deviceImageCache.delete(oldest)
        if (oldUrl && typeof URL.revokeObjectURL === 'function') {
          try { URL.revokeObjectURL(oldUrl) } catch { /* ignore */ }
        }
      }
      return blobUrl
    })
    .finally(() => {
      deviceImageInflight.delete(key)
    })
  deviceImageInflight.set(key, req)
  return req
}

/** Trigger a local browser/Electron download for a session or device file (binary or text fallback). */
export async function downloadSessionFile(
  target: FileApiTarget | undefined,
  path: string,
  fallbackText?: string,
  fallbackMime = 'application/octet-stream',
): Promise<boolean> {
  const name = baseName(path) || 'download'
  try {
    let blob: Blob
    if (target) {
      const { url, token } = rawFileUrl(target, path, true)
      const res = await fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        cache: 'no-store',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      blob = await res.blob()
    } else if (fallbackText !== undefined) {
      blob = new Blob([fallbackText], { type: fallbackMime })
    } else {
      return false
    }
    const objUrl = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = objUrl
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000)
    return true
  } catch {
    if (fallbackText !== undefined) {
      const blob = new Blob([fallbackText], { type: fallbackMime })
      const objUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objUrl
      link.download = name
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000)
      return true
    }
    return false
  }
}
