'use strict'

/**
 * Direct loopback fast-path for local device & locally-relayed SSH filesystem/workspace operations.
 *
 * Architectural invariant:
 * - Cross-machine traffic (mobile, remote browsers, external HTTPS tunnels, LAN listeners, or desktop accessing
 *   another paired computer) MUST ALWAYS pass through the Hub with full Hub auth & audit.
 * - Local desktop traffic (`isLoopbackReq === true`, validated Host & Origin, zero reverse-proxy forwarding headers,
 *   authenticated with this desktop's active Bearer client token or a single-use local download ticket) targeting THIS
 *   computer's active DeviceNode or an active SSH relay hosted inside THIS computer's `SshRelayManager` executes
 *   directly in-process against the exact same `DeviceNode` handlers (`assertDevicePathAllowed` /
 *   `PY_SENSITIVE_GUARD` / `POSIX_SH_SSH_GUARD`), eliminating redundant Cloud Hub round-trips.
 */
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto')

const FILE_CHUNK_DEFAULT_BYTES = 393_216
const FILE_CHUNK_MAX_BYTES = 524_288
const FILE_RAW_MAX_BYTES = 52_428_800
const FILE_DOWNLOAD_MAX_BYTES = 104_857_600
const MAX_READ_BYTES = 1_048_576
const MAX_JSON_BODY_BYTES = 16_384
const LOCAL_TICKET_TTL_MS = 60_000
const LOCAL_TICKET_MAX_ENTRIES = 256
const PIPELINE_DEPTH = 3

const DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const WORKSPACE_NAME_RE = /^[^\/\\\x00]+$/
const ENCODED_TRAVERSAL_RE = /(?:%2e|%2f|%5c)/i
const ALLOWED_DOWNLOAD_QUERY_VALUES = new Set(['0', '1', 'true', 'false'])
const DOWNLOAD_TICKET_ALLOWED_KEYS = new Set(['kind', 'deviceId', 'path'])
const PROXY_FORWARDING_HEADERS = Object.freeze([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'cf-connecting-ip',
  'x-real-ip',
  'tailscale-user-login',
])

const ERROR_HTTP_STATUS = Object.freeze({
  E_VALIDATION: 400,
  E_UNAUTHENTICATED: 401,
  E_PAIRING_INVALID: 401,
  E_TOKEN_REVOKED: 401,
  E_FORBIDDEN: 403,
  E_PRIVATE: 403,
  E_NOT_FOUND: 404,
  E_SESSION_NOT_FOUND: 404,
  E_NO_AGENT: 404,
  E_CONFLICT: 409,
  E_PAYLOAD_TOO_LARGE: 413,
  E_RATE_LIMITED: 429,
  E_INTERNAL: 500,
  E_UNSUPPORTED_METHOD: 501,
  E_OUTCOME_UNKNOWN: 502,
  E_DEVICE_OFFLINE: 503,
  E_AGENT_UNAVAILABLE: 503,
  E_TIMEOUT: 504,
})

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.dib': 'image/bmp',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.jp2': 'image/jp2',
  '.j2k': 'image/jp2',
  '.jxl': 'image/jxl',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.ipynb': 'application/x-ipynb+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'application/toml; charset=utf-8',
  '.mmd': 'text/plain; charset=utf-8',
  '.mermaid': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.rar': 'application/vnd.rar',
  '.dmg': 'application/x-apple-diskimage',
  '.pkg': 'application/x-newton-compatible-pkg',
  '.mpkg': 'application/x-newton-compatible-pkg',
  '.apk': 'application/vnd.android.package-archive',
  '.ipa': 'application/octet-stream',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.appimage': 'application/octet-stream',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
})

function hasProxyForwardingHeaders(headers) {
  if (!headers || typeof headers !== 'object') return false
  for (const h of PROXY_FORWARDING_HEADERS) {
    if (headers[h] !== undefined && headers[h] !== '') return true
  }
  return false
}

function fileMimeTypeForPath(filePath) {
  const s = String(filePath || '')
  const name = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return 'application/octet-stream'
  return MIME_BY_EXT[name.slice(dot).toLowerCase()] || 'application/octet-stream'
}

function makeHttpError(code, message, details) {
  const err = new Error(message)
  err.code = code
  if (details !== undefined) err.details = details
  return err
}

