/**
 * Content-addressed binary attachment storage (`${AA_DATA_DIR}/attachments/<prefix>/<sha256>`). Own work.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, type ReadStream } from 'node:fs'
import { mkdir, open, rename, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ATTACHMENT_LIMITS,
  ATTACHMENT_RETENTION_LIMITS,
  ProtocolError,
  canonicalizeImageMime,
  sniffImageBytes,
  sniffNonImageSignature,
  type DeliverParams,
} from '@anywhereai/protocol'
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
  'image/x-icon',
  'image/jp2',
  'image/jxl',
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
  // Archives & installers (always served as attachment + nosniff + CSP: default-src 'none')
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/x-bzip2',
  'application/x-xz',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/x-apple-diskimage',
  'application/x-newton-compatible-pkg',
  'application/vnd.apple.installer+xml',
  'application/vnd.android.package-archive',
  'application/vnd.microsoft.portable-executable',
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-msi',
  'application/x-ole-storage',
  'application/vnd.debian.binary-package',
  'application/x-rpm',
  'application/x-redhat-package-manager',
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
  '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.bmp': 'image/bmp',
  '.dib': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.jp2': 'image/jp2',
  '.j2k': 'image/jp2',
  '.jxl': 'image/jxl',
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
  if (!base) return 'application/octet-stream'
  return canonicalizeImageMime(base) ?? base
}

/**
 * Reconcile declared attachment MIME/kind against leading binary magic bytes.
 * - Blocks active XSS markup (`text/html`, `image/svg+xml`) disguised under an image MIME type.
 * - Auto-corrects mismatched or generic MIME types when bytes match a known allowed raster image signature
 *   so downstream DeviceNodes and vision models never receive wrong `media_type` headers.
 */
