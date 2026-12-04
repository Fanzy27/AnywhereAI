/**
 * Encapsulated Fastify plugin for binary attachment upload (`POST /api/v1/attachments`) and authenticated
 * content-addressed retrieval (`GET /api/v1/attachments/:id`). Own work.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { Id, ProtocolError, ATTACHMENT_LIMITS, httpStatusOf, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Principal } from '../auth/service.ts'
import { AttachmentStore, SAFE_INLINE_IMAGE_MIMES, type AttachmentKind } from './store.ts'

const KindSchema = z.enum(['image', 'file', 'paste'])
const IdParam = z.object({ id: Id })
const GetQuery = z.object({
  download: z.enum(['0', '1', 'true', 'false']).optional(),
  ticket: z.string().min(8).max(200).optional(),
})

function decodeHeaderName(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return decodeURIComponent(raw.trim())
  } catch {
    return raw.trim()
  }
}

function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function asciiFallbackName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/"/g, '_').trim()
  return safe || 'attachment'
}

export async function registerAttachmentRoutes(
  app: FastifyInstance,
  opts: {
    store: AttachmentStore
    clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
    anyAuth: (req: FastifyRequest) => Promise<Principal>
    verifyDownloadTicket?: (req: FastifyRequest, ticket: string, resource: string) => Promise<Principal>
  },
): Promise<void> {
  const { store, clientAuth, anyAuth, verifyDownloadTicket } = opts

  await app.register(async (scoped) => {
    scoped.setErrorHandler((err: unknown, req, reply) => {
      if (err instanceof ProtocolError) {
        if (err.code === 'E_PAYLOAD_TOO_LARGE') {
          void reply.header('connection', 'close')
        }
        void reply.status(httpStatusOf(err.code)).send({ error: err.toObject() })
        return
      }
      const fe = err as { statusCode?: number; code?: string }
      if (fe.statusCode === 413 || fe.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        const pe = new ProtocolError(
          'E_PAYLOAD_TOO_LARGE',
          `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`,
          { maxBytes: ATTACHMENT_LIMITS.maxBytes, reason: 'exceeds_max_bytes' },
        )
        void reply.header('connection', 'close').status(413).send({ error: pe.toObject() })
        return
      }
      if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) {
        const pe = new ProtocolError('E_VALIDATION', 'bad request', { reason: 'bad_request' })
        void reply.status(fe.statusCode).send({ error: pe.toObject() })
        return
      }
      req.log.error({ err: (err as Error).stack }, 'unhandled attachment route error')
      const pe = new ProtocolError('E_INTERNAL', 'internal error')
      void reply.status(500).send({ error: pe.toObject() })
    })

    // Stream raw binary uploads directly to disk via `saveStream` (avoids buffering up to 100 MiB in RAM).
    scoped.removeAllContentTypeParsers()
    scoped.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload)
    })

    scoped.post('/api/v1/attachments', {
      bodyLimit: ATTACHMENT_LIMITS.maxBytes,
      // Normalize explicit empty/whitespace-only Content-Type before Fastify's media-type parser throws 415.
      onRequest: async (req) => {
        const ct = req.headers['content-type']
        if (typeof ct === 'string' && ct.trim() === '') {
          delete req.headers['content-type']
        }
      },
    }, async (req, reply) => {
      const p = await clientAuth(req, 'write')
      const rawContentLen = req.headers['content-length']
      const expectedBytes = typeof rawContentLen === 'string' && /^\d+$/.test(rawContentLen.trim())
        ? Number.parseInt(rawContentLen.trim(), 10)
        : undefined
      if (expectedBytes !== undefined && expectedBytes > ATTACHMENT_LIMITS.maxBytes) {
        throw new ProtocolError(
          'E_PAYLOAD_TOO_LARGE',
          `attachment exceeds ${String(ATTACHMENT_LIMITS.maxBytes)} byte limit`,
          { maxBytes: ATTACHMENT_LIMITS.maxBytes, sizeBytes: expectedBytes, reason: 'exceeds_max_bytes' },
        )
      }

      const rawKind = req.headers['x-attachment-kind']
      let kind: AttachmentKind | undefined
      if (typeof rawKind === 'string' && rawKind.trim() !== '') {
        const parsedKind = KindSchema.safeParse(rawKind.trim())
        if (!parsedKind.success) {
          throw new ProtocolError('E_VALIDATION', 'invalid X-Attachment-Kind header', { reason: 'invalid_kind', issues: issuesOf(parsedKind.error) as unknown as JsonValue })
        }
        kind = parsedKind.data
      }

      const rawSession = req.headers['x-session-id']
      let sessionId: string | undefined
      if (typeof rawSession === 'string' && rawSession.trim() !== '') {
        const parsedSid = Id.safeParse(rawSession.trim())
        if (!parsedSid.success) {
          throw new ProtocolError('E_VALIDATION', 'invalid X-Session-Id header', { reason: 'invalid_session_id' })
        }
        sessionId = parsedSid.data
      }

      const name = decodeHeaderName(req.headers['x-attachment-name'])
      const mediaType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined
      const createdBy = p.kind === 'admin' ? 'admin' : p.deviceId
      const stream = req.body as AsyncIterable<Uint8Array> | undefined
      if (!stream || typeof (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function') {
        throw new ProtocolError('E_VALIDATION', 'request body must be raw binary bytes', { reason: 'invalid_body' })
      }

      const attachment = await store.saveStream({
        stream,
        expectedBytes,
        name,
        kind,
        mediaType,
        sessionId,
        createdBy,
      })

      void reply.status(201)
      return { attachment }
    })

    scoped.get('/api/v1/attachments/:id', async (req, reply) => {
      const r = IdParam.safeParse(req.params)
      if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid attachment id')
      const q = GetQuery.safeParse(req.query ?? {})
      const query = q.success ? q.data : {}
      if (query.ticket !== undefined && verifyDownloadTicket) {
        await verifyDownloadTicket(req, query.ticket, `attachment:${r.data.id}`)
      } else {
        await anyAuth(req)
      }
      const row = await store.get(r.data.id)
      if (!row || !store.blobExists(row.sha256)) {
        throw new ProtocolError('E_NOT_FOUND', 'attachment not found', { attachmentId: r.data.id, reason: 'attachment_not_found' })
      }

      const etag = `"${row.sha256}"`
      const ifNoneMatch = req.headers['if-none-match']
      if (!req.headers.range && typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) {
        void reply.status(304)
        return ''
      }

      const forceDownload = query.download === '1' || query.download === 'true'
      const disposition = (!forceDownload && SAFE_INLINE_IMAGE_MIMES.has(row.media_type))
        ? 'inline'
        : `attachment; filename="${asciiFallbackName(row.name)}"; filename*=UTF-8''${encodeRFC5987(row.name)}`

      const totalSize = row.size_bytes
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
      let start = 0
      let end = totalSize > 0 ? totalSize - 1 : -1
      let partial = false
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
        if (!m || totalSize === 0) {
          return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
        }
        const rawStart = m[1] ?? ''
        const rawEnd = m[2] ?? ''
        if (rawStart === '' && rawEnd === '') {
          return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
        }
        if (rawStart === '') {
          const suffix = Number.parseInt(rawEnd, 10)
          if (!Number.isSafeInteger(suffix) || suffix <= 0) {
            return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
          }
          start = Math.max(0, totalSize - suffix)
          end = totalSize - 1
        } else {
          start = Number.parseInt(rawStart, 10)
          end = rawEnd === '' ? totalSize - 1 : Math.min(totalSize - 1, Number.parseInt(rawEnd, 10))
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
            return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
          }
        }
        partial = true
      }

      const spanLength = end >= start ? (end - start + 1) : 0
      const stream = await store.openReadStreamSafe(row.sha256, partial ? { start, end } : undefined)
      if (!stream) {
        throw new ProtocolError('E_NOT_FOUND', 'attachment not found', { attachmentId: r.data.id, reason: 'attachment_not_found' })
      }
      void reply
        .status(partial ? 206 : 200)
        .header('content-type', row.media_type)
        .header('accept-ranges', 'bytes')
        .header('content-length', String(spanLength))
        .header('etag', etag)
        .header('x-content-sha256', row.sha256)
        .header('cache-control', query.ticket ? 'private, no-store' : 'private, max-age=300')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'")
        .header('content-disposition', disposition)
      if (partial) {
        void reply.header('content-range', `bytes ${String(start)}-${String(end)}/${String(totalSize)}`)
      }

      return reply.send(stream)
    })
  })
}