function httpStatusForError(err) {
  const code = typeof err?.code === 'string' && /^E_[A-Z0-9_]+$/.test(err.code) ? err.code : 'E_INTERNAL'
  const status = ERROR_HTTP_STATUS[code] ?? 500
  const message = typeof err?.message === 'string' && err.message ? err.message : 'request failed'
  const details = err?.details && typeof err.details === 'object' ? err.details : undefined
  return { status, body: { error: { code, message, ...(details ? { details } : {}) } } }
}

function sha256Buf(str) {
  return createHash('sha256').update(String(str), 'utf8').digest()
}

function sha256Hex(str) {
  return createHash('sha256').update(String(str), 'utf8').digest('hex')
}

function timingSafeStrEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  return timingSafeEqual(sha256Buf(a), sha256Buf(b))
}

function extractBearerToken(req) {
  const raw = req?.headers?.authorization
  if (typeof raw !== 'string') return null
  const m = /^Bearer\s+(\S+)$/i.exec(raw.trim())
  if (!m) return null
  const tok = m[1]
  if (!tok || /[\x00-\x1f\x7f]/.test(tok)) return null
  return tok
}

function matchActiveToken(candidate, getAuthTokens) {
  if (!candidate) return null
  const tokens = typeof getAuthTokens === 'function' ? getAuthTokens() : []
  if (!Array.isArray(tokens) || tokens.length === 0) return null
  for (const expected of tokens) {
    if (typeof expected === 'string' && expected.length > 0 && timingSafeStrEqual(candidate, expected)) {
      return expected
    }
  }
  return null
}

function assertDeviceReadPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw makeHttpError('E_VALIDATION', 'path must be a non-empty device path', { field: 'path' })
  }
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 4_000 || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw makeHttpError('E_VALIDATION', 'path must be a non-empty device path', { field: 'path' })
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw makeHttpError('E_VALIDATION', "path must not contain '..'", { field: 'path' })
  }
  const isAbsOrTilde =
    trimmed.startsWith('/') ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  if (!isAbsOrTilde) {
    throw makeHttpError('E_VALIDATION', 'path must be an absolute device path or start with ~/', { field: 'path' })
  }
  return trimmed
}

function parseOptionalInt(raw, min, max, field) {
  if (raw === null || raw === undefined || raw === '') return undefined
  if (!/^-?\d+$/.test(String(raw).trim())) {
    throw makeHttpError('E_VALIDATION', `invalid ${field}`, { field })
  }
  const n = Number.parseInt(String(raw).trim(), 10)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw makeHttpError('E_VALIDATION', `invalid ${field}`, { field })
  }
  return n
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  })
  res.end(body)
}

function sendTooLargeAndClose(req, res, err, extraHeaders) {
  const mapped = httpStatusForError(err)
  sendJson(res, mapped.status, mapped.body, { ...(extraHeaders || {}), connection: 'close' })
  // Drain/discard unread request body bytes so the socket closes cleanly without keep-alive desync.
  try {
    req.resume()
    res.once('finish', () => {
      try { req.socket?.destroy?.() } catch { /* ignore */ }
    })
  } catch { /* ignore */ }
}

function isDisconnected(req, res) {
  return Boolean(req?.aborted || (req?.destroyed && !req?.complete) || res?.destroyed || res?.writableEnded)
}

function readBufferedBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  if (req.aborted || (req.destroyed && !req.complete)) {
    return Promise.reject(makeHttpError('E_ABORTED', 'request aborted'))
  }
  if (req.complete && req.readableEnded) {
    return Promise.resolve(Buffer.alloc(0))
  }
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    const cleanup = () => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('aborted', onAborted)
      req.removeListener('close', onClose)
    }
    const onData = (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        cleanup()
        reject(makeHttpError('E_PAYLOAD_TOO_LARGE', 'request body too large'))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    const onError = (err) => {
      if (done) return
      done = true
      cleanup()
      reject(err)
    }
    const onAborted = () => {
      if (done) return
      done = true
      cleanup()
      reject(makeHttpError('E_ABORTED', 'request aborted'))
    }
    const onClose = () => {
      if (done) return
      if (!req.complete) {
        done = true
        cleanup()
        reject(makeHttpError('E_ABORTED', 'request aborted'))
      }
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function writeChunkWithBackpressure(res, buf, isClosed) {
  if (isClosed() || res.destroyed || res.writableEnded) return Promise.resolve(false)
  if (res.write(buf)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onDrain = () => { cleanup(); resolve(!isClosed() && !res.destroyed && !res.writableEnded) }
    const onClose = () => { cleanup(); resolve(false) }
    const cleanup = () => {
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
      res.removeListener('error', onClose)
    }
    res.once('drain', onDrain)
    res.once('close', onClose)
    res.once('error', onClose)
  })
}

const ROUTE_PATTERNS = [
  { kind: 'workspaces_list', methods: ['GET'], re: /^\/api\/v1\/devices\/([^/]+)\/workspaces$/ },
  { kind: 'workspaces_create', methods: ['POST'], re: /^\/api\/v1\/devices\/([^/]+)\/workspaces$/ },
  { kind: 'workspaces_browse', methods: ['GET'], re: /^\/api\/v1\/devices\/([^/]+)\/workspaces\/browse$/ },
  { kind: 'files_read', methods: ['GET'], re: /^\/api\/v1\/devices\/([^/]+)\/files$/ },
  { kind: 'files_stat', methods: ['GET'], re: /^\/api\/v1\/devices\/([^/]+)\/files\/stat$/ },
  { kind: 'files_chunk', methods: ['GET'], re: /^\/api\/v1\/devices\/([^/]+)\/files\/chunk$/ },
  { kind: 'files_list', methods: ['GET'], re: /^\/api\/v1\/devices\/([^/]+)\/files\/list$/ },
  { kind: 'files_raw', methods: ['GET', 'HEAD'], re: /^\/api\/v1\/devices\/([^/]+)\/files\/raw$/ },
  { kind: 'download_ticket', methods: ['POST'], re: /^\/api\/v1\/files\/download-ticket$/ },
]

function matchLocalFsRoute(method, pathname) {
  const m = String(method || '').toUpperCase()
  const p = String(pathname || '')
  if (!p.startsWith('/api/v1/')) return null
  if (ENCODED_TRAVERSAL_RE.test(p)) return null
  for (const r of ROUTE_PATTERNS) {
    if (!r.methods.includes(m)) continue
    const hit = r.re.exec(p)
    if (!hit) continue
    if (r.kind === 'download_ticket') return { kind: r.kind, method: m }
    let deviceId
    try {
      deviceId = decodeURIComponent(hit[1])
    } catch {
      return null
    }
    if (!DEVICE_ID_RE.test(deviceId)) return null
    return { kind: r.kind, method: m, deviceId }
  }
  return null
}

/**
 * Create a loopback-only direct file/workspace dispatcher bound to this desktop's local DeviceNode & SshRelayManager.
 */
function createLocalFsGateway({ getAuthTokens, resolveDirectDevice, now = () => Date.now() }) {
  const tickets = new Map() // ticket -> { resource, tokenHash, expiresAt }

  const pruneTickets = () => {
    const t = now()
    for (const [k, v] of tickets) {
      if (v.expiresAt <= t) tickets.delete(k)
    }
  }

  const issueLocalTicket = (resource, activeToken) => {
    pruneTickets()
    while (tickets.size >= LOCAL_TICKET_MAX_ENTRIES) {
      const oldest = tickets.keys().next().value
      if (oldest === undefined) break
      tickets.delete(oldest)
    }
    const ticket = `lt_${randomBytes(16).toString('hex')}`
    tickets.set(ticket, {
      resource,
      tokenHash: sha256Hex(activeToken),
      expiresAt: now() + LOCAL_TICKET_TTL_MS,
    })
    return { ticket, expiresInMs: LOCAL_TICKET_TTL_MS }
  }

  const consumeLocalTicket = (rawTicket, expectedResource) => {
    pruneTickets()
    const entry = tickets.get(rawTicket)
    if (!entry) return false
    tickets.delete(rawTicket)
    if (entry.expiresAt <= now()) return false
    if (!timingSafeStrEqual(entry.resource, expectedResource)) return false
    const tokens = typeof getAuthTokens === 'function' ? getAuthTokens() : []
    if (!Array.isArray(tokens) || tokens.length === 0) return false
    return tokens.some((tok) => typeof tok === 'string' && tok.length > 0 && timingSafeStrEqual(sha256Hex(tok), entry.tokenHash))
  }

  const clearTickets = () => {
    tickets.clear()
  }

  const isCandidate = (method, pathname) => Boolean(matchLocalFsRoute(method, pathname))

  const handleRawFile = async (req, res, u, direct, isHead) => {
    const rawPathParam = u.searchParams.get('path')
    const cleanPath = assertDeviceReadPath(rawPathParam)
    const downloadParam = u.searchParams.get('download')
    if (downloadParam !== null && !ALLOWED_DOWNLOAD_QUERY_VALUES.has(downloadParam)) {
      throw makeHttpError('E_VALIDATION', 'invalid download flag', { field: 'download' })
    }
    const isDownload = downloadParam === '1' || downloadParam === 'true'
    const disposition = isDownload ? 'attachment' : 'inline'
    const maxBytes = isDownload ? FILE_DOWNLOAD_MAX_BYTES : FILE_RAW_MAX_BYTES
    const transportHeader = direct.kind === 'ssh-relay' ? 'direct-ssh-relay' : 'direct-local'
    const node = direct.node

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    let resolvedPath = cleanPath
    let totalSize = 0
    let mtimeMs = 0
    let mimeType = ''
    let start = 0
    let end = -1
    let partial = false
    let firstChunk

    let needsPreStat = isHead
    let reqStart = 0
    let reqEnd
    let suffixBytes
    let invalidRange = false

    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
      if (!m) {
        invalidRange = true
        needsPreStat = true
      } else {
        const rawStart = m[1] ?? ''
        const rawEnd = m[2] ?? ''
        if (rawStart === '' && rawEnd === '') {
          invalidRange = true
          needsPreStat = true
        } else if (rawStart === '') {
          const suffix = Number.parseInt(rawEnd, 10)
          if (!Number.isSafeInteger(suffix) || suffix <= 0) {
            invalidRange = true
            needsPreStat = true
          } else {
            suffixBytes = suffix
            needsPreStat = true
          }
        } else {
          reqStart = Number.parseInt(rawStart, 10)
          reqEnd = rawEnd === '' ? undefined : Number.parseInt(rawEnd, 10)
          if (!Number.isSafeInteger(reqStart) || reqStart < 0 || (reqEnd !== undefined && (!Number.isSafeInteger(reqEnd) || reqEnd < reqStart))) {
            invalidRange = true
            needsPreStat = true
          } else {
            partial = true
          }
        }
      }
    }

    if (needsPreStat) {
      const stat = await node.statFile({ path: cleanPath })
      if (isDisconnected(req, res)) return
      if (stat.kind !== 'file') {
        throw makeHttpError('E_VALIDATION', 'path is not a regular file', { path: stat.path, kind: stat.kind })
      }
      resolvedPath = stat.path || cleanPath
      totalSize = stat.size
      mtimeMs = stat.mtimeMs
      mimeType = stat.mimeType || fileMimeTypeForPath(resolvedPath)
      if (invalidRange) {
        res.writeHead(416, {
          'content-range': `bytes */${String(totalSize)}`,
          'x-aa-transport': transportHeader,
        })
        res.end()
        return
      }
      if (suffixBytes !== undefined) {
        if (totalSize === 0) {
          res.writeHead(416, {
            'content-range': `bytes */${String(totalSize)}`,
            'x-aa-transport': transportHeader,
          })
          res.end()
          return
        }
        start = Math.max(0, totalSize - suffixBytes)
        end = totalSize - 1
        partial = true
      } else if (partial) {
        if (totalSize === 0 || reqStart < 0 || reqStart >= totalSize) {
          res.writeHead(416, {
            'content-range': `bytes */${String(totalSize)}`,
            'x-aa-transport': transportHeader,
          })
          res.end()
          return
        }
        start = reqStart
        end = reqEnd === undefined ? totalSize - 1 : Math.min(totalSize - 1, reqEnd)
        if (end < start) {
          res.writeHead(416, {
            'content-range': `bytes */${String(totalSize)}`,
            'x-aa-transport': transportHeader,
          })
          res.end()
          return
        }
      } else {
        start = 0
        end = totalSize > 0 ? totalSize - 1 : -1
      }
    } else {
      const firstLen = reqEnd !== undefined ? Math.min(FILE_CHUNK_MAX_BYTES, Math.max(1, reqEnd - reqStart + 1)) : FILE_CHUNK_MAX_BYTES
      try {
        firstChunk = await node.readFileChunk({ path: cleanPath, offset: reqStart, length: firstLen })
      } catch (err) {
        if (err && err.code === 'E_NOT_FOUND') {
          const st = await node.statFile({ path: cleanPath }).catch(() => undefined)
          if (st && st.kind !== 'file') {
            throw makeHttpError('E_VALIDATION', 'path is not a regular file', { path: st.path, kind: st.kind })
          }
        }
        throw err
      }
      if (isDisconnected(req, res)) return
      resolvedPath = firstChunk.path || cleanPath
      totalSize = firstChunk.size
      mtimeMs = firstChunk.mtimeMs
      mimeType = fileMimeTypeForPath(resolvedPath)
      if (partial) {
        if (totalSize === 0 || reqStart < 0 || reqStart >= totalSize) {
          res.writeHead(416, {
            'content-range': `bytes */${String(totalSize)}`,
            'x-aa-transport': transportHeader,
          })
          res.end()
          return
        }
        start = reqStart
        end = reqEnd === undefined ? totalSize - 1 : Math.min(totalSize - 1, reqEnd)
        if (end < start) {
          res.writeHead(416, {
            'content-range': `bytes */${String(totalSize)}`,
            'x-aa-transport': transportHeader,
          })
          res.end()
          return
        }
      } else {
        start = 0
        end = totalSize > 0 ? totalSize - 1 : -1
      }
    }

    const fileName = resolvedPath.split(/[\\/]/).filter(Boolean).pop() || 'file'
    const asciiName = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
    const etag = `"f-${String(totalSize)}-${String(mtimeMs)}"`
    const encodedPath = encodeURIComponent(resolvedPath)

    const spanLength = end >= start ? (end - start + 1) : 0
    if (spanLength > maxBytes) {
      throw makeHttpError(
        'E_PAYLOAD_TOO_LARGE',
        isDownload ? 'file exceeds maximum download size limit' : 'requested file slice exceeds preview size limit',
        { size: totalSize, sizeBytes: totalSize, spanLength, maxBytes, reason: 'exceeds_max_bytes' },
      )
    }

    const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : ''
    if (!partial && !isDownload && ifNoneMatch && ifNoneMatch === etag) {
      res.writeHead(304, {
        etag,
        'x-file-size': String(totalSize),
        'x-file-mtime': String(mtimeMs),
        'x-file-path': encodedPath,
        'cache-control': 'private, no-cache',
        'x-aa-transport': transportHeader,
      })
      res.end()
      return
    }

    const baseHeaders = {
      'content-type': mimeType,
      'accept-ranges': 'bytes',
      'content-disposition': `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      etag,
      'x-file-size': String(totalSize),
      'x-file-mtime': String(mtimeMs),
      'x-file-path': encodedPath,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'x-aa-transport': transportHeader,
      ...(partial ? { 'content-range': `bytes ${String(start)}-${String(end)}/${String(totalSize)}` } : {}),
    }

    if (isHead) {
      res.writeHead(partial ? 206 : 200, { ...baseHeaders, 'content-length': String(spanLength) })
      res.end()
      return
    }

    if (spanLength === 0) {
      res.writeHead(partial ? 206 : 200, { ...baseHeaders, 'content-length': '0' })
      res.end()
      return
    }

    if (!firstChunk) {
      const firstLen = Math.min(FILE_CHUNK_MAX_BYTES, spanLength)
      firstChunk = await node.readFileChunk({ path: resolvedPath, offset: start, length: firstLen })
      if (isDisconnected(req, res)) return
    }
    const firstBuf = Buffer.from(firstChunk.contentBase64, 'base64')
    const firstSlice = firstBuf.length > spanLength ? firstBuf.subarray(0, spanLength) : firstBuf
    const singleReply = firstSlice.length >= spanLength || firstChunk.eof
    const responseLen = singleReply ? firstSlice.length : spanLength

    if (isDisconnected(req, res)) return
    res.writeHead(partial ? 206 : 200, { ...baseHeaders, 'content-length': String(responseLen) })
    if (singleReply) {
      res.end(firstSlice)
      return
    }

    let clientClosed = isDisconnected(req, res)
    const onClosed = () => { clientClosed = true }
    const onReqClose = () => { if (!req.complete) clientClosed = true }
    req.once('aborted', onClosed)
    req.once('close', onReqClose)
    res.once('close', onClosed)
    try {
      const okFirst = await writeChunkWithBackpressure(res, firstSlice, () => clientClosed)
      if (!okFirst) return
      let totalWritten = firstSlice.length
      let nextOffset = start + firstSlice.length
      let remaining = spanLength - firstSlice.length
      const queue = []
      const enqueue = () => {
        while (!clientClosed && remaining > 0 && queue.length < PIPELINE_DEPTH) {
          const len = Math.min(FILE_CHUNK_MAX_BYTES, remaining)
          const off = nextOffset
          nextOffset += len
          remaining -= len
          const promise = Promise.resolve().then(() => node.readFileChunk({ path: resolvedPath, offset: off, length: len }))
          promise.catch(() => undefined)
          queue.push({ expected: len, promise })
        }
      }
      enqueue()
      while (queue.length > 0) {
        if (clientClosed) return
        const next = queue.shift()
        const chunk = await next.promise
        if (clientClosed) return
        if (chunk.size !== totalSize || chunk.mtimeMs !== mtimeMs) {
          res.destroy()
          return
        }
        const buf = Buffer.from(chunk.contentBase64, 'base64')
        const piece = buf.length > next.expected ? buf.subarray(0, next.expected) : buf
        if (piece.length === 0 || (piece.length < next.expected && !chunk.eof)) {
          res.destroy()
          return
        }
        totalWritten += piece.length
        enqueue()
        const ok = await writeChunkWithBackpressure(res, piece, () => clientClosed)
        if (!ok) return
        if (chunk.eof) break
      }
      if (totalWritten !== responseLen) {
        res.destroy()
        return
      }
      if (!clientClosed && !res.writableEnded) res.end()
    } catch {
      if (!res.writableEnded) {
        try { res.destroy() } catch { /* ignore */ }
      }
    } finally {
      req.removeListener('aborted', onClosed)
      req.removeListener('close', onReqClose)
      res.removeListener('close', onClosed)
    }
  }

  /**
   * Attempt to serve a loopback request directly from this desktop's local DeviceNode or active SshRelayManager.
   * Returns `{ handled: true }` when served directly, or `{ handled: false, bufferedBody? }` to fall through to Hub proxy.
   */
  const tryHandle = async (req, res, u) => {
    if (hasProxyForwardingHeaders(req.headers)) return { handled: false }
    const route = matchLocalFsRoute(req.method, u.pathname)
    if (!route) return { handled: false }

    // Special case: `POST /api/v1/files/download-ticket` carries deviceId inside its small JSON body.
    if (route.kind === 'download_ticket') {
      const matchedToken = matchActiveToken(extractBearerToken(req), getAuthTokens)
      if (!matchedToken) return { handled: false }
      const rawCl = req.headers['content-length']
      if (typeof rawCl === 'string' && /^\d+$/.test(rawCl.trim()) && Number.parseInt(rawCl.trim(), 10) > MAX_JSON_BODY_BYTES) {
        return { handled: false }
      }
      let bufferedBody
      try {
        bufferedBody = await readBufferedBody(req, MAX_JSON_BODY_BYTES)
      } catch (err) {
        if (err && err.code === 'E_ABORTED') return { handled: true }
        if (err && err.code === 'E_PAYLOAD_TOO_LARGE') {
          sendTooLargeAndClose(req, res, err)
          return { handled: true }
        }
        const mapped = httpStatusForError(err)
        sendJson(res, mapped.status, mapped.body)
        return { handled: true }
      }
      let parsed
      try {
        parsed = JSON.parse(bufferedBody.toString('utf8'))
      } catch {
        return { handled: false, bufferedBody }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.kind !== 'device' || typeof parsed.deviceId !== 'string' || !DEVICE_ID_RE.test(parsed.deviceId)) {
        return { handled: false, bufferedBody }
      }
      const direct = await resolveDirectDevice(parsed.deviceId)
      if (isDisconnected(req, res)) return { handled: true }
      if (!direct || !direct.node) return { handled: false, bufferedBody }
      const transportHeader = direct.kind === 'ssh-relay' ? 'direct-ssh-relay' : 'direct-local'
      try {
        for (const k of Object.keys(parsed)) {
          if (!DOWNLOAD_TICKET_ALLOWED_KEYS.has(k)) {
            throw makeHttpError('E_VALIDATION', `unexpected field: ${k}`, { field: k })
          }
        }
        const rawPath = typeof parsed.path === 'string' ? parsed.path : ''
        const cleanPath = assertDeviceReadPath(rawPath)
        const stat = await direct.node.statFile({ path: cleanPath })
        if (isDisconnected(req, res)) return { handled: true }
        if (stat.kind !== 'file') {
          throw makeHttpError('E_VALIDATION', 'path is not a regular file', { path: stat.path })
        }
        if (stat.size > FILE_DOWNLOAD_MAX_BYTES) {
          throw makeHttpError('E_PAYLOAD_TOO_LARGE', 'file exceeds maximum download size limit', {
            size: stat.size,
            sizeBytes: stat.size,
            maxBytes: FILE_DOWNLOAD_MAX_BYTES,
            reason: 'exceeds_max_bytes',
          })
        }
        const resource = `device:${parsed.deviceId}:${rawPath}`
        const issued = issueLocalTicket(resource, matchedToken)
        const resolvedPath = stat.path || cleanPath
        const name = resolvedPath.split(/[\\/]/).filter(Boolean).pop() || 'file'
        const mimeType = stat.mimeType || fileMimeTypeForPath(resolvedPath)
        sendJson(
          res,
          200,
          {
            ...issued,
            url: `/api/v1/devices/${encodeURIComponent(parsed.deviceId)}/files/raw?path=${encodeURIComponent(rawPath)}&download=1&ticket=${encodeURIComponent(issued.ticket)}`,
            name,
            size: stat.size,
            mimeType,
          },
          { 'x-aa-transport': transportHeader },
        )
      } catch (err) {
        const mapped = httpStatusForError(err)
        sendJson(res, mapped.status, mapped.body, { 'x-aa-transport': transportHeader })
      }
      return { handled: true }
    }

    // All remaining routes are device-scoped (`/api/v1/devices/:id/...`).
    const ticketParam = route.kind === 'files_raw' ? u.searchParams.get('ticket') : null
    if (route.kind === 'files_raw' && ticketParam !== null) {
      if (!ticketParam.startsWith('lt_')) {
        // Hub-issued ticket (or non-local ticket): do not intercept; let upstream Hub verify it.
        return { handled: false }
      }
      if (route.method !== 'GET') {
        // Never burn a single-use local download ticket on a HEAD probe.
        sendJson(res, 405, { error: { code: 'E_VALIDATION', message: 'download tickets require GET' } }, { allow: 'GET' })
        return { handled: true }
      }
      const rawPath = u.searchParams.get('path') ?? ''
      const expectedResource = `device:${route.deviceId}:${rawPath}`
      if (!consumeLocalTicket(ticketParam, expectedResource)) {
        sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'invalid or expired download ticket' } })
        return { handled: true }
      }
      const direct = await resolveDirectDevice(route.deviceId)
      if (isDisconnected(req, res)) return { handled: true }
      if (!direct || !direct.node) {
        sendJson(res, 503, { error: { code: 'E_DEVICE_OFFLINE', message: 'target device is not connected' } })
        return { handled: true }
      }
      try {
        await handleRawFile(req, res, u, direct, false)
      } catch (err) {
        if (!res.headersSent) {
          const mapped = httpStatusForError(err)
          sendJson(res, mapped.status, mapped.body, {
            'x-aa-transport': direct.kind === 'ssh-relay' ? 'direct-ssh-relay' : 'direct-local',
          })
        } else if (!res.writableEnded) {
          try { res.destroy() } catch { /* ignore */ }
        }
      }
      return { handled: true }
    }

    const matchedToken = matchActiveToken(extractBearerToken(req), getAuthTokens)
    if (!matchedToken) return { handled: false }

    const direct = await resolveDirectDevice(route.deviceId)
    if (isDisconnected(req, res)) return { handled: true }
    if (!direct || !direct.node) return { handled: false }

    const transportHeader = direct.kind === 'ssh-relay' ? 'direct-ssh-relay' : 'direct-local'
    const node = direct.node

    try {
      switch (route.kind) {
        case 'workspaces_list': {
          const result = await node.listWorkspaces()
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'workspaces_browse': {
          const rawPath = u.searchParams.get('path')
          if (rawPath !== null && rawPath.length > 4_096) {
            throw makeHttpError('E_VALIDATION', 'path is too long', { field: 'path' })
          }
          const sh = u.searchParams.get('showHidden')
          const showHidden = sh === '1' || sh === 'true'
          const result = await node.browseWorkspace({
            ...(rawPath !== null ? { path: rawPath } : {}),
            ...(showHidden ? { showHidden: true } : {}),
          })
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'workspaces_create': {
          const rawCl = req.headers['content-length']
          if (typeof rawCl === 'string' && /^\d+$/.test(rawCl.trim()) && Number.parseInt(rawCl.trim(), 10) > MAX_JSON_BODY_BYTES) {
            sendTooLargeAndClose(req, res, makeHttpError('E_PAYLOAD_TOO_LARGE', 'request body too large'), { 'x-aa-transport': transportHeader })
            return { handled: true }
          }
          const rawBody = await readBufferedBody(req, MAX_JSON_BODY_BYTES)
          let body
          try {
            body = JSON.parse(rawBody.toString('utf8'))
          } catch {
            throw makeHttpError('E_VALIDATION', 'invalid JSON body')
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw makeHttpError('E_VALIDATION', 'invalid workspace request')
          }
          const name = body.name
          const parent = body.parent
          if (typeof name !== 'string' || name.length < 1 || name.length > 120 || !WORKSPACE_NAME_RE.test(name)) {
            throw makeHttpError('E_VALIDATION', 'invalid workspace name', { field: 'name' })
          }
          if (parent !== undefined && (typeof parent !== 'string' || parent.length > 4_096)) {
            throw makeHttpError('E_VALIDATION', 'invalid parent directory', { field: 'parent' })
          }
          const result = await node.createWorkspace({
            name,
            ...(parent !== undefined ? { parent } : {}),
          })
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'files_read': {
          const cleanPath = assertDeviceReadPath(u.searchParams.get('path'))
          const maxBytes = parseOptionalInt(u.searchParams.get('maxBytes'), 1, MAX_READ_BYTES, 'maxBytes')
          const result = await node.readFile({
            path: cleanPath,
            ...(maxBytes !== undefined ? { maxBytes } : {}),
          })
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'files_stat': {
          const cleanPath = assertDeviceReadPath(u.searchParams.get('path'))
          const result = await node.statFile({ path: cleanPath })
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'files_chunk': {
          const cleanPath = assertDeviceReadPath(u.searchParams.get('path'))
          const offset = parseOptionalInt(u.searchParams.get('offset'), 0, Number.MAX_SAFE_INTEGER, 'offset') ?? 0
          const length = parseOptionalInt(u.searchParams.get('length'), 1, FILE_CHUNK_MAX_BYTES, 'length') ?? FILE_CHUNK_DEFAULT_BYTES
          const result = await node.readFileChunk({ path: cleanPath, offset, length })
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'files_list': {
          const rawPath = u.searchParams.get('path')
          if (typeof rawPath !== 'string' || !rawPath.trim()) {
            throw makeHttpError('E_VALIDATION', 'path must be a non-empty device path', { field: 'path' })
          }
          const cleanPath = rawPath.trim() === '.' ? '~' : assertDeviceReadPath(rawPath)
          const result = await node.listFiles({ path: cleanPath })
          sendJson(res, 200, result, { 'x-aa-transport': transportHeader })
          return { handled: true }
        }
        case 'files_raw': {
          await handleRawFile(req, res, u, direct, route.method === 'HEAD')
          return { handled: true }
        }
        default:
          return { handled: false }
      }
    } catch (err) {
      if (err && err.code === 'E_ABORTED') return { handled: true }
      if (err && err.code === 'E_PAYLOAD_TOO_LARGE' && route.kind === 'workspaces_create') {
        sendTooLargeAndClose(req, res, err, { 'x-aa-transport': transportHeader })
        return { handled: true }
      }
      if (!res.headersSent) {
        const mapped = httpStatusForError(err)
        sendJson(res, mapped.status, mapped.body, { 'x-aa-transport': transportHeader })
      } else if (!res.writableEnded) {
        try { res.destroy() } catch { /* ignore */ }
      }
      return { handled: true }
    }
  }

  return {
    isCandidate,
    tryHandle,
    clearTickets,
  }
}

module.exports = {
  createLocalFsGateway,
  matchLocalFsRoute,
  assertDeviceReadPath,
  fileMimeTypeForPath,
  hasProxyForwardingHeaders,
  FILE_RAW_MAX_BYTES,
  FILE_DOWNLOAD_MAX_BYTES,
}
