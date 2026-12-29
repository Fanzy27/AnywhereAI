/**
 * Vault document asset client: authenticated fetch with LRU blob/data URL caches
 * (so bearer tokens never leak into `<img src>` or sandboxed `<iframe srcDoc>`),
 * raw binary upload to `POST /api/v1/docs/assets`, and demo-mode in-memory fallback.
 */
import { ApiError, errorFromResponse } from './client'
import { getHub } from './hub'
import { hubClient } from './index'
import { onTransportReset } from './transportReset'
import { compressImageIfNeeded, inferAttachmentMediaType, normalizeAttachmentName } from './attachments'
import { classifyImageSource, encodeAssetUrlPath } from '../../kernel/docMedia'

const BLOB_LRU_MAX = 120
const DATA_LRU_MAX = 60
const DEMO_LRU_MAX = 120
const ALIAS_LRU_MAX = 480
const DOC_ASSET_READ_TIMEOUT_MS = 30_000
const DOC_ASSET_UPLOAD_TIMEOUT_MS = 60_000
const DOC_ASSET_DELETE_TIMEOUT_MS = 15_000

const activeDocAssetReadCtls = new Set<AbortController>()
onTransportReset(() => {
  for (const ctl of [...activeDocAssetReadCtls]) {
    try { ctl.abort() } catch { /* ignore */ }
  }
  activeDocAssetReadCtls.clear()
})

