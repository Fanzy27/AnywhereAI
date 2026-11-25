/** Owner-operated terminals over the existing authenticated hub↔device link. Own HTTP glue. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ProtocolError, NodeHelloSchema, TerminalInfoSchema, TerminalReadResultSchema } from '@anywhereai/protocol'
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

export function terminalRoutes(app: FastifyInstance, hub: Hub, auth: (req: FastifyRequest, need: 'write') => Promise<Principal>): void {
  const owner = async (req: FastifyRequest) => { const principal = await auth(req, 'write'); return principal.kind === 'admin' ? 'admin' : principal.tokenId }
  const target = async (id: string) => {
    const session = await hub.store.require(id)
    if (session.state === 'archived') throw new ProtocolError('E_FORBIDDEN', 'the session is archived')
    if (!session.device_id || !hub.isOnline(session.device_id)) throw new ProtocolError('E_DEVICE_OFFLINE', 'session device is offline')
    const device = (await hub.db.query<{ node_hello: unknown }>('SELECT node_hello FROM devices WHERE id=$1', [session.device_id])).rows[0]
    const hello = NodeHelloSchema.safeParse(device?.node_hello)
    if (!hello.success || !(hello.data.meta?.capabilities as string[] | undefined)?.includes('terminal')) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'device does not advertise terminals')
    return session.device_id
  }
  app.post('/api/v1/sessions/:id/terminals', async req => {
    const ownerId = await owner(req), { id } = parse(Session, req.params)
    const size = parse(Size, req.body ?? {})
    const device = await target(id)
    return TerminalInfoSchema.parse(await hub.callDevice(device, 'node.terminal.open', { sessionId: id, ownerId, terminalId: `term_${randomUUID()}`, ...size }))
  })
  app.get('/api/v1/sessions/:id/terminals/:terminalId', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const { after } = parse(z.object({ after: z.coerce.number().int().nonnegative().default(0) }), req.query)
    return TerminalReadResultSchema.parse(await hub.callDevice(await target(id), 'node.terminal.read', { sessionId: id, terminalId, ownerId, after }))
  })
  app.post('/api/v1/sessions/:id/terminals/:terminalId/input', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    const input = parse(Input, req.body)
    return hub.callDevice(await target(id), 'node.terminal.input', { sessionId: id, terminalId, ownerId, ...input })
  })
  app.post('/api/v1/sessions/:id/terminals/:terminalId/resize', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    return hub.callDevice(await target(id), 'node.terminal.resize', { sessionId: id, terminalId, ownerId, ...parse(Size, req.body) })
  })
  app.delete('/api/v1/sessions/:id/terminals/:terminalId', async req => {
    const ownerId = await owner(req), { id, terminalId } = parse(Target, req.params)
    return hub.callDevice(await target(id), 'node.terminal.close', { sessionId: id, terminalId, ownerId })
  })
}
