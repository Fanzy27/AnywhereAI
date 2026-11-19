/**
 * Fastify server: client REST + SSE API under /api/v1, device WebSocket on /api/v1/link, /healthz. Own work.
 *  - every request body / query / param goes through Zod; errors are the protocol error object with the registry HTTP status
 *  - auth: `Authorization: Bearer <token>` (admin token or a device/client token). Roles: `client` and admin may use the client API; `device` tokens
 *    only the device link (a device token over REST gets E_FORBIDDEN). Pairing (POST /pair) is unauthenticated but rate limited / locked out.
 *  - SSE streams accept a one-shot short-lived ticket (`POST /stream-ticket`) because browsers' EventSource cannot set headers.
 *  - client IP = req.ip, which only honours X-Forwarded-For when AA_TRUST_PROXY=true.
 */
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import fastifyWebsocket from '@fastify/websocket'
import { z } from 'zod'
import {
  ProtocolError, httpStatusOf, issuesOf, parseCursor, Cursor, Id, Seq, LIMITS, DeliverWhenSchema, PairParamsSchema, TokenScopeSchema, DEFAULT_TOKEN_SCOPE, LongText, InputAttachmentSchema, InputOriginSchema,
  type ErrorObject, type JsonValue, type StreamMsg,
} from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { AnswerInput } from '../hub/hub.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { Principal } from '../auth/service.ts'
import { DeviceLink } from '../hub/link.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { newId } from '../util/ids.ts'
import { registerDocRoutes } from '../docs/routes.ts'
import { timelineSink } from '../docs/timeline.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import { requireScope } from '../auth/service.ts'
import type { ChiefService } from '../chief/service.ts'
import { registerChiefRoutes } from '../chief/routes.ts'

