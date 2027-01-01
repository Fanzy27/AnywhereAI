/**
 * HTTP routes for external calendar bidirectional sync (`/api/v1/calendar-sync/*`). Own work.
 * Credentials are encrypted via `SecretVault` and NEVER returned (`hasCredentials: boolean` only).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { Id, ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { CalendarSyncService } from './service.ts'

const Provider = z.enum(['ics', 'caldav', 'feishu'])
const Direction = z.enum(['pull', 'bidirectional'])
const Resolution = z.enum(['keep_local', 'keep_remote', 'keep_both'])

const CredentialsSchema = z.object({
  username: z.string().max(300).optional(),
  password: z.string().max(1000).optional(),
  bearerToken: z.string().max(2000).optional(),
  appId: z.string().max(300).optional(),
  appSecret: z.string().max(500).optional(),
  userAccessToken: z.string().max(2000).optional(),
  refreshToken: z.string().max(2000).optional(),
  oauthClientId: z.string().max(300).optional(),
  oauthClientSecret: z.string().max(500).optional(),
  claimToken: z.string().max(300).optional(),
  region: z.enum(['feishu', 'lark']).optional(),
  apiBase: z.string().url().max(300).optional(),
  tokenUrl: z.string().url().max(300).optional(),
  oauthProvider: z.enum(['feishu', 'lark']).optional(),
}).strict()

const CreateAccountBody = z.object({
  provider: Provider,
  name: z.string().trim().min(1).max(200),
  url: z.string().trim().max(2000).optional(),
  calendarId: z.string().trim().max(300).optional(),
  sourceId: Id.optional(),
  direction: Direction.optional(),
  pushNewLocalEvents: z.boolean().optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  pollIntervalSec: z.coerce.number().int().min(30).max(86_400).optional(),
  credentials: CredentialsSchema.optional(),
})

const PatchAccountBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  url: z.string().trim().max(2000).nullable().optional(),
  calendarId: z.string().trim().max(300).nullable().optional(),
  sourceId: Id.nullable().optional(),
  direction: Direction.optional(),
  pushNewLocalEvents: z.boolean().optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  pollIntervalSec: z.coerce.number().int().min(30).max(86_400).optional(),
  paused: z.boolean().optional(),
  credentials: CredentialsSchema.optional(),
})

const ConflictsQuery = z.object({
  status: z.enum(['pending', 'resolved', 'all']).default('pending'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

const ResolveBody = z.object({
  resolution: Resolution,
})

const IdParam = z.object({ id: Id })

export interface CalendarSyncRoutesDeps {
  service: CalendarSyncService
  clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<unknown>
  /** Plugin switch gate invoked STRICTLY AFTER `clientAuth` (no unauthenticated 401/404 oracle). */
  assertEnabled?: () => void
}

export function registerCalendarSyncRoutes(app: FastifyInstance, d: CalendarSyncRoutesDeps): void {
  const auth = async (req: FastifyRequest, need?: 'read' | 'write' | 'full'): Promise<void> => {
    await d.clientAuth(req, need)
    d.assertEnabled?.()
  }
  const parse = <T extends z.ZodType>(schema: T, v: unknown): z.output<T> => {
    const r = schema.safeParse(v)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid calendar sync request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }

  app.get('/api/v1/calendar-sync/sources', async (req) => {
    await auth(req)
    return { accounts: await d.service.listAccounts() }
  })

  app.post('/api/v1/calendar-sync/sources', async (req, reply) => {
    await auth(req, 'write')
    const b = parse(CreateAccountBody, req.body ?? {})
    const account = await d.service.createAccount(b)
    void reply.status(201)
    return { account }
  })

  app.patch('/api/v1/calendar-sync/sources/:id', async (req) => {
    await auth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(PatchAccountBody, req.body ?? {})
    const account = await d.service.patchAccount(id, b)
    return { account }
  })

  app.delete('/api/v1/calendar-sync/sources/:id', async (req) => {
    await auth(req, 'write')
    const { id } = parse(IdParam, req.params)
    await d.service.deleteAccount(id)
    return { ok: true }
  })

  app.post('/api/v1/calendar-sync/sources/:id/sync', async (req) => {
    await auth(req, 'write')
    const { id } = parse(IdParam, req.params)
    return d.service.syncAccount(id)
  })

  app.get('/api/v1/calendar-sync/conflicts', async (req) => {
    await auth(req)
    const q = parse(ConflictsQuery, req.query ?? {})
    return { conflicts: await d.service.listConflicts({ status: q.status, limit: q.limit }) }
  })

  app.post('/api/v1/calendar-sync/conflicts/:id/resolve', async (req) => {
    await auth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(ResolveBody, req.body ?? {})
    const res = await d.service.resolveConflict(id, b.resolution)
    return { ok: true, ...res }
  })
}
