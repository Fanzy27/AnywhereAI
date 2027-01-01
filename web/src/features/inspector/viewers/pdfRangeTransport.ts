/**
 * Web & Android `PDFDataRangeTransport` Client (`0.2.0` Phase 3, `design-final.md` §5.3).
 *
 * Streams large PDFs on-demand via HTTP `Accept-Ranges: bytes` / `206 Partial Content`
 * without ever reading the full PDF into memory:
 *  - On Android Capacitor (`window.Capacitor?.Plugins?.AnywherePdfRange`), delegates byte ranges
 *    to the native `AnywherePdfRangePlugin` (`PdfRangeTransportHelper.java`)
 *  - On Web / Desktop Electron, issues authenticated `HEAD` + `GET Range: bytes=start-end`
 *    (supporting plugin blobs, attachments, doc assets, session/device files, and `aa-plugin://`)
 *  - Inside `connect-src 'none'` sandboxed webviews, supports `MessageChannel` (`blob.readRange`)
 *    transferring chunks as `Transferable ArrayBuffer`s
 */
import { getHub } from '../../../lib/api/hub'
import { onTransportReset } from '../../../lib/api/transportReset'

const PDF_PROBE_TIMEOUT_MS = 15_000
const PDF_RANGE_TIMEOUT_MS = 30_000
const activePdfFetchCtls = new Set<AbortController>()

onTransportReset(() => {
  for (const ctl of [...activePdfFetchCtls]) {
    try { ctl.abort() } catch { /* ignore */ }
  }
  activePdfFetchCtls.clear()
})

function createPdfFetchController(timeoutMs: number, externalSignal?: AbortSignal): { ctl: AbortController; cleanup: () => void } {
  const ctl = new AbortController()
  activePdfFetchCtls.add(ctl)
  const onAbort = () => ctl.abort()
  if (externalSignal) {
    if (externalSignal.aborted) ctl.abort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => ctl.abort(), Math.max(1_000, timeoutMs))
  ;(timer as unknown as { unref?: () => void }).unref?.()
  return {
    ctl,
    cleanup: () => {
      clearTimeout(timer)
      activePdfFetchCtls.delete(ctl)
      externalSignal?.removeEventListener('abort', onAbort)
    },
  }
}

export const DEFAULT_PDF_RANGE_CHUNK_BYTES = 393_216 // 384 KiB
export const MAX_PDF_RANGE_CHUNK_BYTES = 4 * 1024 * 1024 // 4 MiB

export type PdfRangeEndpointSource =
  | { kind: 'plugin_blob'; pluginId: string; blobId: string; size?: number; sessionId?: string; sessionPrivacy?: 'normal' | 'private' | 'sensitive'; isOfficial?: boolean }
  | { kind: 'attachment'; attachmentId: string; size?: number }
  | { kind: 'doc_asset'; assetPath: string; size?: number }
  | { kind: 'session_file'; sessionId: string; path: string; size: number }
  | { kind: 'device_file'; deviceId: string; path: string; size: number }
  | { kind: 'url'; url: string; size?: number; headers?: Record<string, string>; sessionId?: string; sessionPrivacy?: 'normal' | 'private' | 'sensitive'; isOfficial?: boolean }

export interface PdfRangeProbeResult {
  totalBytes: number
  acceptRanges: boolean
  contentType?: string
  etag?: string
}

export interface PdfRangeFetchOptions {
  fetchImpl?: typeof fetch
  hubUrl?: string
  token?: string
  signal?: AbortSignal
  useAndroidNative?: boolean
}

interface AndroidPdfRangeNativePlugin {
  probe(opts: { url: string; token?: string; sessionId?: string }): Promise<{
    status: number
    totalBytes: number
    acceptRanges: boolean
    contentType?: string
    etag?: string
  }>
  readRange(opts: { url: string; token?: string; sessionId?: string; start: number; end: number }): Promise<{
    status: number
    start: number
    end: number
    totalBytes: number
    base64: string
  }>
}

