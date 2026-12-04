'use strict'
/**
 * Streaming file download manager for the Electron desktop shell (macOS / Windows / Linux).
 *
 * Security & reliability invariants:
 * - Strictly allows ONLY Hub/gateway file-download API URLs (`/api/v1/{devices,sessions}/.../files/raw` or
 *   `/api/v1/attachments/...`) on the app's own gateway origin or the active configured Hub origin.
 * - Streams directly to `<downloadsDir>/.aa-dl-<rand>.part` (zero renderer heap buffering for up to 100 MiB files),
 *   computes SHA-256 incrementally, verifies Content-Length & checksum, and atomically renames into `~/Downloads`.
 * - Tracks an in-memory allow-list of files downloaded in this session so `revealDownloadedFile` / `openDownloadedFile`
 *   never accept arbitrary renderer-supplied paths.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')

const MAX_DOWNLOAD_BYTES = 104_857_600 // 100 MiB
const ALLOWED_PATH_RE = /^\/api\/v1\/(?:devices\/[^/]+\/files\/raw|sessions\/[^/]+\/files\/raw|attachments\/[^/]+)$/
const MAX_SAVED_PATHS = 200
const PROGRESS_THROTTLE_MS = 100

const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

function sanitizeDownloadFilename(rawName) {
  const base = String(rawName || 'download')
    .replace(/[\r\n\x00-\x1f\x7f]/g, '')
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() || 'download'
  let cleaned = base.replace(/^\.+/, '').replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '').trim().slice(0, 200)
  if (!cleaned) return 'download'
  if (WIN_RESERVED_RE.test(cleaned)) cleaned = `_${cleaned}`.slice(0, 200)
  return cleaned || 'download'
}

function pickUniquePath(dir, rawFilename) {
  const safe = sanitizeDownloadFilename(rawFilename)
  const ext = path.extname(safe)
  const stem = ext ? safe.slice(0, -ext.length) : safe
  let candidate = path.join(dir, safe)
  if (!fs.existsSync(candidate)) return candidate
  for (let i = 1; i < 1000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  return path.join(dir, `${stem}-${crypto.randomBytes(3).toString('hex')}${ext}`)
}

function isAllowedDownloadUrl(rawUrl, allowedOrigins) {
  try {
    const str = String(rawUrl)
    if (/[\x00-\x1f\x7f]/.test(str)) return false
    const u = new URL(str)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (u.username || u.password) return false
    if (!ALLOWED_PATH_RE.test(u.pathname)) return false
    if (/(?:%2e|%2f|%5c)/i.test(u.pathname)) return false
    const segments = u.pathname.split('/')
    if (segments.some((seg) => seg === '.' || seg === '..')) return false
    if (!allowedOrigins || allowedOrigins.length === 0) return false
    return allowedOrigins.includes(u.origin)
  } catch {
    return false
  }
}

/**
 * Stream a file from `url` into `downloadsDir`, returning `{ ok: true, value: { path, name, size, sha256 } }`
 * or `{ ok: false, error: { code, message, details? } }`.
 */