const Limit = z.coerce.number().int().min(1).max(LIMITS.maxPageEvents)
const IdParam = z.object({ id: Id })
const PairingBody = z.object({ label: z.string().max(200).optional(), ttlSeconds: z.number().int().min(30).max(3_600).optional(), role: z.enum(['device', 'client']).default('device'), scope: TokenScopeSchema.default(DEFAULT_TOKEN_SCOPE), /** Chief runtime token: client role, read scope, valid only on /mcp and /chief/* */ agent: z.boolean().default(false) })
const MessageBody = z.object({
  text: LongText.min(1), when: DeliverWhenSchema.default('now'), clientMessageId: Id.optional(), inputId: z.uuid().optional(),
  attachments: z.array(InputAttachmentSchema).max(50).optional(), origin: InputOriginSchema.optional(),
})
const StopBody = z.object({ dropQueue: z.boolean().default(false), reason: z.string().max(500).optional() }).default({ dropQueue: false })
const AnswerBody = z.object({
  requestId: Id,
  by: z.enum(['user', 'chief']).default('user'),
  decision: z.enum(['allow_once', 'allow_always', 'deny']).optional(),
  optionId: Id.optional(),
  answers: z.record(z.string(), z.string().max(100_000)).optional(),
  idempotencyKey: z.string().min(8).max(128).regex(/^[A-Za-z0-9._:\-]+$/).optional(),
})
const OpenBody = z.object({
  deviceId: Id, agentId: Id, mode: z.enum(['new', 'resume', 'attach']).default('new'), cwd: z.string().min(1).max(4_096).optional(), title: z.string().max(500).optional(),
  writes: z.boolean().default(false), taskId: Id.optional(), engineRef: z.string().max(500).optional(), sessionId: Id.optional(),
})
const SetupBody = z.object({ setupToken: z.string().min(8).max(256) })
const TicketBody = z.object({ sessionId: Id })
const SessionsQuery = z.object({ deviceId: Id.optional(), agentId: Id.optional(), state: z.enum(['running', 'waiting_user', 'idle', 'queued', 'archived']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().min(0).optional(), hidden: z.enum(['true', 'false']).optional() })
const SnapshotQuery = z.object({ limit: Limit.default(LIMITS.defaultPageEvents) })
const AfterQuery = z.object({ after: Cursor, limit: Limit.default(LIMITS.defaultPageEvents) })
const HistoryQuery = z.object({ beforeOrderSeq: z.coerce.number().pipe(Seq), limit: Limit.default(LIMITS.defaultPageEvents) })
const StreamQuery = z.object({ after: Cursor.optional(), ticket: z.string().min(8).max(128).optional() })

export interface ServerDeps { hub: Hub; log: Log; cfg: Config; tokenize?: Tokenizer | undefined; /** clock for the document write limiter (tests) */ docNow?: (() => number) | undefined; /** digest + Chief surface; routes are not mounted when absent */ chief?: ChiefService | undefined }

export async function buildServer({ hub, log, cfg, tokenize, docNow, chief }: ServerDeps): Promise<FastifyInstance> {
  const app: FastifyInstance = Fastify({ loggerInstance: log as unknown as FastifyBaseLogger, trustProxy: cfg.AA_TRUST_PROXY, bodyLimit: 2_097_152, requestIdHeader: false, genReqId: () => newId('req').slice(0, 20) })
  await app.register(fastifyWebsocket, { options: { maxPayload: cfg.AA_MAX_FRAME_BYTES * 2 } })
  const rest = new RateLimiter(cfg.AA_REST_RATE_PER_MIN, 60_000)

  app.setErrorHandler((err: unknown, req, reply) => {
    const e = toError(err)
    if (e.code === 'E_INTERNAL') req.log.error({ err: (err as Error).stack }, 'unhandled error')
    void reply.status(httpStatusOf(e.code)).send({ error: e })
  })
  app.setNotFoundHandler((_req, reply) => { void reply.status(404).send({ error: { code: 'E_NOT_FOUND', message: 'no such route' } }) })

  const principalOf = new WeakMap<FastifyRequest, Principal>()
  /** Authenticate + authorise as a client (client token or admin); `need` = the token scope the endpoint requires (default read). */
  const clientAuth = async (req: FastifyRequest, need: 'read' | 'write' | 'full' = 'read'): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client or admin token is required')
    if (need !== 'read') requireScope(p, need, 'this operation')
    principalOf.set(req, p)
    return p
  }
  const anyAuth = async (req: FastifyRequest): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip)
    principalOf.set(req, p)
    return p
  }
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const r = schema.safeParse(data)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }

  // ── health / metrics ──────────────────────────────────────────────────────────────────────────────────
  app.get('/healthz', async () => ({ ok: true }))
  app.get('/api/v1/healthz', async () => ({ ok: true }))
  app.get('/api/v1/metrics', async (req) => {
    await clientAuth(req)
    const b = await hub.store.backlogStats()
    return {
      onlineDevices: hub.onlineDevices.length, sessions: b.sessions, eventsStored: b.events,
      eventBacklog: { appendLanes: hub.store.laneCount, appended: hub.store.stats.appended, duplicates: hub.store.stats.duplicates },
      slowConsumers: hub.fanout.stats.slowConsumers, slowDeviceSockets: hub.metrics.slowDeviceSockets, streamSubscribers: hub.fanout.subscribers,
      deviceConnects: hub.metrics.connects,
    }
  })

  // ── first-run setup (unauthenticated: guarded by the one-time token printed in the server log, rate limited + locked out) ──
  app.get('/api/v1/setup', async (req) => { rest.hit(req.ip); return { needsSetup: !hub.auth.hasAdmin } })
  app.post('/api/v1/setup', async (req) => {
    rest.hit(req.ip)
    const b = parse(SetupBody, req.body)
    return hub.auth.completeSetup(b.setupToken, req.ip)
  })

  // ── pairing ───────────────────────────────────────────────────────────────────────────────────────────
  app.post('/api/v1/pair', async (req) => {
    rest.hit(req.ip)
    const out = await hub.auth.pair(parse(PairParamsSchema, req.body), req.ip)
    return out
  })
  app.post('/api/v1/pairing', async (req) => {
    const p = await clientAuth(req, 'full')
    const b = parse(PairingBody, req.body ?? {})
    return hub.auth.createPairingCode(p, b)
  })

  // ── devices / agents ──────────────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/devices', async (req) => {
    await clientAuth(req)
    const r = await hub.db.query<{ id: string; name: string; platform: string; created_at: number; revoked_at: number | null; node_hello: { agents?: unknown[]; presence?: unknown } | null }>(
      `SELECT id, name, platform, created_at, revoked_at, node_hello FROM devices ORDER BY created_at DESC LIMIT 500`)
    return { devices: r.rows.map((d) => ({ id: d.id, name: d.name, platform: d.platform, createdAt: d.created_at, revoked: d.revoked_at !== null, online: hub.isOnline(d.id), presence: hub.presenceOf(d.id), agents: d.node_hello?.agents ?? [] })) }
  })
  app.post('/api/v1/devices/:id/revoke', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(IdParam, req.params)
    if (!(await hub.auth.getDevice(id))) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    return { revoked: await hub.auth.revokeDevice(p, id) }
  })
  app.get('/api/v1/agents', async (req) => {
    await clientAuth(req)
    const r = await hub.db.query<{ id: string; name: string; node_hello: { agents?: Record<string, unknown>[] } | null }>(`SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL`)
    return { agents: r.rows.flatMap((d) => (d.node_hello?.agents ?? []).map((a) => ({ ...a, deviceId: d.id, deviceName: d.name, deviceOnline: hub.isOnline(d.id) }))) }
  })

  // ── sessions ──────────────────────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/sessions', async (req) => {
    await clientAuth(req)
    const q = parse(SessionsQuery, req.query)
    return hub.store.list({ deviceId: q.deviceId, agentId: q.agentId, state: q.state, limit: q.limit, before: q.before, includeHidden: q.hidden === 'true' })
  })
  app.get('/api/v1/sessions/:id', async (req) => { await clientAuth(req); return { session: await hub.store.require(parse(IdParam, req.params).id).then((r) => hub.store.getMeta(r.id)) } })
  app.get('/api/v1/sessions/:id/snapshot', async (req) => {
    await clientAuth(req)
    return hub.store.snapshot(parse(IdParam, req.params).id, parse(SnapshotQuery, req.query).limit)
  })
  app.get('/api/v1/sessions/:id/events', async (req) => {
    await clientAuth(req)
    const q = parse(AfterQuery, req.query)
    return hub.store.eventsAfter(parse(IdParam, req.params).id, parseCursor(q.after), q.limit)
  })
  app.get('/api/v1/sessions/:id/history', async (req) => {
    await clientAuth(req)
    const q = parse(HistoryQuery, req.query)
    return hub.store.history(parse(IdParam, req.params).id, q.beforeOrderSeq, q.limit)
  })
  app.post('/api/v1/sessions/:id/messages', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(MessageBody, req.body)
    const { id } = parse(IdParam, req.params)
    const r = await hub.deliver(id, { ...b, origin: b.origin ?? { kind: 'user' } })
    await hub.auth.audit(p, 'session.send', 'session', id, { when: b.when, landed: r.landed })
    void reply.status(202)
    return r
  })
  app.post('/api/v1/sessions', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(OpenBody, req.body)
    const r = await hub.openSession({ ...b, startedBy: 'you' })
    await hub.auth.audit(p, 'session.open', 'session', r.session.id, { deviceId: b.deviceId, writes: b.writes })
    void reply.status(201)
    return r
  })
  app.post('/api/v1/sessions/:id/stop', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(StopBody, req.body ?? {})
    await hub.auth.audit(p, 'session.stop', 'session', id, {})
    return hub.stopSession(id, b.dropQueue, b.reason)
  })
  app.post('/api/v1/sessions/:id/archive', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    await hub.auth.audit(p, 'session.archive', 'session', id, {})
    return hub.archiveSession(id)
  })
  app.post('/api/v1/sessions/:id/answers', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(AnswerBody, req.body)
    const input: AnswerInput = {
      requestId: b.requestId, by: b.by,
      ...(b.decision ? { decision: b.decision } : {}),
      ...(b.optionId ? { optionId: b.optionId } : {}),
      ...(b.answers ? { answers: b.answers } : {}),
      ...(b.idempotencyKey ? { idempotencyKey: b.idempotencyKey } : {}),
    }
    const r = await hub.answerRequest(id, input)
    // Audit: who answered what; never log the free-text answer content beyond the option id (privacy §3)
    await hub.auth.audit(p, 'session.answer', 'session', id, { requestId: b.requestId, by: b.by, ...(b.decision ? { decision: b.decision } : {}), ...(b.optionId ? { optionId: b.optionId } : {}), accepted: r.accepted })
    void reply.status(202)
    return { accepted: r.accepted }
  })

  // ── live stream (SSE) ─────────────────────────────────────────────────────────────────────────────────
  app.post('/api/v1/stream-ticket', async (req) => {
    const p = await clientAuth(req)
    const b = parse(TicketBody, req.body)
    await hub.store.require(b.sessionId)
    return hub.tickets.issue(p, b.sessionId)
  })

  app.get('/api/v1/sessions/:id/stream', async (req, reply) => {
    const { id } = parse(IdParam, req.params)
    const q = parse(StreamQuery, req.query)
    const lastEventId = req.headers['last-event-id']
    const afterCur = q.after ?? (typeof lastEventId === 'string' && /^[0-9]{1,16}$/.test(lastEventId) ? `seq:${lastEventId}` : undefined)
    if (q.ticket !== undefined) {
      rest.hit(req.ip)
      const t = hub.tickets.consume(q.ticket, id)
      if (!t) { await hub.auth.failures.check('auth:' + req.ip); hub.auth.failures.fail('auth:' + req.ip); throw new ProtocolError('E_UNAUTHENTICATED', 'invalid or expired stream ticket') }
    } else await clientAuth(req)
    const s = await hub.store.require(id)

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    raw.write(': ok\n\n')
    const keepalive = setInterval(() => { try { raw.write(': ka\n\n') } catch { /* gone */ } }, 15_000)
    keepalive.unref()
    const sink = {
      write: (m: StreamMsg) => { raw.write(frameOf(m)) },
      backlog: () => raw.writableLength,
      close: (reason: string) => { clearInterval(keepalive); try { raw.write(frameOf({ type: 'closing', reason })); raw.end() } catch { /* gone */ } },
    }
    // 1) attach first (buffering) so nothing committed from now on is missed; 2) replay the gap from the DB; 3) go live, dropping replayed duplicates.
    const ch = hub.fanout.attach(id, sink, { buffering: true })
    raw.on('close', () => { clearInterval(keepalive); ch.close('client_gone') })
    try {
      let cursor = afterCur !== undefined ? parseCursor(afterCur) : s.last_seq
      let asOf = cursor
      if (afterCur !== undefined) {
        for (;;) {
          const page = await hub.store.eventsAfter(id, cursor, LIMITS.maxPageEvents)
          asOf = page.asOfSeq
          if (page.snapshotRequired) { ch.direct({ type: 'snapshot_required', reason: page.snapshotRequiredReason ?? 'unstable_read', asOfSeq: page.asOfSeq }); ch.close('snapshot_required'); return }
          for (const e of page.events) { ch.direct({ type: 'event', event: e }); if (raw.writableNeedDrain) await drain(raw, ch) }
          cursor = page.events.length > 0 ? (page.events[page.events.length - 1]?.seq ?? cursor) : cursor
          if (!page.hasMore) break
        }
      }
      const fresh = await hub.store.getRow(id)
      if (fresh) { ch.direct({ type: 'queue', queue: hub.store.queueOf(fresh) }) }
      const meta = await hub.store.getMeta(id)
      ch.direct({ type: 'subscribed', sessionId: id, asOfSeq: asOf })
      if (meta) ch.direct({ type: 'meta', session: meta })
      ch.goLive(cursor)
    } catch (e) {
      ch.direct({ type: 'closing', reason: toError(e).code })
      ch.close('error')
    }
  })

  // ── device link ───────────────────────────────────────────────────────────────────────────────────────
  await app.register(async (scope) => {
    scope.get('/api/v1/link', { websocket: true }, (socket, req) => { new DeviceLink(socket, hub, req.ip).start() })
  })

  // document write pipeline (docs/): doc_written is appended to the writer session's timeline (durable seq, same path as every other event), so SSE
  // subscribers get it through the normal fan-out and a client that missed it catches up with events.after
  await registerDocRoutes(app, { hub, log, cfg, emit: timelineSink(hub.store), ...(tokenize ? { tokenize } : {}), ...(docNow ? { now: docNow } : {}) })

  if (chief) await registerChiefRoutes(app, { hub, chief, rest })

  // anyAuth is exported for future endpoints that accept device tokens too
  return app
}

