/**
 * REST routes for VAPID Web Push subscriptions & test delivery. Own work.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Principal } from '../auth/service.ts'
import type { PushService } from './service.ts'

const QuietOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  quietStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  quietEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
})

const SubscribeBody = z.object({
  endpoint: z.string().url().max(2048),
  keys: z.object({
    p256dh: z.string().min(16).max(256),
    auth: z.string().min(8).max(128),
  }),
  label: z.string().max(120).optional(),
  kinds: z.record(z.string().max(60), z.boolean()).optional(),
  quietOverride: QuietOverrideSchema.optional(),
})

const PatchSubBody = z.object({
  enabled: z.boolean().optional(),
  label: z.string().max(120).nullable().optional(),
  kinds: z.record(z.string().max(60), z.boolean()).optional(),
  quietOverride: QuietOverrideSchema.nullable().optional(),
})

const UnsubscribeBody = z.object({ endpoint: z.string().url().max(2048) })
const TestPushBody = z.object({ subscriptionId: z.string().min(1).max(200).optional() }).default({})
const SubIdParam = z.object({ id: z.string().min(1).max(200) })

export function registerPushRoutes(
  app: FastifyInstance,
  opts: {
    push: PushService
    clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
  },
): void {
  const { push, clientAuth } = opts
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.output<T> => {
    const r = schema.safeParse(data)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }

  app.get('/api/v1/push/vapid-public-key', async (req) => {
    await clientAuth(req, 'read')
    return { publicKey: await push.publicKey() }
  })

  app.get('/api/v1/push/subscriptions', async (req) => {
    await clientAuth(req, 'read')
    return { subscriptions: await push.listSubscriptions() }
  })

  app.post('/api/v1/push/subscriptions', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(SubscribeBody, req.body ?? {})
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 400) : undefined
    const sub = await push.upsertSubscription({
      endpoint: b.endpoint,
      keys: b.keys,
      ...(b.label !== undefined ? { label: b.label } : {}),
      ...(ua !== undefined ? { userAgent: ua } : {}),
      ...(b.kinds !== undefined ? { kinds: b.kinds } : {}),
      ...(b.quietOverride !== undefined ? { quietOverride: b.quietOverride } : {}),
      ...(p.kind === 'token' ? { deviceId: p.deviceId } : {}),
    })
    void reply.status(201)
    return { subscription: sub }
  })

  app.patch('/api/v1/push/subscriptions/:id', async (req) => {
    await clientAuth(req, 'write')
    const { id } = parse(SubIdParam, req.params)
    const b = parse(PatchSubBody, req.body ?? {})
    const sub = await push.patchSubscription(id, b)
    if (!sub) throw new ProtocolError('E_NOT_FOUND', 'push subscription not found')
    return { subscription: sub }
  })

  app.delete('/api/v1/push/subscriptions/:id', async (req) => {
    await clientAuth(req, 'write')
    const { id } = parse(SubIdParam, req.params)
    return { removed: await push.deleteSubscription(id) }
  })

  app.post('/api/v1/push/unsubscribe', async (req) => {
    await clientAuth(req, 'write')
    const b = parse(UnsubscribeBody, req.body ?? {})
    return { removed: await push.unsubscribeByEndpoint(b.endpoint) }
  })

  app.post('/api/v1/push/test', async (req) => {
    await clientAuth(req, 'write')
    const b = parse(TestPushBody, req.body ?? {})
    return push.testPush(b.subscriptionId)
  })
}