function downloadFileToDir(opts) {
  const {
    id,
    url,
    filename,
    downloadsDir,
    expectedSize,
    expectedSha256,
    maxBytes = MAX_DOWNLOAD_BYTES,
    onProgress,
    onRegisterCancel,
  } = opts

  return new Promise((resolve) => {
    let settled = false
    let req = null
    let ws = null
    let tmpPath = null
    const cleanupTmp = () => {
      const p = tmpPath
      tmpPath = null
      const unlinkBestEffort = () => {
        if (!p) return
        try { fs.unlinkSync(p) } catch { /* ignore */ }
      }
      if (ws) {
        const s = ws
        ws = null
        s.once('close', unlinkBestEffort)
        try { s.destroy() } catch { /* ignore */ }
      }
      unlinkBestEffort()
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      if (!result.ok) cleanupTmp()
      resolve(result)
    }

    const cancel = () => {
      if (settled) return
      try { req?.destroy() } catch { /* ignore */ }
      finish({ ok: false, error: { code: 'E_ABORTED', message: 'download cancelled' } })
    }
    onRegisterCancel?.(cancel)

    if (typeof expectedSize === 'number' && Number.isFinite(expectedSize) && expectedSize > maxBytes) {
      finish({
        ok: false,
        error: {
          code: 'E_PAYLOAD_TOO_LARGE',
          message: `file exceeds ${String(maxBytes)} byte limit`,
          details: { sizeBytes: expectedSize, maxBytes, reason: 'exceeds_max_bytes' },
        },
      })
      return
    }

    let parsed
    try {
      parsed = new URL(url)
    } catch {
      finish({ ok: false, error: { code: 'E_VALIDATION', message: 'invalid download URL' } })
      return
    }
    const mod = parsed.protocol === 'https:' ? https : http

    try {
      fs.mkdirSync(downloadsDir, { recursive: true })
    } catch (err) {
      finish({ ok: false, error: { code: 'E_IO', message: String(err?.message || 'cannot access downloads folder') } })
      return
    }

    req = mod.get(parsed, { headers: { accept: '*/*' } }, (res) => {
      const status = res.statusCode || 0
      if (status < 200 || status >= 300) {
        const chunks = []
        let collected = 0
        res.on('data', (c) => {
          if (collected < 16_384) {
            chunks.push(c)
            collected += c.length
          }
        })
        res.on('end', () => {
          let parsedErr = null
          try { parsedErr = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error } catch { /* ignore */ }
          const fallbackCode = status === 413 ? 'E_PAYLOAD_TOO_LARGE'
            : status === 404 ? 'E_NOT_FOUND'
              : status === 403 ? 'E_FORBIDDEN'
                : status === 401 ? 'E_UNAUTHENTICATED'
                  : status === 503 ? 'E_DEVICE_OFFLINE'
                    : 'E_INTERNAL'
          finish({
            ok: false,
            error: {
              code: typeof parsedErr?.code === 'string' ? parsedErr.code : fallbackCode,
              message: typeof parsedErr?.message === 'string' ? parsedErr.message : `HTTP ${status}`,
              ...(parsedErr?.details && typeof parsedErr.details === 'object' ? { details: parsedErr.details } : {}),
            },
          })
        })
        res.on('error', (err) => finish({ ok: false, error: { code: 'E_NETWORK', message: String(err?.message || 'network error') } }))
        return
      }

      const rawCl = res.headers['content-length']
      const contentLength = typeof rawCl === 'string' && /^\d+$/.test(rawCl.trim()) ? Number.parseInt(rawCl.trim(), 10) : undefined
      if (contentLength !== undefined && contentLength > maxBytes) {
        req.destroy()
        finish({
          ok: false,
          error: {
            code: 'E_PAYLOAD_TOO_LARGE',
            message: `file exceeds ${String(maxBytes)} byte limit`,
            details: { sizeBytes: contentLength, maxBytes, reason: 'exceeds_max_bytes' },
          },
        })
        return
      }

      const headerSha = typeof res.headers['x-content-sha256'] === 'string' && /^[0-9a-f]{64}$/i.test(res.headers['x-content-sha256'].trim())
        ? res.headers['x-content-sha256'].trim().toLowerCase()
        : undefined
      const wantSha = (typeof expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(expectedSha256.trim())
        ? expectedSha256.trim().toLowerCase()
        : undefined) || headerSha

      tmpPath = path.join(downloadsDir, `.aa-dl-${crypto.randomBytes(6).toString('hex')}.part`)
      try {
        const fd = fs.openSync(tmpPath, 'wx', 0o644)
        ws = fs.createWriteStream(tmpPath, { fd, autoClose: true })
      } catch (err) {
        req.destroy()
        finish({ ok: false, error: { code: 'E_IO', message: String(err?.message || 'failed creating temp download file') } })
        return
      }
      const hash = crypto.createHash('sha256')
      let received = 0
      const total = contentLength ?? (typeof expectedSize === 'number' && expectedSize > 0 ? expectedSize : undefined)
      let lastEmit = 0

      const emitProgress = (force) => {
        if (!onProgress) return
        const now = Date.now()
        if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return
        lastEmit = now
        const percent = total && total > 0 ? Math.min(99, Math.round((received / total) * 100)) : undefined
        onProgress({ id, received, ...(total !== undefined ? { total } : {}), ...(percent !== undefined ? { percent } : {}) })
      }

      ws.on('error', (err) => {
        req.destroy()
        finish({ ok: false, error: { code: 'E_IO', message: String(err?.message || 'failed writing downloaded file') } })
      })

      res.on('data', (chunk) => {
        if (settled) return
        received += chunk.length
        if (received > maxBytes) {
          req.destroy()
          finish({
            ok: false,
            error: {
              code: 'E_PAYLOAD_TOO_LARGE',
              message: `file exceeds ${String(maxBytes)} byte limit`,
              details: { sizeBytes: received, maxBytes, reason: 'exceeds_max_bytes' },
            },
          })
          return
        }
        hash.update(chunk)
        if (!ws.write(chunk)) {
          res.pause()
          ws.once('drain', () => { if (!settled) res.resume() })
        }
        emitProgress(false)
      })

      res.on('aborted', () => {
        finish({
          ok: false,
          error: {
            code: 'E_DOWNLOAD_INCOMPLETE',
            message: 'download connection was interrupted',
            details: { received, ...(total !== undefined ? { expected: total } : {}) },
          },
        })
      })

      res.on('error', (err) => {
        finish({ ok: false, error: { code: 'E_NETWORK', message: String(err?.message || 'download network error') } })
      })

      res.on('end', () => {
        if (settled) return
        if (!res.complete || (contentLength !== undefined && received !== contentLength)) {
          finish({
            ok: false,
            error: {
              code: 'E_DOWNLOAD_INCOMPLETE',
              message: 'downloaded file is incomplete',
              details: { received, ...(contentLength !== undefined ? { expected: contentLength } : {}) },
            },
          })
          return
        }
        const computedSha = hash.digest('hex')
        if (wantSha && computedSha !== wantSha) {
          finish({
            ok: false,
            error: {
              code: 'E_CHECKSUM_MISMATCH',
              message: 'downloaded file checksum verification failed',
              details: { expected: wantSha, actual: computedSha },
            },
          })
          return
        }
        const streamToClose = ws
        ws = null
        streamToClose.end(() => {
          if (settled) return
          try {
            const dest = pickUniquePath(downloadsDir, filename)
            fs.renameSync(tmpPath, dest)
            tmpPath = null
            onProgress?.({ id, received, total: received, percent: 100 })
            finish({
              ok: true,
              value: {
                path: dest,
                name: path.basename(dest),
                size: received,
                sha256: computedSha,
              },
            })
          } catch (err) {
            finish({ ok: false, error: { code: 'E_IO', message: String(err?.message || 'failed to save file') } })
          }
        })
      })
    })

    req.setTimeout(0)
    req.on('error', (err) => {
      finish({ ok: false, error: { code: 'E_NETWORK', message: String(err?.message || 'download request failed') } })
    })
  })
}

