/**
 * Device-side attachment cache: downloads Hub-hosted attachment blobs using the device token into an
 * isolated `${AA_HOME}/attachments/<sessionId>/` directory and prepares `LocalAttachment[]` for adapters. Own work.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { ATTACHMENT_LIMITS, ProtocolError, type InputAttachment } from '@anywhereai/protocol'
import type { LocalAttachment } from './adapters/types.ts'

const execFileAsync = promisify(execFile)
const MAX_BASE64_IMAGE_BYTES = ATTACHMENT_LIMITS.maxImageBytes
const COMPRESS_TARGET_IMAGE_BYTES = 5 * 1024 * 1024
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000
const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export interface RemoteAttachmentStager {
  stage(opts: { sessionId: string; attachmentId: string; fileName: string; data: Buffer }): Promise<string>
  cleanupSession?(sessionId: string): Promise<void>
}

function isGifBytes(data: Buffer): boolean {
  if (data.length < 6) return false
  const hdr = data.subarray(0, 6).toString('ascii')
  return hdr === 'GIF87a' || hdr === 'GIF89a'
}

export async function maybeCompressRasterImage(
  filePath: string,
  data: Buffer,
  mediaType?: string,
): Promise<{ data: Buffer; mediaType?: string }> {
  const mt = mediaType?.toLowerCase()
  if (data.length <= COMPRESS_TARGET_IMAGE_BYTES || mt === 'image/gif' || isGifBytes(data)) {
    return { data, ...(mediaType !== undefined ? { mediaType } : {}) }
  }
  const tmpOut = `${filePath}.cmp-${randomBytes(6).toString('hex')}.jpg`
  try {
    if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
      await execFileAsync('/usr/bin/sips', ['-Z', '2048', '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', filePath, '--out', tmpOut], { timeout: 5_000 })
    } else {
      let ok = false
      try {
        await execFileAsync('magick', [filePath, '-resize', '2048x2048>', '-quality', '82', tmpOut], { timeout: 5_000 })
        ok = true
      } catch { /* fallback to ffmpeg */ }
      if (!ok) {
        await execFileAsync('ffmpeg', ['-y', '-i', filePath, '-vf', "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease", '-q:v', '4', tmpOut], { timeout: 5_000 })
      }
    }
    if (existsSync(tmpOut)) {
      const compressed = await readFile(tmpOut)
      if (compressed.length > 0 && compressed.length < data.length) {
        return { data: compressed, mediaType: 'image/jpeg' }
      }
    }
  } catch {
    // Best-effort: keep original raster bytes if local compression tools are unavailable or fail
  } finally {
    await unlink(tmpOut).catch(() => undefined)
  }
  return { data, ...(mediaType !== undefined ? { mediaType } : {}) }
}

export type WireAttachment = {
  id: string
  name: string
  kind: 'image' | 'file' | 'paste'
  mediaType?: string
  size?: number
  ref?: string
}

export function stripLocalAttachments(atts?: readonly LocalAttachment[]): WireAttachment[] | undefined {
  if (!atts || atts.length === 0) return undefined
  return atts.map((a) => ({
    id: a.id,
    name: a.name,
    kind: a.kind,
    ...(a.mediaType !== undefined ? { mediaType: a.mediaType } : {}),
    ...(a.size !== undefined ? { size: a.size } : {}),
    ...(a.ref !== undefined ? { ref: a.ref } : {}),
  }))
}

export function hubHttpBaseUrl(hubUrl: string): string {
  const u = new URL(hubUrl)
  if (u.protocol === 'ws:') u.protocol = 'http:'
  else if (u.protocol === 'wss:') u.protocol = 'https:'
  const stripped = u.pathname.replace(/\/api\/v1\/link\/?$/i, '').replace(/\/+$/, '')
  return `${u.origin}${stripped}`
}

export function sanitizeSegment(raw: string, maxLen: number, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, maxLen)
  return cleaned || fallback
}

function isRasterImage(att: Pick<InputAttachment, 'kind' | 'mediaType'>): boolean {
  if (att.mediaType && RASTER_IMAGE_MIMES.has(att.mediaType.toLowerCase())) return true
  return att.kind === 'image' && att.mediaType === undefined
}

