/**
 * Content-addressed binary attachment storage (`${AA_DATA_DIR}/attachments/<prefix>/<sha256>`). Own work.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, type ReadStream } from 'node:fs'
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ATTACHMENT_LIMITS, ProtocolError, type DeliverParams } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import { newId } from '../util/ids.ts'

export const BLOCKED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/xsl',
  'application/xslt+xml',
  'application/mathml+xml',
])

export const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set([
  // Images (only SAFE_INLINE_IMAGE_MIMES below are served inline; all others download as attachment)
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'image/bmp',
  'image/tiff',
  // Documents & structured text / source code / config
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/x-ndjson',
  'application/ld+json',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/typescript',
  'application/typescript',
  'text/x-typescript',
  'text/tsx',
  'text/jsx',
  'text/x-python',
  'application/x-python-code',
  'text/x-python-script',
  'text/css',
  'text/yaml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'text/x-toml',
  'application/sql',
  'text/x-sql',
  'application/x-sh',
  'text/x-shellscript',
  'text/x-c',
  'text/x-c++',
  'text/x-java-source',
  'text/x-go',
  'text/x-rust',
  'text/x-ruby',
  'text/x-php',
  'text/x-diff',
  'text/x-patch',
  'application/rtf',
  'text/rtf',
  // Archives
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  // Office documents
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  // Audio
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/aac',
  'audio/flac',
  'audio/x-m4a',
  'audio/mp3',
  'audio/x-wav',
  // Generic binary fallback (always served as attachment + nosniff + CSP)
  'application/octet-stream',
])

export const SAFE_INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
])

/**
 * Extension fallback when browsers omit Content-Type or send `application/octet-stream`.
 * Security: NEVER map `.html`, `.htm`, `.xhtml`, or `.svg` here.
 */
const EXTENSION_MIME_FALLBACK: Readonly<Record<string, string>> = {
  '.ts': 'text/typescript',
  '.mts': 'text/typescript',
  '.cts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/jsx',
  '.py': 'text/x-python',
  '.pyw': 'text/x-python',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.md': 'text/markdown',
  '.mdx': 'text/markdown',
  '.json': 'application/json',
  '.ndjson': 'application/x-ndjson',
  '.jsonl': 'application/x-ndjson',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.ini': 'text/plain',
  '.env': 'text/plain',
  '.conf': 'text/plain',
  '.cfg': 'text/plain',
  '.css': 'text/css',
  '.sql': 'application/sql',
  '.sh': 'application/x-sh',
  '.bash': 'application/x-sh',
  '.zsh': 'application/x-sh',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cc': 'text/x-c++',
  '.cpp': 'text/x-c++',
  '.cxx': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.java': 'text/x-java-source',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.rb': 'text/x-ruby',
  '.php': 'text/x-php',
  '.diff': 'text/x-diff',
  '.patch': 'text/x-diff',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.gzip': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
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
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/x-m4a',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
}

function fileExtensionOf(fileName: string | undefined): string {
  if (!fileName) return ''
  const cleaned = sanitizeAttachmentName(fileName)
  const slash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned
  if (!base) return ''
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot).toLowerCase() : ''
}

export function resolveAttachmentMime(rawMediaType: string | undefined, fileName: string | undefined): string {
  const normalized = normalizeMime(rawMediaType)
  // Always check blocked XSS-capable MIME types first, regardless of filename.
  if (BLOCKED_ATTACHMENT_MIMES.has(normalized)) return normalized

  const ext = fileExtensionOf(fileName)
  // Browsers frequently misclassify TypeScript (.ts/.tsx/.mts/.cts) as MPEG-2 transport stream (`video/mp2t`).
  if (normalized === 'video/mp2t') {
    if (ext === '.tsx') return 'text/tsx'
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'text/typescript'
  }
  if (!rawMediaType || rawMediaType.trim() === '' || normalized === 'application/octet-stream') {
    const mapped = ext ? EXTENSION_MIME_FALLBACK[ext] : undefined
    if (mapped) return mapped
  }
  return normalized
}

export type AttachmentKind = 'image' | 'file' | 'paste'

export interface AttachmentRow {
  id: string
  sha256: string
  name: string
  kind: AttachmentKind
  media_type: string
  size_bytes: number
  session_id: string | null
  created_by: string | null
  created_at: number
  expires_at: number | null
}