function getAndroidPdfRangePlugin(): AndroidPdfRangeNativePlugin | null {
  if (typeof window === 'undefined') return null
  const cap = (window as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor
  const plugin = cap?.Plugins?.['AnywherePdfRange'] as AndroidPdfRangeNativePlugin | undefined
  if (plugin && typeof plugin.probe === 'function' && typeof plugin.readRange === 'function') {
    return plugin
  }
  return null
}

function decodeBase64ToUint8Array(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

/** Resolve full Hub endpoint URL and enforce `session.privacy === 'sensitive'` gate for non-official plugins. */
export function resolvePdfRangeUrl(
  source: PdfRangeEndpointSource,
  hubUrlOverride?: string,
): { url: string; extraHeaders: Record<string, string>; sessionId?: string } {
  if (
    (source.kind === 'plugin_blob' || source.kind === 'url')
    && source.sessionPrivacy === 'sensitive'
    && source.isOfficial !== true
  ) {
    throw new Error('E_FORBIDDEN: Non-official plugin PDF range fetch is blocked in sensitive sessions')
  }

  const base = (hubUrlOverride ?? getHub()?.url ?? '').replace(/\/+$/, '')
  const extraHeaders: Record<string, string> = {}

  switch (source.kind) {
    case 'plugin_blob': {
      if (!base) throw new Error('Hub URL not configured for plugin blob range fetch')
      if (source.sessionId) extraHeaders['X-AA-Session-Id'] = source.sessionId
      const q = source.sessionId ? `?sessionId=${encodeURIComponent(source.sessionId)}` : ''
      return {
        url: `${base}/api/v1/plugins/${encodeURIComponent(source.pluginId)}/blobs/${encodeURIComponent(source.blobId)}${q}`,
        extraHeaders,
        ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      }
    }
    case 'attachment': {
      if (!base) throw new Error('Hub URL not configured for attachment range fetch')
      return {
        url: `${base}/api/v1/attachments/${encodeURIComponent(source.attachmentId)}`,
        extraHeaders,
      }
    }
    case 'doc_asset': {
      if (!base) throw new Error('Hub URL not configured for doc asset range fetch')
      const cleanPath = source.assetPath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
      return {
        url: `${base}/api/v1/docs/assets/${cleanPath}`,
        extraHeaders,
      }
    }
    case 'session_file': {
      if (!base) throw new Error('Hub URL not configured for session file range fetch')
      return {
        url: `${base}/api/v1/sessions/${encodeURIComponent(source.sessionId)}/files/raw?path=${encodeURIComponent(source.path)}`,
        extraHeaders,
        sessionId: source.sessionId,
      }
    }
    case 'device_file': {
      if (!base) throw new Error('Hub URL not configured for device file range fetch')
      return {
        url: `${base}/api/v1/devices/${encodeURIComponent(source.deviceId)}/files/raw?path=${encodeURIComponent(source.path)}`,
        extraHeaders,
      }
    }
    case 'url': {
      let parsed: URL
      try {
        parsed = new URL(source.url)
      } catch {
        throw new Error('E_VALIDATION: invalid PDF range URL')
      }
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'aa-plugin:')
        || parsed.username !== ''
        || parsed.password !== ''
      ) {
        throw new Error('E_VALIDATION: unsupported or credentialed PDF range URL')
      }
      if (source.headers) {
        for (const [hk, hv] of Object.entries(source.headers)) {
          if (hk.toLowerCase() === 'authorization' || /[\r\n\x00]/.test(hk) || /[\r\n\x00]/.test(hv)) continue
          extraHeaders[hk] = hv
        }
      }
      if (source.sessionId) extraHeaders['X-AA-Session-Id'] = source.sessionId
      return {
        url: parsed.toString(),
        extraHeaders,
        ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      }
    }
  }
}

function isSameHubOrigin(targetUrl: string, hubUrlOverride?: string): boolean {
  const base = (hubUrlOverride ?? getHub()?.url ?? '').trim()
  if (!base) return false
  try {
    const a = new URL(targetUrl)
    const b = new URL(base)
    return (a.protocol === 'http:' || a.protocol === 'https:') && a.origin === b.origin
  } catch {
    return false
  }
}

/** Probe total byte size & `Accept-Ranges: bytes` via `HEAD` without downloading the PDF body. */
export async function probePdfRangeSource(
  source: PdfRangeEndpointSource,
  opts: PdfRangeFetchOptions = {},
): Promise<PdfRangeProbeResult> {
  const { url, extraHeaders, sessionId } = resolvePdfRangeUrl(source, opts.hubUrl)
  const token = opts.token ?? getHub()?.token ?? ''
  const sameOriginHub = isSameHubOrigin(url, opts.hubUrl)

  const androidNative = opts.useAndroidNative !== false ? getAndroidPdfRangePlugin() : null
  if (androidNative && !url.startsWith('aa-plugin://')) {
    const res = await androidNative.probe({ url, token: sameOriginHub ? token : '', sessionId })
    return {
      totalBytes: Number(res.totalBytes),
      acceptRanges: res.acceptRanges === true,
      ...(res.contentType ? { contentType: res.contentType } : {}),
      ...(res.etag ? { etag: res.etag } : {}),
    }
  }

  const headers: Record<string, string> = { ...extraHeaders }
  if (token && sameOriginHub && !url.startsWith('aa-plugin://')) {
    headers['Authorization'] = `Bearer ${token}`
  }
  const fetchFn = opts.fetchImpl ?? fetch
  const bounded = createPdfFetchController(PDF_PROBE_TIMEOUT_MS, opts.signal)
  let resp: Response
  try {
    resp = await fetchFn(url, {
      method: 'HEAD',
      headers,
      redirect: 'error',
      signal: bounded.ctl.signal,
    })
  } finally {
    bounded.cleanup()
  }
  if (!resp.ok) {
    throw new Error(`PDF range probe failed (HTTP ${resp.status})`)
  }
  const lenRaw = resp.headers.get('content-length') ?? resp.headers.get('x-file-size')
  const totalBytes = lenRaw ? Number(lenRaw) : (source.size ?? -1)
  const acceptRanges = (resp.headers.get('accept-ranges') ?? '').toLowerCase() === 'bytes'
  const contentType = resp.headers.get('content-type') ?? undefined
  const etag = resp.headers.get('etag') ?? undefined
  return {
    totalBytes: Number.isFinite(totalBytes) ? totalBytes : -1,
    acceptRanges,
    ...(contentType ? { contentType } : {}),
    ...(etag ? { etag } : {}),
  }
}