function createDocAssetFetchControl(
  timeoutMs: number,
  externalSignal?: AbortSignal,
  registerForReset = true,
): { ctl: AbortController; isTimedOut: () => boolean; cleanup: () => void } {
  const ctl = new AbortController()
  let timedOut = false
  if (registerForReset) activeDocAssetReadCtls.add(ctl)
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
      if (registerForReset) activeDocAssetReadCtls.delete(ctl)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

export interface UploadedDocAsset {
  path: string
  mediaType: string
  size: number
  sha256: string
  url: string
  updatedAt: number
}

let cacheEpoch = 0
/** Canonical cache keyed by `${hubUrl}\0${canonicalPath}` (deduped across documents referencing the same asset). */
const blobCache = new Map<string, string>()
const blobInflight = new Map<string, Promise<string>>()
const dataUrlCache = new Map<string, string>()
const dataUrlInflight = new Map<string, Promise<string | null>>()
/** Alias map: `${hubUrl}\0${fromDoc ?? ''}\0${assetPath}` -> `canonicalPath` (from `x-doc-asset-path`). */
const canonicalAliases = new Map<string, string>()

interface DemoAssetEntry {
  path: string
  blobUrl: string
  dataUrl: string
  bytes?: Uint8Array
  mediaType: string
  size: number
}
const demoAssets = new Map<string, DemoAssetEntry>()

const canonicalKey = (hubUrl: string, canonicalPath: string): string => `${hubUrl}\u0000${canonicalPath}`
const lookupKey = (hubUrl: string, fromDoc: string | undefined, assetPath: string): string =>
  `${hubUrl}\u0000${fromDoc ?? ''}\u0000${assetPath}`

function setAliasLru(key: string, canonicalPath: string): void {
  if (canonicalAliases.has(key)) canonicalAliases.delete(key)
  canonicalAliases.set(key, canonicalPath)
  while (canonicalAliases.size > ALIAS_LRU_MAX) {
    const oldest = canonicalAliases.keys().next().value
    if (oldest === undefined) break
    canonicalAliases.delete(oldest)
  }
}

function resolveCachedCanonicalPath(hubUrl: string, fromDoc: string | undefined, assetPath: string): string | undefined {
  const key = lookupKey(hubUrl, fromDoc, assetPath)
  const hit = canonicalAliases.get(key)
  if (hit !== undefined) {
    canonicalAliases.delete(key)
    canonicalAliases.set(key, hit)
    return hit
  }
  return undefined
}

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

function setDemoAssetLru(path: string, entry: DemoAssetEntry): void {
  const prev = demoAssets.get(path)
  if (prev) {
    demoAssets.delete(path)
    if (prev.blobUrl && prev.blobUrl !== entry.blobUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(prev.blobUrl)
    }
  }
  demoAssets.set(path, entry)
  while (demoAssets.size > DEMO_LRU_MAX) {
    const oldest = demoAssets.keys().next().value
    if (oldest === undefined) break
    const oldEntry = demoAssets.get(oldest)
    demoAssets.delete(oldest)
    if (oldEntry?.blobUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(oldEntry.blobUrl)
    }
  }
}

export function getDocAssetCacheStats(): {
  blobSize: number
  dataUrlSize: number
  demoSize: number
  aliasSize: number
  epoch: number
} {
  return {
    blobSize: blobCache.size,
    dataUrlSize: dataUrlCache.size,
    demoSize: demoAssets.size,
    aliasSize: canonicalAliases.size,
    epoch: cacheEpoch,
  }
}

export function clearDocAssetCache(): void {
  cacheEpoch++
  for (const url of blobCache.values()) {
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
  }
  blobCache.clear()
  blobInflight.clear()
  dataUrlCache.clear()
  dataUrlInflight.clear()
  canonicalAliases.clear()
  for (const entry of demoAssets.values()) {
    if (entry.blobUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(entry.blobUrl)
  }
  demoAssets.clear()
}

export function invalidateDocAssetUrl(assetPath: string): void {
  const needle = `\u0000${assetPath}`
  const targetPaths = new Set<string>([assetPath])
  for (const [k, canonical] of [...canonicalAliases.entries()]) {
    if (k.endsWith(needle) || canonical === assetPath) {
      targetPaths.add(canonical)
      canonicalAliases.delete(k)
    }
  }
  const needles = [...targetPaths].map((p) => `\u0000${p}`)
  for (const [k, url] of [...blobCache.entries()]) {
    if (needles.some((n) => k.endsWith(n))) {
      blobCache.delete(k)
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    }
  }
  for (const k of [...dataUrlCache.keys()]) {
    if (needles.some((n) => k.endsWith(n))) dataUrlCache.delete(k)
  }
}

function promoteDemoAsset(key: string, entry: DemoAssetEntry): DemoAssetEntry {
  demoAssets.delete(key)
  demoAssets.set(key, entry)
  return entry
}

function lookupDemoAsset(assetPath: string, fromDoc?: string): DemoAssetEntry | undefined {
  const exact = demoAssets.get(assetPath)
  if (exact) return promoteDemoAsset(assetPath, exact)
  if (fromDoc && fromDoc.includes('/')) {
    const rel = `${fromDoc.slice(0, fromDoc.lastIndexOf('/'))}/${assetPath}`
    const hit = demoAssets.get(rel)
    if (hit) return promoteDemoAsset(rel, hit)
  }
  const base = assetPath.includes('/') ? assetPath.slice(assetPath.lastIndexOf('/') + 1) : assetPath
  const lc = base.toLowerCase()
  for (const [k, entry] of demoAssets.entries()) {
    const eb = entry.path.includes('/') ? entry.path.slice(entry.path.lastIndexOf('/') + 1) : entry.path
    if (eb.toLowerCase() === lc) return promoteDemoAsset(k, entry)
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
  const bounded = createDocAssetFetchControl(DOC_ASSET_READ_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      cache: 'no-cache',
      signal: bounded.ctl.signal,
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
  } catch (err) {
    if (bounded.isTimedOut()) throw new ApiError('E_TIMEOUT', 'document asset fetch timed out', 0)
    throw err
  } finally {
    bounded.cleanup()
  }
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
  const reqKey = lookupKey(hubUrl, fromDoc, assetPath)
  const aliased = resolveCachedCanonicalPath(hubUrl, fromDoc, assetPath)
  const cKeyFromAlias = aliased !== undefined ? canonicalKey(hubUrl, aliased) : undefined
  const directKey = canonicalKey(hubUrl, assetPath)
  const hitKey = cKeyFromAlias && blobCache.has(cKeyFromAlias)
    ? cKeyFromAlias
    : blobCache.has(directKey)
      ? directKey
      : undefined
  if (hitKey) {
    const hit = blobCache.get(hitKey)!
    blobCache.delete(hitKey)
    blobCache.set(hitKey, hit)
    return hit
  }

  const inflightKey = cKeyFromAlias ?? reqKey
  const existing = blobInflight.get(inflightKey) ?? blobInflight.get(reqKey)
  if (existing) return existing

  const reqEpoch = cacheEpoch
  const req = (async () => {
    const { blob, canonicalPath } = await fetchDocAssetBlob(assetPath, fromDoc, client)
    if (reqEpoch !== cacheEpoch) {
      throw new ApiError('E_ABORTED', 'document asset cache cleared', 0)
    }
    setAliasLru(reqKey, canonicalPath)
    const cKey = canonicalKey(hubUrl, canonicalPath)
    const existingCanonical = blobCache.get(cKey)
    if (existingCanonical) {
      blobCache.delete(cKey)
      blobCache.set(cKey, existingCanonical)
      return existingCanonical
    }
    const objUrl = URL.createObjectURL(blob)
    if (reqEpoch !== cacheEpoch) {
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(objUrl)
      throw new ApiError('E_ABORTED', 'document asset cache cleared', 0)
    }
    setBlobLru(cKey, objUrl)
    return objUrl
  })().finally(() => {
    if (blobInflight.get(inflightKey) === req) blobInflight.delete(inflightKey)
    if (blobInflight.get(reqKey) === req) blobInflight.delete(reqKey)
  })
  blobInflight.set(inflightKey, req)
  if (reqKey !== inflightKey) blobInflight.set(reqKey, req)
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
  const reqKey = classified.kind === 'attachment'
    ? `${hubUrl}\u0000att\u0000${classified.id}`
    : lookupKey(hubUrl, docPath, classified.path)

  if (classified.kind === 'attachment') {
    const hit = dataUrlCache.get(reqKey)
    if (hit) {
      dataUrlCache.delete(reqKey)
      dataUrlCache.set(reqKey, hit)
      return hit
    }
  } else {
    const aliased = resolveCachedCanonicalPath(hubUrl, docPath, classified.path)
    const cKeyFromAlias = aliased !== undefined ? canonicalKey(hubUrl, aliased) : undefined
    const directKey = canonicalKey(hubUrl, classified.path)
    const hitKey = cKeyFromAlias && dataUrlCache.has(cKeyFromAlias)
      ? cKeyFromAlias
      : dataUrlCache.has(directKey)
        ? directKey
        : undefined
    if (hitKey) {
      const hit = dataUrlCache.get(hitKey)!
      dataUrlCache.delete(hitKey)
      dataUrlCache.set(hitKey, hit)
      return hit
    }
  }

  const inflight = dataUrlInflight.get(reqKey)
  if (inflight) return inflight

  const reqEpoch = cacheEpoch
  const req = (async (): Promise<string | null> => {
    try {
      let blob: Blob
      let storeKey = reqKey
      if (classified.kind === 'attachment') {
        const { token } = client.connection()
        const path = classified.ref.startsWith('/api/v1/attachments/')
          ? classified.ref
          : `/api/v1/attachments/${encodeURIComponent(classified.id)}`
        const bounded = createDocAssetFetchControl(DOC_ASSET_READ_TIMEOUT_MS)
        try {
          const res = await fetch(client.urlOf(path), {
            headers: { authorization: `Bearer ${token}` },
            cache: 'force-cache',
            signal: bounded.ctl.signal,
          })
          if (!res.ok) return null
          blob = await res.blob()
          if (reqEpoch !== cacheEpoch) return null
        } finally {
          bounded.cleanup()
        }
      } else {
        const out = await fetchDocAssetBlob(classified.path, docPath, client)
        if (reqEpoch !== cacheEpoch) return null
        setAliasLru(reqKey, out.canonicalPath)
        storeKey = canonicalKey(hubUrl, out.canonicalPath)
        const existingCanonical = dataUrlCache.get(storeKey)
        if (existingCanonical) {
          dataUrlCache.delete(storeKey)
          dataUrlCache.set(storeKey, existingCanonical)
          return existingCanonical
        }
        blob = out.blob
      }
      const dataUrl = await blobToDataUrl(blob)
      if (reqEpoch !== cacheEpoch) return null
      if (!dataUrl.startsWith('data:image/')) return null
      setDataLru(storeKey, dataUrl)
      return dataUrl
    } catch {
      return null
    }
  })().finally(() => {
    if (dataUrlInflight.get(reqKey) === req) dataUrlInflight.delete(reqKey)
  })
  dataUrlInflight.set(reqKey, req)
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
    const reqEpoch = cacheEpoch
    const path = opts.assetPath?.trim().replace(/^\/+|\/+$/g, '') || demoSuggestedPath(safeName, opts.docPath)
    const dataUrl = await blobToDataUrl(compressed.blob)
    if (reqEpoch === cacheEpoch) {
      const blobUrl = URL.createObjectURL(compressed.blob)
      setDemoAssetLru(path, { path, blobUrl, dataUrl, mediaType, size: compressed.blob.size })
    }
    return {
      path,
      mediaType,
      size: compressed.blob.size,
      sha256: 'demo',
      url: `/api/v1/docs/assets/${encodeAssetUrlPath(path)}`,
      updatedAt: Date.now(),
    }
  }

  const reqEpoch = cacheEpoch
  const { url: hubUrl, token } = hubClient.connection()
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': mediaType,
    'x-asset-name': encodeURIComponent(safeName),
  }
  if (opts.docPath) headers['x-doc-path'] = encodeURIComponent(opts.docPath)
  if (opts.assetPath) headers['x-asset-path'] = encodeURIComponent(opts.assetPath)

  const bounded = createDocAssetFetchControl(DOC_ASSET_UPLOAD_TIMEOUT_MS, opts.signal, false)
  let res: Response
  let text = ''
  try {
    res = await fetch(hubClient.urlOf('/api/v1/docs/assets'), {
      method: 'POST',
      headers,
      body: compressed.blob,
      signal: bounded.ctl.signal,
    })
    text = await res.text()
  } catch (err) {
    if (opts.signal?.aborted) throw new ApiError('E_ABORTED', 'document asset upload aborted')
    if (bounded.isTimedOut()) throw new ApiError('E_TIMEOUT', 'document asset upload timed out', 0)
    throw err
  } finally {
    bounded.cleanup()
  }
  let json: unknown = null
  if (text) { try { json = JSON.parse(text) } catch { json = null } }
  if (!res.ok) throw errorFromResponse(res.status, json)

  const asset = (json as { asset?: UploadedDocAsset } | null)?.asset
  if (!asset || typeof asset.path !== 'string') {
    throw new ApiError('E_VALIDATION', 'invalid document asset response', res.status)
  }

  // Pre-warm blob cache under the canonical `(hubUrl, asset.path)` key if the cache epoch has not been cleared.
  if (reqEpoch === cacheEpoch && typeof URL.createObjectURL === 'function') {
    const warmUrl = URL.createObjectURL(compressed.blob)
    setBlobLru(canonicalKey(hubUrl, asset.path), warmUrl)
  }
  return asset
}

/**
 * Upload a raw PDF binary to the Vault document asset library (`POST /api/v1/docs/assets`).
 * Skips raster image compression and validates `%PDF-` header locally before uploading.
 */
export async function uploadVaultPdfAsset(
  file: File | Blob,
  opts: { fileName?: string; docPath?: string; assetPath: string; signal?: AbortSignal },
): Promise<{ asset: UploadedDocAsset; bytes: Uint8Array }> {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  const isPdfHeader =
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  if (!isPdfHeader) {
    throw new ApiError('E_VALIDATION', 'File does not have a valid %PDF- signature', 400)
  }
  const safePath = opts.assetPath.trim().replace(/^\/+|\/+$/g, '')
  const rawName = (opts.fileName ?? ('name' in file && typeof file.name === 'string' ? file.name : 'paper.pdf')) || 'paper.pdf'
  const safeName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`

  if (!getHub()) {
    const reqEpoch = cacheEpoch
    if (reqEpoch === cacheEpoch) {
      const blob = new Blob([bytes], { type: 'application/pdf' })
      const blobUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : ''
      setDemoAssetLru(safePath, {
        path: safePath,
        blobUrl,
        dataUrl: '',
        bytes,
        mediaType: 'application/pdf',
        size: bytes.byteLength,
      })
    }
    return {
      asset: {
        path: safePath,
        mediaType: 'application/pdf',
        size: bytes.byteLength,
        sha256: 'demo',
        url: `/api/v1/docs/assets/${encodeAssetUrlPath(safePath)}`,
        updatedAt: Date.now(),
      },
      bytes,
    }
  }

  const { token } = hubClient.connection()
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/pdf',
    'x-asset-name': encodeURIComponent(safeName),
    'x-asset-path': encodeURIComponent(safePath),
  }
  if (opts.docPath) headers['x-doc-path'] = encodeURIComponent(opts.docPath)

  const bounded = createDocAssetFetchControl(DOC_ASSET_UPLOAD_TIMEOUT_MS, opts.signal, false)
  let res: Response
  let text = ''
  try {
    res = await fetch(hubClient.urlOf('/api/v1/docs/assets'), {
      method: 'POST',
      headers,
      body: bytes,
      signal: bounded.ctl.signal,
    })
    text = await res.text()
  } catch (err) {
    if (opts.signal?.aborted) throw new ApiError('E_ABORTED', 'PDF asset upload aborted')
    if (bounded.isTimedOut()) throw new ApiError('E_TIMEOUT', 'PDF asset upload timed out', 0)
    throw err
  } finally {
    bounded.cleanup()
  }
  let json: unknown = null
  if (text) { try { json = JSON.parse(text) } catch { json = null } }
  if (!res.ok) throw errorFromResponse(res.status, json)

  const asset = (json as { asset?: UploadedDocAsset } | null)?.asset
  if (!asset || typeof asset.path !== 'string') {
    throw new ApiError('E_VALIDATION', 'invalid document asset response', res.status)
  }
  return { asset, bytes }
}

/**
 * Fetch raw binary bytes of a Vault document asset (e.g. a stored PDF at `literature/_assets/<id>.pdf`).
 * Works seamlessly in both Live Hub mode (Bearer auth) and Demo mode (in-memory store).
 */
export async function fetchVaultAssetBytes(
  assetPath: string,
  fromDoc?: string,
  client: { connection(): { url: string; token: string }; urlOf(path: string, query?: Record<string, string | undefined>): string } = hubClient,
): Promise<Uint8Array> {
  if (!getHub()) {
    const demo = lookupDemoAsset(assetPath, fromDoc)
    if (demo?.bytes) return demo.bytes.slice()
    throw new ApiError('E_NOT_FOUND', 'document asset not found', 404)
  }
  const { blob } = await fetchDocAssetBlob(assetPath, fromDoc, client)
  return new Uint8Array(await blob.arrayBuffer())
}

/**
 * Best-effort delete a Vault document binary asset (e.g. when deleting a paper with an uploaded PDF).
 */
export async function deleteVaultDocAsset(
  assetPath: string,
  client: { connection(): { url: string; token: string }; urlOf(path: string): string } = hubClient,
): Promise<void> {
  const safePath = assetPath.trim().replace(/^\/+|\/+$/g, '')
  if (!safePath) return
  invalidateDocAssetUrl(safePath)
  if (!getHub()) {
    const prev = demoAssets.get(safePath)
    if (prev?.blobUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(prev.blobUrl)
    demoAssets.delete(safePath)
    return
  }
  const { token } = client.connection()
  const bounded = createDocAssetFetchControl(DOC_ASSET_DELETE_TIMEOUT_MS, undefined, false)
  try {
    await fetch(client.urlOf(`/api/v1/docs/assets/${encodeAssetUrlPath(safePath)}`), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
      signal: bounded.ctl.signal,
    }).catch(() => undefined)
  } finally {
    bounded.cleanup()
  }
}