export interface SavedAttachment {
  id: string
  name: string
  kind: AttachmentKind
  mediaType: string
  size: number
  sha256: string
  ref: string
}

const REF_RE = /^\/api\/v1\/attachments\/([A-Za-z0-9_-]+)$/

export function normalizeMime(raw: string | undefined): string {
  const base = (raw ?? 'application/octet-stream').split(';')[0]?.trim().toLowerCase() ?? ''
  return base || 'application/octet-stream'
}

export function sanitizeAttachmentName(raw: string | undefined): string {
  const cleaned = (raw ?? 'attachment').replace(/[\r\n\x00-\x1f\x7f]/g, '').trim()
  return (cleaned || 'attachment').slice(0, 500)
}

export function attachmentBlobPath(rootDir: string, sha256: string): string {
  return join(rootDir, sha256.slice(0, 2), sha256)
}

const ATTACHMENT_LOCK_NS = 727_009
const shaQueues = new Map<string, Promise<unknown>>()

function withShaLock<T>(sha256: string, fn: () => Promise<T>): Promise<T> {
  const prev = shaQueues.get(sha256) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(fn)
  const settled = run.then(() => undefined, () => undefined)
  shaQueues.set(sha256, settled)
  void settled.finally(() => {
    if (shaQueues.get(sha256) === settled) shaQueues.delete(sha256)
  })
  return run
}

