/**
 * HTTP routes for Official Plugin `anywhere.daily` (`/api/v1/daily/*`).
 *
 * Security discipline: EVERY route authenticates & rate-limits FIRST (`clientAuth`),
 * then checks `plugins.routeGate('anywhere.daily')` so unauthenticated callers NEVER
 * see a `401` vs `404` plugin-state oracle.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { CalendarSyncService } from '../calendar-sync/service.ts'
import type { DocDeps } from '../docs/commit.ts'
import type { PluginManager } from '../kernel/plugins/manager.ts'
import type { SecretVault } from '../kernel/secrets.ts'
import { getDailyMigrationStatus, runDailyMigration } from './migrator.ts'
import type { DailyService } from './service.ts'

const TodoStateSchema = z.enum(['todo', 'doing', 'waiting', 'blocked', 'done', 'cancelled'])
const TodoPrioritySchema = z.enum(['p0', 'p1', 'p2', 'p3'])
const EventStatusSchema = z.enum(['confirmed', 'tentative', 'cancelled'])
const SensitivitySchema = z.enum(['public', 'private', 'sealed'])

const CreateTodoBody = z.object({
  title: z.string().trim().min(1).max(500),
  notes: z.string().max(8_000).optional(),
  state: TodoStateSchema.optional(),
  priority: TodoPrioritySchema.nullable().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  projectId: z.string().max(120).nullable().optional(),
  parentId: z.string().max(120).nullable().optional(),
  recur: z.string().max(120).nullable().optional(),
  sensitivity: SensitivitySchema.optional(),
  aliases: z.array(z.string().min(1).max(160)).max(16).optional(),
}).strict()

const PatchTodoBody = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  notes: z.string().max(8_000).optional(),
  state: TodoStateSchema.optional(),
  done: z.boolean().optional(),
  priority: TodoPrioritySchema.nullable().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  projectId: z.string().max(120).nullable().optional(),
  parentId: z.string().max(120).nullable().optional(),
  recur: z.string().max(120).nullable().optional(),
  sensitivity: SensitivitySchema.optional(),
}).strict()

const CreateEventBody = z.object({
  title: z.string().trim().min(1).max(500),
  startAt: z.string().trim().min(4).max(64),
  endAt: z.string().trim().max(64).nullable().optional(),
  allDay: z.boolean().optional(),
  timezone: z.string().max(100).nullable().optional(),
  location: z.string().max(500).nullable().optional(),
  attendees: z.array(z.string().max(200)).max(50).optional(),
  projectId: z.string().max(120).nullable().optional(),
  remindMinutes: z.number().int().min(0).max(43_200).nullable().optional(),
  status: EventStatusSchema.optional(),
  sensitivity: SensitivitySchema.optional(),
}).strict()

const PatchEventBody = CreateEventBody.partial()

const MigrateBody = z.object({
  rewriteDocs: z.boolean().optional(),
}).strict().default({})

export interface DailyRoutesDeps {
  daily: DailyService
  plugins: PluginManager
  calendarSync?: CalendarSyncService | undefined
  vault?: SecretVault | undefined
  commitDeps?: DocDeps | undefined
  clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<unknown>
  now?: (() => number) | undefined
}

export function registerDailyRoutes(app: FastifyInstance, d: DailyRoutesDeps): void {
  const gate = d.plugins.routeGate('anywhere.daily')
  const readPre = [async (req: FastifyRequest) => { await d.clientAuth(req, 'read') }, gate]
  const writePre = [async (req: FastifyRequest) => { await d.clientAuth(req, 'write') }, gate]
  const fullPre = [async (req: FastifyRequest) => { await d.clientAuth(req, 'full') }, gate]

  const parse = <T extends z.ZodType>(schema: T, v: unknown): z.output<T> => {
    const r = schema.safeParse(v)
    if (!r.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid daily request', { issues: issuesOf(r.error) as unknown as JsonValue })
    }
    return r.data
  }

  // ── Structured JSON summary (Web / Desktop / iOS / Android widgets) ────────────────────────────
  app.get('/api/v1/daily/summary', { preHandler: readPre }, async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const includePrivate = q['includePrivate'] === 'true' || q['includePrivate'] === '1'
    const limit = q['limit'] ? Math.min(200, Math.max(1, Number(q['limit']) || 40)) : 40
    return d.daily.getStructuredSummary({
      includePrivate,
      limit,
      ...(q['today'] && /^\d{4}-\d{2}-\d{2}$/.test(q['today']) ? { todayYmd: q['today'] } : {}),
    })
  })

  // ── Todos CRUD (SQL Single SSOT + `daily_todo_aliases` resolution) ─────────────────────────────
  app.get('/api/v1/daily/todos', { preHandler: readPre }, async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const state = q['state'] && TodoStateSchema.safeParse(q['state']).success ? (q['state'] as z.infer<typeof TodoStateSchema>) : undefined
    const done = q['done'] === 'true' ? true : q['done'] === 'false' ? false : undefined
    const includePrivate = q['includePrivate'] !== 'false'
    const includeSealed = q['includeSealed'] === 'true'
    const limit = q['limit'] ? Math.min(500, Math.max(1, Number(q['limit']) || 200)) : 200
    const todos = await d.daily.listTodos({
      ...(state ? { state } : {}),
      ...(done !== undefined ? { done } : {}),
      ...(q['projectId'] ? { projectId: q['projectId'] } : {}),
      ...(q['dueBefore'] ? { dueBefore: q['dueBefore'] } : {}),
      ...(q['q'] ? { search: q['q'] } : {}),
      includePrivate,
      includeSealed,
      limit,
    })
    return { todos }
  })

  app.post('/api/v1/daily/todos', { preHandler: writePre }, async (req, reply) => {
    const b = parse(CreateTodoBody, req.body ?? {})
    const todo = await d.daily.createTodo({ ...b, actor: 'human' })
    void reply.status(201)
    return { todo }
  })

  app.get('/api/v1/daily/todos/:id', { preHandler: readPre }, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(160) }), req.params)
    const todo = await d.daily.getTodo(id)
    if (!todo) throw new ProtocolError('E_NOT_FOUND', `todo "${id}" not found`, { todoId: id })
    return { todo }
  })

  app.patch('/api/v1/daily/todos/:id', { preHandler: writePre }, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(160) }), req.params)
    const b = parse(PatchTodoBody, req.body ?? {})
    const todo = await d.daily.patchTodo(id, b, { actor: 'human' })
    return { todo }
  })

  app.delete('/api/v1/daily/todos/:id', { preHandler: writePre }, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(160) }), req.params)
    const ok = await d.daily.deleteTodo(id)
    if (!ok) throw new ProtocolError('E_NOT_FOUND', `todo "${id}" not found`, { todoId: id })
    return { ok: true }
  })

  // ── Events CRUD (SQL Single SSOT) ──────────────────────────────────────────────────────────────
  app.get('/api/v1/daily/events', { preHandler: readPre }, async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const includePrivate = q['includePrivate'] !== 'false'
    const includeSealed = q['includeSealed'] === 'true'
    const limit = q['limit'] ? Math.min(500, Math.max(1, Number(q['limit']) || 200)) : 200
    const events = await d.daily.listEvents({
      ...(q['from'] ? { from: q['from'] } : {}),
      ...(q['to'] ? { to: q['to'] } : {}),
      ...(q['projectId'] ? { projectId: q['projectId'] } : {}),
      ...(q['q'] ? { search: q['q'] } : {}),
      includePrivate,
      includeSealed,
      limit,
    })
    return { events }
  })

  app.post('/api/v1/daily/events', { preHandler: writePre }, async (req, reply) => {
    const b = parse(CreateEventBody, req.body ?? {})
    const event = await d.daily.createEvent(b)
    void reply.status(201)
    return { event }
  })

  app.get('/api/v1/daily/events/:id', { preHandler: readPre }, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(160) }), req.params)
    const event = await d.daily.getEvent(id)
    if (!event) throw new ProtocolError('E_NOT_FOUND', `event "${id}" not found`, { eventId: id })
    return { event }
  })

  app.patch('/api/v1/daily/events/:id', { preHandler: writePre }, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(160) }), req.params)
    const b = parse(PatchEventBody, req.body ?? {})
    const event = await d.daily.patchEvent(id, b)
    return { event }
  })

  app.delete('/api/v1/daily/events/:id', { preHandler: writePre }, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(160) }), req.params)
    const ok = await d.daily.deleteEvent(id)
    if (!ok) throw new ProtocolError('E_NOT_FOUND', `event "${id}" not found`, { eventId: id })
    return { ok: true }
  })

  // ── §6.2.1 6-Step Atomic Migration Endpoints ───────────────────────────────────────────────────
  app.get('/api/v1/daily/migrate/status', { preHandler: readPre }, async () => {
    return getDailyMigrationStatus(d.daily.db)
  })

  app.post('/api/v1/daily/migrate/preview', { preHandler: writePre }, async (req) => {
    const b = parse(MigrateBody, req.body ?? {})
    return runDailyMigration(
      {
        db: d.daily.db,
        calendarSync: d.calendarSync,
        vault: d.vault,
        commitDeps: d.commitDeps,
        now: d.now,
      },
      { dryRun: true, ...(b.rewriteDocs !== undefined ? { rewriteDocs: b.rewriteDocs } : {}) },
    )
  })

  app.post('/api/v1/daily/migrate/run', { preHandler: fullPre }, async (req) => {
    const b = parse(MigrateBody, req.body ?? {})
    return runDailyMigration(
      {
        db: d.daily.db,
        calendarSync: d.calendarSync,
        vault: d.vault,
        commitDeps: d.commitDeps,
        now: d.now,
      },
      { dryRun: false, ...(b.rewriteDocs !== undefined ? { rewriteDocs: b.rewriteDocs } : {}) },
    )
  })
}
