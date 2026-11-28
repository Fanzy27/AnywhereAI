/**
 * Device-side attachment cache: downloads Hub-hosted attachment blobs using the device token into an
 * isolated `${AA_HOME}/attachments/<sessionId>/` directory and prepares `LocalAttachment[]` for adapters. Own work.
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { ATTACHMENT_LIMITS, ProtocolError, type InputAttachment } from '@anywhereai/protocol'
import type { LocalAttachment } from './adapters/types.ts'

const MAX_BASE64_IMAGE_BYTES = 5 * 1024 * 1024
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10_000
const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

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

  constructor(opts: {
    rootDir: string
    hubUrl: string
    getToken: () => string | undefined
    maxBytes?: number
    timeoutMs?: number
  }) {
    this.rootDir = resolve(opts.rootDir)
    this.hubBaseUrl = hubHttpBaseUrl(opts.hubUrl)
    this.getToken = opts.getToken
    this.maxBytes = opts.maxBytes ?? ATTACHMENT_LIMITS.maxBytes
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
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
    if (ref.startsWith('/api/v1/attachments/')) {
      return `${this.hubBaseUrl}${ref}`
    }
    let parsed: URL
    try {
      parsed = new URL(ref)
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid attachment ref')
    }
    const base = new URL(this.hubBaseUrl)
    if (parsed.origin !== base.origin || !parsed.pathname.startsWith('/api/v1/attachments/')) {
      throw new ProtocolError('E_VALIDATION', 'attachment ref must target the connected hub')
    }
    return parsed.toString()
  }

  async prepare(sessionId: string, attachments?: readonly InputAttachment[]): Promise<LocalAttachment[]> {
    if (!attachments || attachments.length === 0) return []
    const out: LocalAttachment[] = []
    for (const att of attachments) {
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

      if (existsSync(dest)) {
        try {
          const st = await stat(dest)
          if (st.isFile() && st.size <= this.maxBytes && (att.size === undefined || st.size === att.size)) {
            if (isRasterImage(att) && st.size <= MAX_BASE64_IMAGE_BYTES) {
              data = await readFile(dest)
            }
          }
        } catch {
          data = undefined
        }
      }

      if (!existsSync(dest) || (att.size !== undefined && (await stat(dest).catch(() => undefined))?.size !== att.size)) {
        const url = this.resolveRefUrl(att.ref)
        const token = this.getToken()
        const res = await fetch(url, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(this.timeoutMs),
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
        data = await this.readBounded(res, att.id)
        await mkdir(join(dest, '..'), { recursive: true })
        const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`
        try {
          await writeFile(tmp, data, { mode: 0o600 })
          await rename(tmp, dest)
        } catch (e) {
          await unlink(tmp).catch(() => undefined)
          throw e
        }
      }

      const sizeBytes = att.size ?? data?.length ?? (await stat(dest)).size
      let base64Image: string | undefined
      if (isRasterImage(att) && sizeBytes <= MAX_BASE64_IMAGE_BYTES) {
        data ??= await readFile(dest)
        base64Image = data.toString('base64')
      }

      out.push({
        id: att.id,
        name: att.name,
        kind: att.kind,
        ...(att.mediaType !== undefined ? { mediaType: att.mediaType } : {}),
        size: sizeBytes,
        ref: att.ref,
        localPath: dest,
        ...(base64Image !== undefined ? { base64Image } : {}),
      })
    }
    return out
  }

  private async readBounded(res: Response, id: string): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0)
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const b = Buffer.from(chunk)
      total += b.length
      if (total > this.maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'attachment exceeds maximum allowed size', { id })
      }
      chunks.push(b)
    }
    return Buffer.concat(chunks, total)
  }
}