async function ensureBlobOnDisk(dest: string, data: Buffer): Promise<void> {
  let haveBlob = false
  try {
    const st = await stat(dest)
    haveBlob = st.isFile() && st.size === data.length
  } catch { /* write below */ }
  if (!haveBlob) {
    await mkdir(dirname(dest), { recursive: true })
    const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`
    try {
      await writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, dest)
    } catch (e) {
      await unlink(tmp).catch(() => undefined)
      throw e
    }
  }
}

export async function purgeExpiredAttachments(db: Db, dataDir: string, now = Date.now()): Promise<number> {
  const rootDir = join(dataDir, 'attachments')
  return db.tx(async (tx) => {
    const expired = (await tx.query<{ sha256: string }>(
      `SELECT DISTINCT sha256 FROM attachments WHERE expires_at IS NOT NULL AND expires_at < $1 ORDER BY sha256`,
      [now],
    )).rows
    if (expired.length === 0) return 0
    for (const { sha256 } of expired) {
      await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [ATTACHMENT_LOCK_NS, sha256])
    }
    const del = await tx.query<{ sha256: string }>(
      `DELETE FROM attachments WHERE expires_at IS NOT NULL AND expires_at < $1 RETURNING sha256`,
      [now],
    )
    const count = del.rowCount ?? 0
    if (count === 0) return 0
    const uniqueHashes = [...new Set(del.rows.map((r) => r.sha256))].sort()
    for (const sha of uniqueHashes) {
      await withShaLock(sha, async () => {
        const stillUsed = await tx.query(`SELECT 1 FROM attachments WHERE sha256=$1 LIMIT 1`, [sha])
        if ((stillUsed.rowCount ?? 0) === 0) {
          await unlink(attachmentBlobPath(rootDir, sha)).catch(() => undefined)
        }
      })
    }
    return count
  })
}

export class AttachmentStore {
  private readonly db: Db
  private readonly cfg: Config
  private readonly now: () => number
  readonly rootDir: string

  constructor(opts: { db: Db; cfg: Config; now?: () => number }) {
    this.db = opts.db
    this.cfg = opts.cfg
    this.now = opts.now ?? Date.now
    this.rootDir = join(opts.cfg.AA_DATA_DIR, 'attachments')
  }

  blobPath(sha256: string): string {
    return attachmentBlobPath(this.rootDir, sha256)
  }

  blobExists(sha256: string): boolean {
    return /^[0-9a-f]{64}$/.test(sha256) && existsSync(this.blobPath(sha256))
  }

  openReadStream(sha256: string): ReadStream {
    return createReadStream(this.blobPath(sha256))
  }

  async save(input: {
    data: Buffer
    name?: string | undefined
    kind?: AttachmentKind | undefined
    mediaType?: string | undefined
    sessionId?: string | undefined
    createdBy?: string | undefined
  }): Promise<SavedAttachment> {
    if (input.data.length === 0) {
      throw new ProtocolError('E_VALIDATION', 'empty attachment body is not allowed', { reason: 'empty_body' })
    }
    if (input.data.length > ATTACHMENT_LIMITS.maxBytes) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`, {
        maxBytes: ATTACHMENT_LIMITS.maxBytes,
        sizeBytes: input.data.length,
        reason: 'exceeds_max_bytes',
      })
    }
    const name = sanitizeAttachmentName(input.name)
    const mediaType = resolveAttachmentMime(input.mediaType, input.name)
    if (mediaType.length > 100) {
      throw new ProtocolError('E_VALIDATION', 'unsupported attachment media type', {
        mime: mediaType.slice(0, 100),
        mediaType: mediaType.slice(0, 100),
        reason: 'mime_too_long',
      })
    }
    const blocked = BLOCKED_ATTACHMENT_MIMES.has(mediaType)
    if (blocked || !ALLOWED_ATTACHMENT_MIMES.has(mediaType)) {
      throw new ProtocolError(
        'E_VALIDATION',
        blocked ? 'attachment media type is blocked for security' : 'unsupported attachment media type',
        {
          mime: mediaType,
          mediaType,
          reason: blocked ? 'blocked_mime' : 'unsupported_mime',
        },
      )
    }
    const kind: AttachmentKind = input.kind === 'paste'
      ? 'paste'
      : (mediaType.startsWith('image/') ? 'image' : (input.kind ?? 'file'))
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    const dest = this.blobPath(sha256)
    const id = newId('att')
    const now = this.now()
    const expiresAt = now + this.cfg.AA_RAW_RETENTION_DAYS * 86_400_000

    await this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [ATTACHMENT_LOCK_NS, sha256])
      await withShaLock(sha256, async () => {
        await ensureBlobOnDisk(dest, input.data)

        let boundSessionId: string | null = null
        if (input.sessionId) {
          const s = await tx.query(`SELECT 1 FROM sessions WHERE id=$1`, [input.sessionId])
          if ((s.rowCount ?? 0) > 0) boundSessionId = input.sessionId
        }

        await tx.query(
          `INSERT INTO attachments(id, sha256, name, kind, media_type, size_bytes, session_id, created_by, created_at, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [id, sha256, name, kind, mediaType, input.data.length, boundSessionId, input.createdBy ?? null, now, expiresAt],
        )

        if (!this.blobExists(sha256)) {
          await ensureBlobOnDisk(dest, input.data)
        }
      })
    })

    return {
      id,
      name,
      kind,
      mediaType,
      size: input.data.length,
      sha256,
      ref: `/api/v1/attachments/${id}`,
    }
  }

  async get(id: string): Promise<AttachmentRow | undefined> {
    const r = await this.db.query<AttachmentRow>(`SELECT * FROM attachments WHERE id=$1`, [id])
    return r.rows[0]
  }

  async verifyAndPin(sessionId: string, attachments: NonNullable<DeliverParams['attachments']>): Promise<void> {
    const ids: string[] = []
    for (const att of attachments) {
      if (att.ref === undefined) continue
      const m = REF_RE.exec(att.ref)
      if (!m) {
        throw new ProtocolError('E_VALIDATION', 'invalid attachment ref', { id: att.id, ref: att.ref })
      }
      ids.push(m[1]!)
    }
    if (ids.length === 0) return

    const uniqueIds = [...new Set(ids)]
    const rows = (await this.db.query<{ id: string; sha256: string }>(
      `SELECT id, sha256 FROM attachments WHERE id = ANY($1::text[])`,
      [uniqueIds],
    )).rows
    const byId = new Map(rows.map((r) => [r.id, r.sha256]))
    for (const id of uniqueIds) {
      const sha = byId.get(id)
      if (!sha || !this.blobExists(sha)) {
        throw new ProtocolError('E_NOT_FOUND', 'referenced attachment not found', { id })
      }
    }

    await this.db.query(
      `UPDATE attachments SET expires_at = NULL, session_id = COALESCE(session_id, $2) WHERE id = ANY($1::text[])`,
      [uniqueIds, sessionId],
    )
  }
}