function registerDownloadIpc({ app, ipcMain, shell, trusted, getWindow, getAllowedOrigins }) {
  const activeCancels = new Map()
  const savedPaths = new Set()
  const recordSavedPath = (p) => {
    savedPaths.add(p)
    if (savedPaths.size > MAX_SAVED_PATHS) {
      const oldest = savedPaths.values().next().value
      if (oldest) savedPaths.delete(oldest)
    }
  }

  ipcMain.handle('aa:download:start', async (e, input) => {
    trusted(e)
    const id = typeof input?.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 80) : crypto.randomUUID()
    const rawUrl = typeof input?.url === 'string' ? input.url.trim() : ''
    const allowedOrigins = (getAllowedOrigins?.() || []).filter(Boolean)
    if (!isAllowedDownloadUrl(rawUrl, allowedOrigins)) {
      return { ok: false, error: { code: 'E_FORBIDDEN', message: 'download URL is not allowed' } }
    }
    const filename = sanitizeDownloadFilename(input?.filename)
    const downloadsDir = app.getPath('downloads')
    const expectedSize = typeof input?.expectedSize === 'number' && Number.isFinite(input.expectedSize) ? input.expectedSize : undefined
    const expectedSha256 = typeof input?.expectedSha256 === 'string' ? input.expectedSha256 : undefined

    const prevCancel = activeCancels.get(id)
    if (prevCancel) {
      activeCancels.delete(id)
      try { prevCancel() } catch { /* ignore */ }
    }
    let myCancel = null
    const res = await downloadFileToDir({
      id,
      url: rawUrl,
      filename,
      downloadsDir,
      expectedSize,
      expectedSha256,
      onProgress: (prog) => {
        const w = getWindow?.()
        if (w && !w.isDestroyed()) w.webContents.send('aa:download-progress', prog)
      },
      onRegisterCancel: (cancel) => {
        myCancel = cancel
        activeCancels.set(id, cancel)
      },
    })
    if (activeCancels.get(id) === myCancel) activeCancels.delete(id)
    if (res.ok && res.value?.path) recordSavedPath(res.value.path)
    return res
  })

  const isSavedRegularFile = (p) => {
    if (!savedPaths.has(p)) return false
    try { return fs.lstatSync(p).isFile() } catch { return false }
  }

  ipcMain.handle('aa:download:cancel', (e, id) => {
    trusted(e)
    const cancel = activeCancels.get(String(id || ''))
    if (cancel) {
      cancel()
      return { ok: true }
    }
    return { ok: false }
  })

  ipcMain.handle('aa:download:reveal', (e, savedPath) => {
    trusted(e)
    const p = String(savedPath || '')
    if (!isSavedRegularFile(p)) {
      return { ok: false, error: { code: 'E_FORBIDDEN', message: 'file is not a downloaded artifact' } }
    }
    shell.showItemInFolder(p)
    return { ok: true }
  })

  ipcMain.handle('aa:download:open', async (e, savedPath) => {
    trusted(e)
    const p = String(savedPath || '')
    if (!isSavedRegularFile(p)) {
      return { ok: false, error: { code: 'E_FORBIDDEN', message: 'file is not a downloaded artifact' } }
    }
    const errMsg = await shell.openPath(p)
    if (errMsg) return { ok: false, error: { code: 'E_IO', message: errMsg } }
    return { ok: true }
  })
}

module.exports = {
  MAX_DOWNLOAD_BYTES,
  sanitizeDownloadFilename,
  pickUniquePath,
  isAllowedDownloadUrl,
  downloadFileToDir,
  registerDownloadIpc,
}