export class AttachmentCache {
  readonly rootDir: string
  readonly hubBaseUrl: string
  private readonly getToken: () => string | undefined
  private readonly maxBytes: number
  private readonly timeoutMs: number
  private readonly remoteStager: RemoteAttachmentStager | undefined

  constructor(opts: {
    rootDir: string
    hubUrl: string
    getToken: () => string | undefined
    maxBytes?: number
    timeoutMs?: number
    remoteStager?: RemoteAttachmentStager
  }) {
    this.rootDir = resolve(opts.rootDir)
    this.hubBaseUrl = hubHttpBaseUrl(opts.hubUrl)
    this.getToken = opts.getToken
    this.maxBytes = opts.maxBytes ?? ATTACHMENT_LIMITS.maxBytes
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
    this.remoteStager = opts.remoteStager
  }

  private resolveSafePath(sessionId: string, attId: string, fileName: string): string {
    const safeSession = sanitizeSegment(sessionId, 80, 'session')
    const safeId = sanitizeSegment(attId, 80, 'att')
    const safeName = sanitizeSegment(fileName, 120, 'file')
    const dest = resolve(join(this.rootDir, safeSession, `${safeId}_${safeName}`))
    if (!dest.startsWith(this.rootDir + sep)) {
      throw new ProtocolError('E_FORBIDDEN', 'attachment cache path escapes root directory')
    }
    return dest
  }

