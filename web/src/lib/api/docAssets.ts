/**
 * Vault document asset client: authenticated fetch with LRU blob/data URL caches
 * (so bearer tokens never leak into `<img src>` or sandboxed `<iframe srcDoc>`),
 * raw binary upload to `POST /api/v1/docs/assets`, and demo-mode in-memory fallback.
 */
import { ApiError, errorFromResponse } from './client'
import { getHub } from './hub'
import { hubClient } from './index'
import { compressImageIfNeeded, inferAttachmentMediaType, normalizeAttachmentName } from './attachments'
import { classifyImageSource, encodeAssetUrlPath } from '../../pages/docs/docMedia'

const BLOB_LRU_MAX = 120
const DATA_LRU_MAX = 60

export interface UploadedDocAsset {
  path: string
  mediaType: string
  size: number
  sha256: string
  url: string
  updatedAt: number
}

const blobCache = new Map<string, string>()
const blobInflight = new Map<string, Promise<string>>()
const dataUrlCache = new Map<string, string>()
const dataUrlInflight = new Map<string, Promise<string | null>>()

interface DemoAssetEntry {
  path: string
  blobUrl: string
  dataUrl: string
  mediaType: string
  size: number
}
const demoAssets = new Map<string, DemoAssetEntry>()

function setBlobLru(key: string, url: string): void {
  if (blobCache.has(key)) {
    const prev = blobCache.get(key)
    blobCache.delete(key)
    if (prev && prev !== url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev)
  }
  blobCache.set(key, url)
  while (blobCache.size > BLOB_LRU_MAX) {
    const oldest = blobCache.keys().next().value
    if (oldest === undefined) break
    const oldUrl = blobCache.get(oldest)
    blobCache.delete(oldest)
    if (oldUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(oldUrl)
  }
}

function setDataLru(key: string, url: string): void {
  if (dataUrlCache.has(key)) dataUrlCache.delete(key)
  dataUrlCache.set(key, url)
  while (dataUrlCache.size > DATA_LRU_MAX) {
    const oldest = dataUrlCache.keys().next().value
    if (oldest === undefined) break
    dataUrlCache.delete(oldest)
  }
}

export function clearDocAssetCache(): void {
  for (const url of blobCache.values()) {
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
  }
  blobCache.clear()
  dataUrlCache.clear()
}

export function invalidateDocAssetUrl(assetPath: string): void {
  const needle = `\u0000${assetPath}`
  for (const [k, url] of [...blobCache.entries()]) {
    if (k.endsWith(needle)) {
      blobCache.delete(k)
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    }
  }
  for (const k of [...dataUrlCache.keys()]) {
    if (k.endsWith(needle)) dataUrlCache.delete(k)
  }
}

function lookupDemoAsset(assetPath: string, fromDoc?: string): DemoAssetEntry | undefined {
  const exact = demoAssets.get(assetPath)
  if (exact) return exact
  if (fromDoc && fromDoc.includes('/')) {
    const rel = `${fromDoc.slice(0, fromDoc.lastIndexOf('/'))}/${assetPath}`
    const hit = demoAssets.get(rel)
    if (hit) return hit
  }
  const base = assetPath.includes('/') ? assetPath.slice(assetPath.lastIndexOf('/') + 1) : assetPath
  const lc = base.toLowerCase()
  for (const entry of demoAssets.values()) {
    const eb = entry.path.includes('/') ? entry.path.slice(entry.path.lastIndexOf('/') + 1) : entry.path
    if (eb.toLowerCase() === lc) return entry
  }
  return undefined
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('failed to read blob'))
    reader.readAsDataURL(blob)
  })
}

async function fetchDocAssetBlob(
  assetPath: string,
  fromDoc?: string,
  client: { connection(): { url: string; token: string }; urlOf(path: string, query?: Record<string, string | undefined>): string } = hubClient,
): Promise<{ blob: Blob; canonicalPath: string }> {
  const { token } = client.connection()
  const url = client.urlOf(`/api/v1/docs/assets/${encodeAssetUrlPath(assetPath)}`, fromDoc ? { from: fromDoc } : undefined)
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    cache: 'no-cache',
  })
  if (!res.ok) {
    const json = await res.json().catch(() => null)
    throw errorFromResponse(res.status, json)
  }
  const rawCanonical = res.headers.get('x-doc-asset-path')
  let canonicalPath = assetPath
  if (rawCanonical) {
    try { canonicalPath = decodeURIComponent(rawCanonical) } catch { canonicalPath = rawCanonical }
  }
  return { blob: await res.blob(), canonicalPath }
}

/**
 * Fetch a Vault document image asset with Bearer auth and return a cached `blob:` URL.
 * Works across Web, Electron Desktop, iOS, and Android without ever putting tokens in DOM URLs.
 */
export async function fetchDocAssetBlobUrl(
  assetPath: string,
  fromDoc?: string,
  client: { connection(): { url: string; token: string }; urlOf(path: string, query?: Record<string, string | undefined>): string } = hubClient,
): Promise<string> {
  if (!getHub()) {
    const demo = lookupDemoAsset(assetPath, fromDoc)
    if (demo) return demo.blobUrl
    throw new ApiError('E_NOT_FOUND', 'document asset not found', 404)
  }

  const hubUrl = client.connection().url
  const cacheKey = `${hubUrl}\u0000${fromDoc ?? ''}\u0000${assetPath}`
  const directKey = `${hubUrl}\u0000\u0000${assetPath}`
  const hit = blobCache.get(cacheKey) ?? blobCache.get(directKey)
  if (hit) {
    const k = blobCache.has(cacheKey) ? cacheKey : directKey
    blobCache.delete(k)
    blobCache.set(k, hit)
    return hit
  }

  const existing = blobInflight.get(cacheKey)
  if (existing) return existing

  const req = (async () => {
    const { blob } = await fetchDocAssetBlob(assetPath, fromDoc, client)
    const objUrl = URL.createObjectURL(blob)
    setBlobLru(cacheKey, objUrl)
    return objUrl
  })().finally(() => {
    blobInflight.delete(cacheKey)
  })
  blobInflight.set(cacheKey, req)
  return req
}

