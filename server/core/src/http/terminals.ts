/** Owner-operated terminals over the existing authenticated hub↔device link. Own HTTP glue. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ProtocolError, NodeHelloSchema, TerminalInfoSchema, TerminalReadResultSchema, TerminalHandoffResultSchema } from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/)
const Session = z.object({ id: Id })
const Target = Session.extend({ terminalId: Id })
const Size = z.object({ cols: z.number().int().min(10).max(500).default(80), rows: z.number().int().min(2).max(300).default(24) })
const Input = z.object({ inputId: Id, data: z.string().min(1).max(16_384) })
function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value)
  if (!result.success) throw new ProtocolError('E_VALIDATION', 'invalid terminal request')
  return result.data
}

const DEVICE_TERMINAL_SESSION_ID = '__device__'
const ROUTE_CACHE_TTL_MS = 15_000
const ROUTE_CACHE_MAX = 512

export function terminalRoutes(app: FastifyInstance, hub: Hub, auth: (req: FastifyRequest, need: 'write') => Promise<Principal>): void {
  const owner = async (req: FastifyRequest) => { const principal = await auth(req, 'write'); return principal.kind === 'admin' ? 'admin' : principal.tokenId }
  // Short-TTL verified terminal route cache: avoids running 2 PostgreSQL queries on every keystroke and output poll,
  // while still verifying live online status (`hub.isOnline`) synchronously on every request and re-checking DB every 15 s.
  const routeCache = new Map<string, { deviceId: string; ownerId: string; verifiedAt: number }>()
  const cacheKey = (scope: string, terminalId: string) => `${scope}\u0000${terminalId}`
  const rememberRoute = (scope: string, terminalId: string, deviceId: string, ownerId: string) => {
    const k = cacheKey(scope, terminalId)
    routeCache.delete(k)
    routeCache.set(k, { deviceId, ownerId, verifiedAt: Date.now() })
    if (routeCache.size > ROUTE_CACHE_MAX) {
      const oldest = routeCache.keys().next().value
      if (oldest !== undefined) routeCache.delete(oldest)
    }
  }
  const forgetRoute = (scope: string, terminalId: string) => {
    routeCache.delete(cacheKey(scope, terminalId))
  }
  const resolveCached = (scope: string, terminalId: string, ownerId: string): string | undefined => {
    const k = cacheKey(scope, terminalId)
    const hit = routeCache.get(k)
    if (!hit) return undefined
    if (hit.ownerId !== ownerId) return undefined
    if (Date.now() - hit.verifiedAt > ROUTE_CACHE_TTL_MS || !hub.isOnline(hit.deviceId)) {
      routeCache.delete(k)
      return undefined
    }
    return hit.deviceId
  }
  const requireDeviceTerminal = async (deviceId: string) => {
    await hub.ensureDeviceOnline(deviceId)
    const device = (await hub.db.query<{ node_hello: unknown; revoked_at: string | null }>('SELECT node_hello, revoked_at FROM devices WHERE id=$1', [deviceId])).rows[0]
    if (!device || device.revoked_at) throw new ProtocolError('E_NOT_FOUND', 'unknown device')
    const hello = NodeHelloSchema.safeParse(device.node_hello)
    if (!hello.success || !(hello.data.meta?.capabilities as string[] | undefined)?.includes('terminal')) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'device does not advertise terminals')
    return deviceId
  }
  const target = async (id: string) => {
    const session = await hub.store.require(id)
    if (session.state === 'archived') throw new ProtocolError('E_FORBIDDEN', 'the session is archived')
    if (!session.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session device is offline')
    await hub.ensureDeviceOnline(session.device_id)
    return requireDeviceTerminal(session.device_id)
  }
  const resolveSessionTerminalDevice = async (sessionId: string, terminalId: string, ownerId: string) => {
    const cached = resolveCached(`ses:${sessionId}`, terminalId, ownerId)
    if (cached) return cached
    const dev = await target(sessionId)
    rememberRoute(`ses:${sessionId}`, terminalId, dev, ownerId)
    return dev
  }
  const resolveDeviceTerminalDevice = async (deviceId: string, terminalId: string, ownerId: string) => {
    const cached = resolveCached(`dev:${deviceId}`, terminalId, ownerId)
    if (cached) return cached
    const dev = await requireDeviceTerminal(deviceId)
    rememberRoute(`dev:${deviceId}`, terminalId, dev, ownerId)
    return dev
  }
  app.post('/api/v1/sessions/:id/terminals', async req => {
    const ownerId = await owner(req), { id } = parse(Session, req.params)
    const size = parse(Size, req.body ?? {})
    const device = await target(id)
    const terminalId = `term_${randomUUID()}`
    const opened = TerminalInfoSchema.parse(await hub.callDevice(device, 'node.terminal.open', { sessionId: id, ownerId, terminalId, ...size }))
    rememberRoute(`ses:${id}`, opened.terminalId, device, ownerId)
    return opened
  })
  app.get('/api/v1/sessions/:id/terminals/:terminalId', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const { after } = parse(z.object({ after: z.coerce.number().int().nonnegative().default(0) }), req.query)
    const device = await resolveSessionTerminalDevice(id, terminalId, ownerId)
    try {
      return TerminalReadResultSchema.parse(await hub.callDevice(device, 'node.terminal.read', { sessionId: id, terminalId, ownerId, after }))
    } catch (e) {
      forgetRoute(`ses:${id}`, terminalId)
      throw e
    }
  })
  app.post('/api/v1/sessions/:id/terminals/:terminalId/input', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const input = parse(Input, req.body)
    const device = await resolveSessionTerminalDevice(id, terminalId, ownerId)
    try {
      return await hub.callDevice(device, 'node.terminal.input', { sessionId: id, terminalId, ownerId, ...input })
    } catch (e) {
      forgetRoute(`ses:${id}`, terminalId)
      throw e
    }
  })
  app.post('/api/v1/sessions/:id/terminals/:terminalId/resize', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const device = await resolveSessionTerminalDevice(id, terminalId, ownerId)
    try {
      return await hub.callDevice(device, 'node.terminal.resize', { sessionId: id, terminalId, ownerId, ...parse(Size, req.body) })
    } catch (e) {
      forgetRoute(`ses:${id}`, terminalId)
      throw e
    }
  })
  app.delete('/api/v1/sessions/:id/terminals/:terminalId', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    forgetRoute(`ses:${id}`, terminalId)
    return hub.callDevice(await target(id), 'node.terminal.close', { sessionId: id, terminalId, ownerId })
  })

  // Device-side terminal handoff preparation (e.g. Antigravity `session/fork` + atomic export into `~/.gemini/antigravity-cli`).
  app.post('/api/v1/sessions/:id/terminal-handoff', async req => {
    await owner(req)
    const { id } = parse(Session, req.params)
    const session = await hub.store.require(id)
    if (session.state === 'archived') throw new ProtocolError('E_FORBIDDEN', 'the session is archived')
    if (session.bot_id) throw new ProtocolError('E_FORBIDDEN', 'isolated Bot sessions cannot be handed off to personal CLI')
    if (!session.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session device is offline')
    await hub.ensureDeviceOnline(session.device_id)
    const device = (await hub.db.query<{ revoked_at: string | null }>('SELECT revoked_at FROM devices WHERE id=$1', [session.device_id])).rows[0]
    if (!device || device.revoked_at) throw new ProtocolError('E_NOT_FOUND', 'unknown device')
    return TerminalHandoffResultSchema.parse(
      await hub.callDevice(session.device_id, 'node.session.prepare_terminal_handoff', { sessionId: id }, 45_000),
    )
  })

  // Device-scoped terminals (e.g. interactive CLI login on local or remote SSH devices before any session exists).
  app.post('/api/v1/devices/:id/terminals', async req => {
    const ownerId = await owner(req), { id } = parse(Session, req.params)
    const size = parse(Size, req.body ?? {})
    const device = await requireDeviceTerminal(id)
    const terminalId = `term_${randomUUID()}`
    const opened = TerminalInfoSchema.parse(await hub.callDevice(device, 'node.terminal.open', { sessionId: DEVICE_TERMINAL_SESSION_ID, ownerId, terminalId, ...size }))
    rememberRoute(`dev:${id}`, opened.terminalId, device, ownerId)
    return opened
  })
  app.get('/api/v1/devices/:id/terminals/:terminalId', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const { after } = parse(z.object({ after: z.coerce.number().int().nonnegative().default(0) }), req.query)
    const device = await resolveDeviceTerminalDevice(id, terminalId, ownerId)
    try {
      return TerminalReadResultSchema.parse(await hub.callDevice(device, 'node.terminal.read', { sessionId: DEVICE_TERMINAL_SESSION_ID, terminalId, ownerId, after }))
    } catch (e) {
      forgetRoute(`dev:${id}`, terminalId)
      throw e
    }
  })
  app.post('/api/v1/devices/:id/terminals/:terminalId/input', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const input = parse(Input, req.body)
    const device = await resolveDeviceTerminalDevice(id, terminalId, ownerId)
    try {
      return await hub.callDevice(device, 'node.terminal.input', { sessionId: DEVICE_TERMINAL_SESSION_ID, terminalId, ownerId, ...input })
    } catch (e) {
      forgetRoute(`dev:${id}`, terminalId)
      throw e
    }
  })
  app.post('/api/v1/devices/:id/terminals/:terminalId/resize', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const device = await resolveDeviceTerminalDevice(id, terminalId, ownerId)
    try {
      return await hub.callDevice(device, 'node.terminal.resize', { sessionId: DEVICE_TERMINAL_SESSION_ID, terminalId, ownerId, ...parse(Size, req.body) })
    } catch (e) {
      forgetRoute(`dev:${id}`, terminalId)
      throw e
    }
  })
  app.delete('/api/v1/devices/:id/terminals/:terminalId', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    forgetRoute(`dev:${id}`, terminalId)
    return hub.callDevice(await requireDeviceTerminal(id), 'node.terminal.close', { sessionId: DEVICE_TERMINAL_SESSION_ID, terminalId, ownerId })
  })
}