/** Wait until the socket drains, giving up (slow consumer) if it does not within 10 s or closes. */
function drain(raw: import('node:http').ServerResponse, ch: { closed: boolean; close(r: string): void }): Promise<void> {
  return new Promise((resolve) => {
    if (ch.closed) return resolve()
    const t = setTimeout(() => { cleanup(); ch.close('slow_consumer'); resolve() }, 10_000)
    const done = (): void => { cleanup(); resolve() }
    const cleanup = (): void => { clearTimeout(t); raw.off('drain', done); raw.off('close', done) }
    raw.once('drain', done); raw.once('close', done)
  })
}

function bearerOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization
  if (typeof h === 'string' && h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim()
  return undefined
}

function toError(e: unknown): ErrorObject {
  if (e instanceof ProtocolError) return e.toObject()
  const fe = e as { statusCode?: number; code?: string }
  if (fe.statusCode === 413 || fe.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return { code: 'E_PAYLOAD_TOO_LARGE', message: 'request body too large' }
  if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) return { code: 'E_VALIDATION', message: 'bad request' }
  return { code: 'E_INTERNAL', message: 'internal error' }
}

/** SSE frame: `id:` is the seq for events so `Last-Event-ID` resumes by cursor. */
function frameOf(m: StreamMsg): string {
  const id = m.type === 'event' ? `id: ${String(m.event.seq)}\n` : ''
  return `${id}event: ${m.type}\ndata: ${JSON.stringify(m)}\n\n`
}

export type { FastifyReply }