/**
 * Resolve a Vault asset or `/api/v1/attachments/<id>` reference to a `data:` URI
 * so it renders cleanly inside opaque sandboxed HTML `<iframe srcDoc>` documents.
 */
export async function fetchDocAssetDataUrl(
  rawSrc: string,
  docPath?: string,
  client: { connection(): { url: string; token: string }; urlOf(path: string, query?: Record<string, string | undefined>): string } = hubClient,
): Promise<string | null> {
  const classified = classifyImageSource(rawSrc, docPath)
  if (classified.kind === 'data') return classified.url
  if (classified.kind !== 'vault' && classified.kind !== 'attachment') return null

  if (!getHub()) {
    if (classified.kind === 'vault') return lookupDemoAsset(classified.path, docPath)?.dataUrl ?? null
    return null
  }

  const hubUrl = client.connection().url
  const cacheKey = classified.kind === 'attachment'
    ? `${hubUrl}\u0000att\u0000${classified.id}`
    : `${hubUrl}\u0000${docPath ?? ''}\u0000${classified.path}`

  const hit = dataUrlCache.get(cacheKey)
  if (hit) {
    dataUrlCache.delete(cacheKey)
    dataUrlCache.set(cacheKey, hit)
    return hit
  }

  const inflight = dataUrlInflight.get(cacheKey)
  if (inflight) return inflight

  const req = (async (): Promise<string | null> => {
    try {
      let blob: Blob
      if (classified.kind === 'attachment') {
        const { token } = client.connection()
        const path = classified.ref.startsWith('/api/v1/attachments/')
          ? classified.ref
          : `/api/v1/attachments/${encodeURIComponent(classified.id)}`
        const res = await fetch(client.urlOf(path), {
          headers: { authorization: `Bearer ${token}` },
          cache: 'force-cache',
        })
        if (!res.ok) return null
        blob = await res.blob()
      } else {
        const out = await fetchDocAssetBlob(classified.path, docPath, client)
        blob = out.blob
      }
      const dataUrl = await blobToDataUrl(blob)
      if (!dataUrl.startsWith('data:image/')) return null
      setDataLru(cacheKey, dataUrl)
      return dataUrl
    } catch {
      return null
    }
  })().finally(() => {
    dataUrlInflight.delete(cacheKey)
  })
  dataUrlInflight.set(cacheKey, req)
  return req
}

function demoSuggestedPath(fileName: string, docPath?: string): string {
  const cleanName = fileName
    .trim()
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|#^\[\]]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '') || 'image.png'
  const parent = docPath && docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/')) : ''
  const dir = parent ? `${parent}/assets` : 'assets'
  const base = `${dir}/${Date.now().toString(36)}-${cleanName}`
  return base
}

/**
 * Upload an image file to the Vault document asset library (`POST /api/v1/docs/assets`).
 * Automatically compresses oversized raster images (>1 MiB or >2048px) and transcodes HEIC/BMP/TIFF.
 */
export async function uploadDocAsset(
  file: File,
  opts: { docPath?: string; assetPath?: string; signal?: AbortSignal } = {},
): Promise<UploadedDocAsset> {
  const compressed = await compressImageIfNeeded(file)
  const mediaType = inferAttachmentMediaType({ type: compressed.mediaType, name: compressed.name })
  const safeName = normalizeAttachmentName(compressed.name, mediaType, 'image')

  if (!getHub()) {
    const path = opts.assetPath?.trim().replace(/^\/+|\/+$/g, '') || demoSuggestedPath(safeName, opts.docPath)
    const blobUrl = URL.createObjectURL(compressed.blob)
    const dataUrl = await blobToDataUrl(compressed.blob)
    demoAssets.set(path, { path, blobUrl, dataUrl, mediaType, size: compressed.blob.size })
    return {
      path,
      mediaType,
      size: compressed.blob.size,
      sha256: 'demo',
      url: `/api/v1/docs/assets/${encodeAssetUrlPath(path)}`,
      updatedAt: Date.now(),
    }
  }

  const { url: hubUrl, token } = hubClient.connection()
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': mediaType,
    'x-asset-name': encodeURIComponent(safeName),
  }
  if (opts.docPath) headers['x-doc-path'] = encodeURIComponent(opts.docPath)
  if (opts.assetPath) headers['x-asset-path'] = encodeURIComponent(opts.assetPath)

  const res = await fetch(hubClient.urlOf('/api/v1/docs/assets'), {
    method: 'POST',
    headers,
    body: compressed.blob,
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  let json: unknown = null
  const text = await res.text()
  if (text) { try { json = JSON.parse(text) } catch { json = null } }
  if (!res.ok) throw errorFromResponse(res.status, json)

  const asset = (json as { asset?: UploadedDocAsset } | null)?.asset
  if (!asset || typeof asset.path !== 'string') {
    throw new ApiError('E_VALIDATION', 'invalid document asset response', res.status)
  }

  // Pre-warm blob cache under the direct key (`fetchDocAssetBlobUrl` checks both scoped and direct keys).
  if (typeof URL.createObjectURL === 'function') {
    const warmUrl = URL.createObjectURL(compressed.blob)
    setBlobLru(`${hubUrl}\u0000\u0000${asset.path}`, warmUrl)
  }
  return asset
}
