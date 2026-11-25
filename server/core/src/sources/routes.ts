/** Own Sources client API and source-only ingest API. No content/secret logging. */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import { requireScope } from '../auth/service.ts'
import type { Hub } from '../hub/hub.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { SourcesService } from './service.ts'
import {
  CreateSource,
  PatchSource,
  EventBatch,
  ImportInput,
  HeartbeatInput,
  SourceId,
  PreviewInput,
  CatalogInput,
} from './types.ts'
import { parseImport, previewChatLab } from './import.ts'
export async function registerSourceRoutes(
  app: FastifyInstance,
  hub: Hub,
): Promise<void> {
  const service = new SourcesService(hub.db),
    rates = new RateLimiter(hub.cfg.AA_REST_RATE_PER_MIN, 60000)
  const bearer = (req: FastifyRequest) => {
    const h = req.headers.authorization
    return typeof h === 'string' && h.toLowerCase().startsWith('bearer ')
      ? h.slice(7).trim()
      : undefined
  }
  const client = async (req: FastifyRequest, write = false) => {
    rates.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client')
      throw new ProtocolError('E_FORBIDDEN', 'client token required')
    if (write) requireScope(p, 'write', 'source configuration')
    return p
  }
  const parse = <T extends z.ZodType>(schema: T, v: unknown): z.output<T> => {
    const r = schema.safeParse(v)
    if (!r.success)
      throw new ProtocolError('E_VALIDATION', 'invalid source input', {
        issues: issuesOf(r.error) as unknown as JsonValue,
      })
    return r.data
  }
  const idOf = (req: FastifyRequest) =>
    parse(z.object({ id: SourceId }), req.params).id
  const sourceAuth = async (req: FastifyRequest) => {
    rates.hit(req.ip)
    return service.tokenSource(bearer(req))
  }
  app.post('/api/v1/sources/preview', async (req) => {
    await client(req, true)
    return previewChatLab(parse(PreviewInput, req.body).data)
  })
  app.get('/api/v1/sources/:id/catalog', async (req) => {
    await client(req)
    return service.catalog(idOf(req))
  })
  app.get('/api/v1/ingest/config', async (req) =>
    service.config(await sourceAuth(req)),
  )
  app.post('/api/v1/ingest/catalog', async (req) =>
    service.publishCatalog(
      await sourceAuth(req),
      parse(CatalogInput, req.body),
    ),
  )
  app.get('/api/v1/sources', async (req) => {
    await client(req)
    return { sources: await service.list() }
  })
  app.delete('/api/v1/sources/:id', async (req) => {
    const p = await client(req, true),
      id = idOf(req),
      out = await service.remove(id)
    await hub.auth.audit(p, 'source.delete', 'source', id, {})
    return out
  })
  app.post('/api/v1/sources', async (req, reply) => {
    const p = await client(req, true)
    const out = await service.create(parse(CreateSource, req.body))
    await hub.auth.audit(p, 'source.create', 'source', out.source.id, {})
    reply.code(201)
    return out
  })
  app.patch('/api/v1/sources/:id', async (req) => {
    const p = await client(req, true),
      id = idOf(req)
    const source = await service.patch(id, parse(PatchSource, req.body))
    await hub.auth.audit(p, 'source.update', 'source', id, {})
    return { source }
  })
  app.post('/api/v1/sources/:id/token', async (req) => {
    const p = await client(req, true),
      id = idOf(req)
    const out = await service.rotate(id)
    await hub.auth.audit(p, 'source.token.rotate', 'source', id, {})
    return out
  })
  app.post('/api/v1/sources/:id/import', async (req) => {
    const p = await client(req, true),
      id = idOf(req)
    const input = parse(ImportInput, req.body)
    const out = await service.ingest(id, parseImport(input))
    await hub.auth.audit(p, 'source.import', 'source', id, {
      accepted: out.accepted,
      duplicates: out.duplicates,
    })
    return out
  })
  app.get('/api/v1/sources/:id/events', async (req) => {
    await client(req)
    const q = parse(
      z.object({
        before: z
          .string()
          .regex(/^\d{1,19}$/)
          .refine(
            (v) => /^\d{1,19}$/.test(v) && BigInt(v) <= 9223372036854775807n,
            'cursor out of range',
          )
          .optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    )
    return service.events(idOf(req), q.before, q.limit)
  })
  app.post('/api/v1/ingest/events', async (req) =>
    service.ingest(await sourceAuth(req), parse(EventBatch, req.body)),
  )
  app.post('/api/v1/ingest/import', async (req) =>
    service.ingest(
      await sourceAuth(req),
      parseImport(parse(ImportInput, req.body)),
    ),
  )
  app.post('/api/v1/ingest/heartbeat', async (req) =>
    service.heartbeat(await sourceAuth(req), parse(HeartbeatInput, req.body)),
  )
}