/**
 * Fetch an exact byte window `[begin, endExclusive)` via HTTP `Range: bytes=begin-(endExclusive-1)`.
 * Verifies `206 Partial Content` (or safely slices `200`) and caps per-request chunk size.
 */
export async function fetchPdfByteRange(
  source: PdfRangeEndpointSource,
  begin: number,
  endExclusive: number,
  opts: PdfRangeFetchOptions = {},
): Promise<{ chunk: Uint8Array; status: number; totalBytes?: number }> {
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(endExclusive) || begin < 0 || endExclusive <= begin) {
    throw new Error(`Invalid PDF byte range [${begin}, ${endExclusive})`)
  }
  const clampedEnd = Math.min(endExclusive - 1, begin + MAX_PDF_RANGE_CHUNK_BYTES - 1)
  const maxWindowBytes = clampedEnd - begin + 1
  const { url, extraHeaders, sessionId } = resolvePdfRangeUrl(source, opts.hubUrl)
  const token = opts.token ?? getHub()?.token ?? ''
  const sameOriginHub = isSameHubOrigin(url, opts.hubUrl)

  const androidNative = opts.useAndroidNative !== false ? getAndroidPdfRangePlugin() : null
  if (androidNative && !url.startsWith('aa-plugin://')) {
    const res = await androidNative.readRange({
      url,
      token: sameOriginHub ? token : '',
      sessionId,
      start: begin,
      end: clampedEnd,
    })
    const decoded = decodeBase64ToUint8Array(res.base64)
    return {
      chunk: decoded.byteLength > maxWindowBytes ? decoded.slice(0, maxWindowBytes) : decoded,
      status: res.status,
      ...(res.totalBytes >= 0 ? { totalBytes: res.totalBytes } : {}),
    }
  }

  const headers: Record<string, string> = {
    ...extraHeaders,
    Range: `bytes=${begin}-${clampedEnd}`,
  }
  if (token && sameOriginHub && !url.startsWith('aa-plugin://')) {
    headers['Authorization'] = `Bearer ${token}`
  }
  const fetchFn = opts.fetchImpl ?? fetch
  const bounded = createPdfFetchController(PDF_RANGE_TIMEOUT_MS, opts.signal)
  let resp: Response
  let raw: Uint8Array
  try {
    resp = await fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: bounded.ctl.signal,
    })
    if (resp.status !== 206 && resp.status !== 200) {
      try { void resp.body?.cancel?.().catch(() => {}) } catch { /* ignore */ }
      throw new Error(`PDF range request failed (HTTP ${resp.status})`)
    }
    raw = new Uint8Array(await resp.arrayBuffer())
  } finally {
    bounded.cleanup()
  }
  if (resp.status === 206) {
    const cr = resp.headers.get('content-range') ?? ''
    const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim())
    if (crMatch) {
      const crStart = Number(crMatch[1])
      if (crStart !== begin) {
        throw new Error(`PDF range mismatch: expected start ${begin}, got ${crStart}`)
      }
    }
    const totalMatch = /\/(\d+)$/.exec(cr)
    return {
      chunk: raw.byteLength > maxWindowBytes ? raw.slice(0, maxWindowBytes) : raw,
      status: 206,
      ...(totalMatch ? { totalBytes: Number(totalMatch[1]) } : {}),
    }
  }
  // Server returned 200 full body instead of 206: slice strictly to requested window
  return {
    chunk: raw.slice(begin, clampedEnd + 1),
    status: 200,
    totalBytes: raw.length,
  }
}

/**
 * Lightweight `PDFDataRangeTransport`-compatible controller that can either wrap pdfjs-dist's
 * `PDFDataRangeTransport` base class or run standalone in Node unit tests.
 */
export interface RangeTransportLike {
  length: number
  requestDataRange(begin: number, end: number): void
  onDataRange(begin: number, chunk: Uint8Array): void
  abort(): void
}

export function bindRangeTransportRequests(
  transport: RangeTransportLike,
  source: PdfRangeEndpointSource,
  opts: PdfRangeFetchOptions & { onError?: (err: unknown) => void } = {},
): { requestDataRange(begin: number, end: number): void; abort(): void; isAborted(): boolean } {
  let aborted = false
  const controller = new AbortController()
  return {
    requestDataRange(begin: number, end: number): void {
      if (aborted) return
      void fetchPdfByteRange(source, begin, end, {
        ...opts,
        signal: controller.signal,
      })
        .then(({ chunk }) => {
          if (!aborted) transport.onDataRange(begin, chunk)
        })
        .catch((err) => {
          if (!aborted) opts.onError?.(err)
        })
    },
    abort(): void {
      aborted = true
      controller.abort()
    },
    isAborted(): boolean {
      return aborted
    },
  }
}
