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
  },
): Promise<void> {
  const { store, clientAuth, anyAuth } = opts

  await app.register(async (scoped) => {
    scoped.setErrorHandler((err: unknown, req, reply) => {
      if (err instanceof ProtocolError) {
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
        void reply.status(413).send({ error: pe.toObject() })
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

    // Replace inherited JSON/text parsers inside this plugin so raw binary uploads (including .json / .txt / .md)
    // always reach the handler as an untouched Buffer.
    scoped.removeAllContentTypeParsers()
    scoped.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body)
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
      const body = req.body
      if (!Buffer.isBuffer(body)) {
        throw new ProtocolError('E_VALIDATION', 'request body must be raw binary bytes', { reason: 'invalid_body' })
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

      const attachment = await store.save({
        data: body,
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
      await anyAuth(req)
      const r = IdParam.safeParse(req.params)
      if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid attachment id')
      const row = await store.get(r.data.id)
      if (!row || !store.blobExists(row.sha256)) {
        throw new ProtocolError('E_NOT_FOUND', 'attachment not found')
      }

      const etag = `"${row.sha256}"`
      const ifNoneMatch = req.headers['if-none-match']
      if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) {
        void reply.status(304)
        return ''
      }

      const disposition = SAFE_INLINE_IMAGE_MIMES.has(row.media_type)
        ? 'inline'
        : `attachment; filename="${asciiFallbackName(row.name)}"; filename*=UTF-8''${encodeRFC5987(row.name)}`

      void reply
        .header('content-type', row.media_type)
        .header('content-length', String(row.size_bytes))
        .header('etag', etag)
        .header('cache-control', 'private, max-age=31536000, immutable')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'")
        .header('content-disposition', disposition)

      return reply.send(store.openReadStream(row.sha256))
    })
  })
}
