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

export const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/xml',
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'application/octet-stream',
])

export const SAFE_INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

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
      throw new ProtocolError('E_VALIDATION', 'empty attachment body is not allowed')
    }
    if (input.data.length > ATTACHMENT_LIMITS.maxBytes) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`)
    }
    const mediaType = normalizeMime(input.mediaType)
    if (!ALLOWED_ATTACHMENT_MIMES.has(mediaType)) {
      throw new ProtocolError('E_VALIDATION', 'unsupported attachment media type', { mediaType })
    }
    const kind: AttachmentKind = input.kind ?? (mediaType.startsWith('image/') ? 'image' : 'file')
    const name = sanitizeAttachmentName(input.name)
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