  private resolveRefUrl(ref: string): string {
    if (!ref || /[\u0000-\u001f\u007f\\]/.test(ref)) {
      throw new ProtocolError('E_VALIDATION', 'invalid attachment ref')
    }
    const base = new URL(this.hubBaseUrl)
    let parsed: URL
    try {
      parsed = ref.startsWith('/') ? new URL(ref, base) : new URL(ref)
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid attachment ref')
    }
    if (parsed.origin !== base.origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new ProtocolError('E_VALIDATION', 'attachment ref must target the connected hub')
    }
    const rawPath = ref.startsWith('/') ? (ref.split(/[?#]/, 1)[0] ?? '') : parsed.pathname
    for (const seg of [...rawPath.split('/'), ...parsed.pathname.split('/')]) {
      let decoded: string
      try {
        decoded = decodeURIComponent(seg)
      } catch {
        throw new ProtocolError('E_VALIDATION', 'invalid attachment ref encoding')
      }
      if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\')) {
        throw new ProtocolError('E_VALIDATION', 'attachment ref must not contain path traversal')
      }
    }
    const basePrefix = base.pathname.replace(/\/+$/, '')
    const expectedPrefix = `${basePrefix}/api/v1/attachments/`
    if (!parsed.pathname.startsWith(expectedPrefix) && !parsed.pathname.startsWith('/api/v1/attachments/')) {
      throw new ProtocolError('E_VALIDATION', 'attachment ref must target the connected hub')
    }
    return parsed.toString()
  }

  async prepare(
    sessionId: string,
    attachments?: readonly InputAttachment[],
    opts?: { signal?: AbortSignal },
  ): Promise<LocalAttachment[]> {
    if (!attachments || attachments.length === 0) return []
    const out: LocalAttachment[] = []
    for (const att of attachments) {
      if (opts?.signal?.aborted) {
        throw new ProtocolError('E_CONFLICT', 'attachment download cancelled', { id: att.id })
      }
      if (!att.ref) {
        out.push({
          id: att.id,
          name: att.name,
          kind: att.kind,
          ...(att.mediaType !== undefined ? { mediaType: att.mediaType } : {}),
          ...(att.size !== undefined ? { size: att.size } : {}),
          localPath: '',
        })
        continue
      }

      const dest = this.resolveSafePath(sessionId, att.id, att.name)
      let data: Buffer | undefined
      let cacheValid = false
      let cachedSize: number | undefined

      if (existsSync(dest)) {
        try {
          const st = await stat(dest)
          if (st.isFile() && st.size <= this.maxBytes && (att.size === undefined || st.size === att.size)) {
            cacheValid = true
            cachedSize = st.size
            if ((isRasterImage(att) && st.size <= MAX_BASE64_IMAGE_BYTES) || this.remoteStager !== undefined) {
              data = await readFile(dest)
            }
          }
        } catch {
          cacheValid = false
          data = undefined
        }
      }

      if (!cacheValid) {
        const url = this.resolveRefUrl(att.ref)
        const token = this.getToken()
        const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
        const signal = opts?.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal
        const res = await fetch(url, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          redirect: 'error',
          signal,
        })
        if (!res.ok) {
          throw new ProtocolError('E_NOT_FOUND', `failed to download attachment (${res.status})`, { id: att.id })
        }
        const cl = res.headers.get('content-length')
        if (cl !== null) {
          const expected = Number(cl)
          if (Number.isFinite(expected) && expected > this.maxBytes) {
            throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'attachment exceeds maximum allowed size', { id: att.id })
          }
        }
        await mkdir(join(dest, '..'), { recursive: true })
        const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`
        try {
          cachedSize = await this.streamToFile(res, tmp, att.id, signal)
          await rename(tmp, dest)
        } catch (e) {
          await unlink(tmp).catch(() => undefined)
          throw e
        }
      }

      const actualSize = cachedSize ?? (await stat(dest)).size
      if (actualSize > this.maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'attachment exceeds maximum allowed size', { id: att.id })
      }
      const sizeBytes = actualSize
      let effectiveData = data
      let effectiveMediaType = att.mediaType
      let base64Image: string | undefined
      if (isRasterImage(att) && sizeBytes <= MAX_BASE64_IMAGE_BYTES) {
        effectiveData ??= await readFile(dest)
        const compressed = await maybeCompressRasterImage(dest, effectiveData, effectiveMediaType)
        effectiveData = compressed.data
        effectiveMediaType = compressed.mediaType ?? effectiveMediaType
        if (effectiveData.length <= MAX_BASE64_IMAGE_BYTES) {
          base64Image = effectiveData.toString('base64')
        }
      }

      let localPath = dest
      if (this.remoteStager !== undefined) {
        effectiveData ??= await readFile(dest)
        localPath = await this.remoteStager.stage({
          sessionId,
          attachmentId: att.id,
          fileName: att.name,
          data: effectiveData,
        })
      }

      out.push({
        id: att.id,
        name: att.name,
        kind: att.kind,
        ...(effectiveMediaType !== undefined ? { mediaType: effectiveMediaType } : {}),
        size: sizeBytes,
        ref: att.ref,
        localPath,
        ...(base64Image !== undefined ? { base64Image } : {}),
      })
    }
    return out
  }

  async cleanupSession(sessionId: string): Promise<void> {
    const safeSession = sanitizeSegment(sessionId, 80, 'session')
    const sessionDir = resolve(join(this.rootDir, safeSession))
    if (sessionDir.startsWith(this.rootDir + sep)) {
      await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined)
    }
    await this.remoteStager?.cleanupSession?.(sessionId)
  }

  private async streamToFile(res: Response, tmpPath: string, id: string, signal?: AbortSignal): Promise<number> {
    const ws = createWriteStream(tmpPath, { mode: 0o600 })
    let closed = false
    let streamErr: Error | undefined
    ws.on('error', (err) => {
      streamErr = err
    })
    const destroyWs = async (): Promise<void> => {
      if (closed) return
      closed = true
      if (!ws.closed) {
        const closedPromise = once(ws, 'close').catch(() => undefined)
        try { ws.destroy() } catch { /* ignore */ }
        await closedPromise
      }
    }
    try {
      let total = 0
      if (res.body) {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (signal?.aborted) {
            await destroyWs()
            throw (signal.reason instanceof Error ? signal.reason : new Error('attachment download aborted'))
          }
          if (streamErr) throw streamErr
          const b = Buffer.from(chunk)
          total += b.length
          if (total > this.maxBytes) {
            await destroyWs()
            throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'attachment exceeds maximum allowed size', { id })
          }
          if (!ws.write(b)) await once(ws, 'drain')
        }
      }
      if (signal?.aborted) {
        await destroyWs()
        throw (signal.reason instanceof Error ? signal.reason : new Error('attachment download aborted'))
      }
      if (streamErr) throw streamErr
      closed = true
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject)
        ws.end(() => resolve())
      })
      return total
    } catch (e) {
      await destroyWs()
      throw e
    }
  }
}