export function reconcileAttachmentMagic(
  declaredMime: string,
  declaredKind: AttachmentKind,
  name: string,
  head: Uint8Array,
): { mediaType: string; kind: AttachmentKind } {
  const sniffed = sniffImageBytes(head)
  const nonImg = sniffed ? undefined : sniffNonImageSignature(head)
  if (declaredMime.startsWith('image/')) {
    if (sniffed?.mime === 'image/svg+xml' || nonImg === 'text/html') {
      const detected = sniffed?.mime ?? nonImg ?? 'text/html'
      throw new ProtocolError('E_VALIDATION', 'attachment content contains blocked active markup', {
        mime: detected,
        mediaType: detected,
        declaredMediaType: declaredMime,
        fileName: name,
        reason: 'blocked_mime',
      })
    }
  }
  if (sniffed && sniffed.mime !== 'image/svg+xml' && ALLOWED_ATTACHMENT_MIMES.has(sniffed.mime)) {
    const kind: AttachmentKind = declaredKind === 'paste' ? 'paste' : 'image'
    return { mediaType: sniffed.mime, kind }
  }
  return { mediaType: declaredMime, kind: declaredKind }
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

async function ensureBlobOnDisk(dest: string, data: Buffer): Promise<boolean> {
  let haveBlob = false
  try {
    const st = await stat(dest)
    haveBlob = st.isFile() && st.size === data.length
  } catch { /* write below */ }
  if (!haveBlob) {
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`
    try {
      await writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, dest)
      return true
    } catch (e) {
      await unlink(tmp).catch(() => undefined)
      throw e
    }
  }
  return false
}

/**
 * Safely unlink an unreferenced blob ONLY AFTER its DB delete has committed (or an insert rolled back),
 * serialized by both PostgreSQL advisory xact lock and in-process per-SHA mutex so concurrent saves
 * can never see a vanished blob.
 */
async function unlinkBlobIfUnreferenced(db: Db, rootDir: string, sha256: string): Promise<void> {
  await db.tx(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [ATTACHMENT_LOCK_NS, sha256])
    await withShaLock(sha256, async () => {
      const stillUsed = await tx.query(`SELECT 1 FROM attachments WHERE sha256=$1 LIMIT 1`, [sha256])
      if ((stillUsed.rowCount ?? 0) === 0) {
        await unlink(attachmentBlobPath(rootDir, sha256)).catch(() => undefined)
      }
    })
  })
}

export interface AttachmentRetentionStats {
  count: number
  totalBytes: number
  uniqueBlobs: number
  diskBytes: number
}

export interface AttachmentRetentionSettings {
  /** Days to retain Hub attachments before automatic cleanup; `null` means keep forever. */
  retentionDays: number | null
  updatedAt: number
  defaultDays: number
  minDays: number
  maxDays: number
  stats?: AttachmentRetentionStats
}

const MS_PER_DAY = 86_400_000

interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>
}

async function readRetentionRow(q: Queryable, lockShare = false): Promise<{ retention_days: number | null; updated_at: number }> {
  const sql = `SELECT retention_days, updated_at FROM attachment_settings WHERE id = 'default'${lockShare ? ' FOR SHARE' : ''}`
  const r = await q.query<{ retention_days: number | null; updated_at: string | number }>(sql)
  const row = r.rows[0]
  if (!row) {
    return { retention_days: ATTACHMENT_RETENTION_LIMITS.defaultDays, updated_at: 0 }
  }
  return {
    retention_days: row.retention_days === null ? null : Number(row.retention_days),
    updated_at: Number(row.updated_at ?? 0),
  }
}

export async function getAttachmentRetentionDays(db: Db): Promise<number | null> {
  return (await readRetentionRow(db, false)).retention_days
}

export async function getAttachmentSettings(
  db: Db,
  opts?: { includeStats?: boolean },
): Promise<AttachmentRetentionSettings> {
  const row = await readRetentionRow(db, false)
  let stats: AttachmentRetentionStats | undefined
  if (opts?.includeStats !== false) {
    const sr = await db.query<{ count: string; total_bytes: string; unique_blobs: string; disk_bytes: string }>(
      `SELECT
         COUNT(*)::bigint AS count,
         COALESCE(SUM(size_bytes), 0)::bigint AS total_bytes,
         COUNT(DISTINCT sha256)::bigint AS unique_blobs,
         COALESCE((SELECT SUM(b.size_bytes) FROM (SELECT DISTINCT ON (sha256) size_bytes FROM attachments) b), 0)::bigint AS disk_bytes
       FROM attachments`,
    )
    const s = sr.rows[0]
    stats = {
      count: Number(s?.count ?? 0),
      totalBytes: Number(s?.total_bytes ?? 0),
      uniqueBlobs: Number(s?.unique_blobs ?? 0),
      diskBytes: Number(s?.disk_bytes ?? 0),
    }
  }
  return {
    retentionDays: row.retention_days,
    updatedAt: row.updated_at,
    defaultDays: ATTACHMENT_RETENTION_LIMITS.defaultDays,
    minDays: ATTACHMENT_RETENTION_LIMITS.minDays,
    maxDays: ATTACHMENT_RETENTION_LIMITS.maxDays,
    ...(stats ? { stats } : {}),
  }
}

/**
 * Update the unified Hub attachment retention policy (`retentionDays = null` means keep forever),
 * immediately recalculate `expires_at` across all existing Hub attachments, and run an immediate
 * cleanup sweep when switching to a finite retention period.
 * Only Hub copies (`${dataDir}/attachments`) are ever deleted; original files on user devices are untouched.
 */
export async function updateAttachmentRetention(
  db: Db,
  dataDir: string,
  retentionDays: number | null,
  now = Date.now(),
): Promise<{ settings: AttachmentRetentionSettings; purged: number }> {
  if (
    retentionDays !== null &&
    (!Number.isInteger(retentionDays) ||
      retentionDays < ATTACHMENT_RETENTION_LIMITS.minDays ||
      retentionDays > ATTACHMENT_RETENTION_LIMITS.maxDays)
  ) {
    throw new ProtocolError(
      'E_VALIDATION',
      `retentionDays must be null (forever) or an integer between ${String(ATTACHMENT_RETENTION_LIMITS.minDays)} and ${String(ATTACHMENT_RETENTION_LIMITS.maxDays)}`,
      { retentionDays, minDays: ATTACHMENT_RETENTION_LIMITS.minDays, maxDays: ATTACHMENT_RETENTION_LIMITS.maxDays },
    )
  }

  await db.tx(async (tx) => {
    await tx.query(
      `INSERT INTO attachment_settings(id, retention_days, updated_at)
       VALUES ('default', $1, $2)
       ON CONFLICT (id) DO UPDATE SET retention_days = EXCLUDED.retention_days, updated_at = EXCLUDED.updated_at`,
      [retentionDays, now],
    )
    if (retentionDays === null) {
      await tx.query(`UPDATE attachments SET expires_at = NULL`)
    } else {
      await tx.query(`UPDATE attachments SET expires_at = created_at + ($1::bigint * $2::bigint)`, [retentionDays, MS_PER_DAY])
    }
  })

  const purged = retentionDays === null ? 0 : await purgeExpiredAttachments(db, dataDir, now)
  const settings = await getAttachmentSettings(db, { includeStats: true })
  return { settings, purged }
}

/**
 * Delete all Hub attachments that have exceeded the unified Hub retention period and unlink
 * any content-addressed blobs under `${dataDir}/attachments` that are no longer referenced.
 * When retention is set to keep forever (`retention_days IS NULL`), nothing is deleted.
 * Never touches user files on paired devices.
 */
export async function purgeExpiredAttachments(db: Db, dataDir: string, now = Date.now()): Promise<number> {
  const rootDir = join(dataDir, 'attachments')
  const { count, uniqueHashes } = await db.tx(async (tx) => {
    const policy = await readRetentionRow(tx, true)
    if (policy.retention_days === null) return { count: 0, uniqueHashes: [] as string[] }
    const cutoff = now - policy.retention_days * MS_PER_DAY
    const expired = (await tx.query<{ sha256: string; lock_key: number }>(
      `SELECT DISTINCT sha256, hashtext(sha256) AS lock_key FROM attachments
       WHERE created_at < $1 OR (expires_at IS NOT NULL AND expires_at < $2)
       ORDER BY lock_key, sha256`,
      [cutoff, now],
    )).rows
    if (expired.length === 0) return { count: 0, uniqueHashes: [] as string[] }
    const lockedShas = expired.map((r) => r.sha256)
    for (const sha256 of lockedShas) {
      await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [ATTACHMENT_LOCK_NS, sha256])
    }
    // Restrict DELETE strictly to the locked sha256 set so concurrently committed expired rows
    // are never deleted without holding their advisory lock.
    const del = await tx.query<{ sha256: string }>(
      `DELETE FROM attachments
       WHERE (created_at < $1 OR (expires_at IS NOT NULL AND expires_at < $2))
         AND sha256 = ANY($3::text[])
       RETURNING sha256`,
      [cutoff, now, lockedShas],
    )
    const deletedCount = del.rowCount ?? 0
    if (deletedCount === 0) return { count: 0, uniqueHashes: [] as string[] }
    return { count: deletedCount, uniqueHashes: [...new Set(del.rows.map((r) => r.sha256))].sort() }
  })

  // Unlink unreferenced blobs ONLY AFTER the DELETE transaction committed: a rolled-back tx
  // can never leave surviving DB rows pointing at already-deleted files on disk.
  for (const sha of uniqueHashes) {
    await unlinkBlobIfUnreferenced(db, rootDir, sha).catch(() => undefined)
  }
  return count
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

  async getSettings(opts?: { includeStats?: boolean }): Promise<AttachmentRetentionSettings> {
    return getAttachmentSettings(this.db, opts)
  }

  async updateRetention(retentionDays: number | null): Promise<{ settings: AttachmentRetentionSettings; purged: number }> {
    return updateAttachmentRetention(this.db, this.cfg.AA_DATA_DIR, retentionDays, this.now())
  }

  blobPath(sha256: string): string {
    return attachmentBlobPath(this.rootDir, sha256)
  }

  blobExists(sha256: string): boolean {
    return /^[0-9a-f]{64}$/.test(sha256) && existsSync(this.blobPath(sha256))
  }

  openReadStream(sha256: string, opts?: { start?: number; end?: number }): ReadStream {
    return createReadStream(this.blobPath(sha256), opts)
  }

  /**
   * Open the blob file descriptor eagerly BEFORE sending HTTP headers so concurrent GC unlinks
   * either surface as a clean 404 (`null`) or leave the opened fd readable for the full response.
   */
  async openReadStreamSafe(sha256: string, opts?: { start?: number; end?: number }): Promise<ReadStream | null> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null
    let fh: FileHandle
    try {
      fh = await open(this.blobPath(sha256), 'r')
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw e
    }
    try {
      return fh.createReadStream({ ...(opts ?? {}), autoClose: true })
    } catch (e) {
      await fh.close().catch(() => undefined)
      throw e
    }
  }

  private validateMeta(input: { name?: string | undefined; kind?: AttachmentKind | undefined; mediaType?: string | undefined }): {
    name: string
    mediaType: string
    kind: AttachmentKind
  } {
    const name = sanitizeAttachmentName(input.name)
    const mediaType = resolveAttachmentMime(input.mediaType, input.name)
    if (mediaType.length > 100) {
      throw new ProtocolError('E_VALIDATION', 'unsupported attachment media type', {
        mime: mediaType.slice(0, 100),
        mediaType: mediaType.slice(0, 100),
        fileName: name,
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
          fileName: name,
          reason: blocked ? 'blocked_mime' : 'unsupported_mime',
        },
      )
    }
    const kind: AttachmentKind = input.kind === 'paste'
      ? 'paste'
      : (mediaType.startsWith('image/') ? 'image' : (input.kind ?? 'file'))
    return { name, mediaType, kind }
  }

  /**
   * Stream raw attachment bytes directly to disk while computing SHA-256 and enforcing `ATTACHMENT_LIMITS.maxBytes`
   * without buffering up to 100 MiB in the Node heap.
   */
  async saveStream(input: {
    stream: AsyncIterable<Uint8Array>
    expectedBytes?: number | undefined
    name?: string | undefined
    kind?: AttachmentKind | undefined
    mediaType?: string | undefined
    sessionId?: string | undefined
    createdBy?: string | undefined
  }): Promise<SavedAttachment> {
    if (input.expectedBytes !== undefined && Number.isFinite(input.expectedBytes) && input.expectedBytes > ATTACHMENT_LIMITS.maxBytes) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`, {
        maxBytes: ATTACHMENT_LIMITS.maxBytes,
        sizeBytes: Math.floor(input.expectedBytes),
        reason: 'exceeds_max_bytes',
      })
    }
    const { name, mediaType: declaredMediaType, kind: declaredKind } = this.validateMeta(input)
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
    const tmpPath = join(this.rootDir, `.incoming-${randomBytes(8).toString('hex')}.tmp`)
    const hash = createHash('sha256')
    let sizeBytes = 0
    const headChunks: Buffer[] = []
    let headBytes = 0
    const MAX_SNIFF_HEAD = 4096
    let fh: FileHandle | null = null
    let tmpCreated = false
    const closeFh = async (): Promise<void> => {
      if (!fh) return
      const handle = fh
      fh = null
      await handle.close().catch(() => undefined)
    }
    try {
      for await (const rawChunk of input.stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        if (chunk.length === 0) continue
        sizeBytes += chunk.length
        if (sizeBytes > ATTACHMENT_LIMITS.maxBytes) {
          throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`, {
            maxBytes: ATTACHMENT_LIMITS.maxBytes,
            sizeBytes,
            fileName: name,
            reason: 'exceeds_max_bytes',
          })
        }
        if (headBytes < MAX_SNIFF_HEAD) {
          const take = chunk.subarray(0, Math.min(chunk.length, MAX_SNIFF_HEAD - headBytes))
          headChunks.push(take)
          headBytes += take.length
        }
        if (!fh) {
          fh = await open(tmpPath, 'wx', 0o600)
          tmpCreated = true
        }
        hash.update(chunk)
        let offset = 0
        while (offset < chunk.length) {
          const { bytesWritten } = await fh.write(chunk, offset, chunk.length - offset)
          if (bytesWritten <= 0) throw new Error('short write while streaming attachment')
          offset += bytesWritten
        }
      }
      await closeFh()
      if (sizeBytes === 0) {
        throw new ProtocolError('E_VALIDATION', 'empty attachment body is not allowed', { fileName: name, reason: 'empty_body' })
      }
      const headBuf = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks)
      const { mediaType, kind } = reconcileAttachmentMagic(declaredMediaType, declaredKind, name, headBuf)
      const sha256 = hash.digest('hex')
      const dest = this.blobPath(sha256)
      const id = newId('att')
      const now = this.now()
      let tmpConsumed = false

      try {
        await this.db.tx(async (tx) => {
          const policy = await readRetentionRow(tx, true)
          const expiresAt = policy.retention_days === null ? null : now + policy.retention_days * MS_PER_DAY
          await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [ATTACHMENT_LOCK_NS, sha256])
          await withShaLock(sha256, async () => {
            let haveBlob = false
            try {
              const st = await stat(dest)
              haveBlob = st.isFile() && st.size === sizeBytes
            } catch { /* move temp blob into place below */ }
            if (!haveBlob) {
              await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
              await rename(tmpPath, dest)
              tmpConsumed = true
            }

            let boundSessionId: string | null = null
            if (input.sessionId) {
              const s = await tx.query(`SELECT 1 FROM sessions WHERE id=$1`, [input.sessionId])
              if ((s.rowCount ?? 0) > 0) boundSessionId = input.sessionId
            }

            await tx.query(
              `INSERT INTO attachments(id, sha256, name, kind, media_type, size_bytes, session_id, created_by, created_at, expires_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
              [id, sha256, name, kind, mediaType, sizeBytes, boundSessionId, input.createdBy ?? null, now, expiresAt],
            )
          })
        })
      } catch (txErr) {
        if (tmpConsumed) {
          await unlinkBlobIfUnreferenced(this.db, this.rootDir, sha256).catch(() => undefined)
        }
        throw txErr
      }

      if (tmpCreated && !tmpConsumed) {
        await unlink(tmpPath).catch(() => undefined)
      }
      return {
        id,
        name,
        kind,
        mediaType,
        size: sizeBytes,
        sha256,
        ref: `/api/v1/attachments/${id}`,
      }
    } catch (e) {
      await closeFh()
      if (tmpCreated) await unlink(tmpPath).catch(() => undefined)
      throw e
    }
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
      throw new ProtocolError('E_VALIDATION', 'empty attachment body is not allowed', {
        fileName: sanitizeAttachmentName(input.name),
        reason: 'empty_body',
      })
    }
    if (input.data.length > ATTACHMENT_LIMITS.maxBytes) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`, {
        maxBytes: ATTACHMENT_LIMITS.maxBytes,
        sizeBytes: input.data.length,
        fileName: sanitizeAttachmentName(input.name),
        reason: 'exceeds_max_bytes',
      })
    }
    const { name, mediaType: declaredMediaType, kind: declaredKind } = this.validateMeta(input)
    const { mediaType, kind } = reconcileAttachmentMagic(declaredMediaType, declaredKind, name, input.data.subarray(0, 4096))
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    const dest = this.blobPath(sha256)
    const id = newId('att')
    const now = this.now()

    let wroteBlob = false
    try {
      await this.db.tx(async (tx) => {
        const policy = await readRetentionRow(tx, true)
        const expiresAt = policy.retention_days === null ? null : now + policy.retention_days * MS_PER_DAY
        await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [ATTACHMENT_LOCK_NS, sha256])
        await withShaLock(sha256, async () => {
          if (await ensureBlobOnDisk(dest, input.data)) wroteBlob = true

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
            if (await ensureBlobOnDisk(dest, input.data)) wroteBlob = true
          }
        })
      })
    } catch (txErr) {
      if (wroteBlob) {
        await unlinkBlobIfUnreferenced(this.db, this.rootDir, sha256).catch(() => undefined)
      }
      throw txErr
    }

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

  /**
   * Verify referenced attachments exist on disk and associate them with `sessionId`.
   * Does NOT exempt them from the unified Hub attachment retention policy.
   */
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

    const uniqueIds = [...new Set(ids)].sort()
    await this.db.tx(async (tx) => {
      // Lock attachment rows in canonical id order so concurrent purgeExpiredAttachments cannot delete
      // an attachment between existence check and pin update, and concurrent verifyAndPin calls never deadlock.
      const rows = (await tx.query<{ id: string; sha256: string }>(
        `SELECT id, sha256 FROM attachments WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [uniqueIds],
      )).rows
      const byId = new Map(rows.map((r) => [r.id, r.sha256]))
      for (const id of uniqueIds) {
        const sha = byId.get(id)
        if (!sha || !this.blobExists(sha)) {
          throw new ProtocolError('E_NOT_FOUND', 'referenced attachment not found', { id, reason: 'attachment_not_found' })
        }
      }

      const upd = await tx.query(
        `UPDATE attachments SET session_id = COALESCE(session_id, $2) WHERE id = ANY($1::text[])`,
        [uniqueIds, sessionId],
      )
      if ((upd.rowCount ?? 0) !== uniqueIds.length) {
        throw new ProtocolError('E_NOT_FOUND', 'referenced attachment not found', { reason: 'attachment_not_found' })
      }
    })
  }
}
