/**
 * HTTP surface of the digest store and the Chief: /api/v1/digest, /sessions/:id/digest, /ledger, /chief/board, /chief/events (SSE), /mcp, /devices/:id/chief-tier. Own work.
 * Auth: user routes need a normal client/admin token (an agent token is refused there by default); the Chief's own routes (/mcp, /chief/*) accept admin and
 * agent tokens only. Agent tokens therefore cannot approve proposals, write documents, pair devices or use the client API.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, Id, ChiefEventKindSchema, PermissionTierSchema, PROJECT_BOT_TOOLS, type ChiefEventKind, type JsonValue } from '@anywhereai/protocol'
import { projectConfigDocPath } from '@anywhereai/docs'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import { requireScope } from '../auth/service.ts'
import type { RateLimiter } from '../util/ratelimit.ts'
import type { ChiefService } from './service.ts'
import { buildChiefBoard } from './board.ts'
import { buildVaultOverview } from '../extract/structure.ts'
import { MONITOR_BOT_NAME, MONITOR_BOT_TOOLS } from '../extract/worker.ts'
import { REPORTER_BOT_NAME, REPORTER_BOT_TOOLS } from '../reports/runner.ts'
import {
  getSessionConfirmationRow,
  listSessionConfirmations,
  markSessionConfirmation,
} from './confirmations.ts'
import {
  buildWeeklyDigest,
  exportWeeklyDigestDoc,
  WeeklyDigestExportBody,
  WeeklyDigestQuery,
} from '../digest/weekly.ts'

const Bool = z.enum(['true', 'false']).transform((v) => v === 'true')
const DigestQ = z.object({
  session: Id.optional(), agent: Id.optional(), device: Id.optional(), cwd: z.string().max(4096).optional(), task: Id.optional(), q: z.string().max(200).optional(),
  state: z.enum(['running', 'waiting_user', 'idle', 'queued', 'archived']).optional(), since: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(50).default(10),
  detail: z.enum(['head', 'entries', 'full']).default('entries'),
})
const SessDigestQ = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), beforeTurn: z.coerce.number().int().min(0).optional() })
const LedgerQ = z.object({ session: Id.optional(), actor: z.string().max(200).optional(), tool: z.string().max(64).optional(), kind: z.enum(['intent', 'delivered', 'answered', 'failed', 'stopped']).optional(),
  since: z.coerce.number().int().min(0).optional(), before: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })
const EventsQ = z.object({ after: z.coerce.number().int().min(0).optional(), kinds: z.string().max(300).optional(), wait: Bool.optional() })
const TierBody = z.object({ tier: PermissionTierSchema })
const NullableTierBody = z.object({ tier: PermissionTierSchema.nullable() })
const IdParam = z.object({ id: Id })
const AgentTierParam = z.object({ id: Id, agentId: Id })
const ConfirmationListQ = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'all']).default('pending'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})
const DecideConfirmationBody = z.object({
  action: z.enum(['approve', 'reject']),
  reason: z.string().max(2_000).optional(),
})
const DigestSettingsPatchBody = z.object({
  llmEnabled: z.boolean().optional(),
  llmProtocol: z.enum(['openai', 'anthropic']).optional(),
  llmBaseUrl: z.string().max(500).nullable().optional(),
  llmApiKey: z.string().max(1000).nullable().optional(),
  llmModel: z.string().max(200).nullable().optional(),
  availableModels: z.array(z.string().max(200)).max(128).optional(),
  embeddingEnabled: z.boolean().optional(),
  embeddingBaseUrl: z.string().max(500).nullable().optional(),
  embeddingApiKey: z.string().max(1000).nullable().optional(),
  embeddingModel: z.string().max(200).nullable().optional(),
}).strict()
const DigestGatewaySyncBody = z.object({
  protocol: z.enum(['openai', 'anthropic']),
  baseUrl: z.string().min(1).max(500),
  apiKey: z.string().max(1000).optional(),
  primaryModel: z.string().max(200).optional(),
  models: z.array(z.string().max(200)).max(128).optional(),
}).strict()
const DigestTestBody = z.object({
  protocol: z.enum(['openai', 'anthropic']).optional(),
  baseUrl: z.string().max(500).optional(),
  apiKey: z.string().max(1000).optional(),
  model: z.string().max(200).optional(),
}).strict()

export interface ChiefRouteDeps { hub: Hub; chief: ChiefService; rest: RateLimiter }

export async function registerChiefRoutes(app: FastifyInstance, d: ChiefRouteDeps): Promise<void> {
  const { hub, chief, rest } = d
  const bearer = (req: FastifyRequest): string | undefined => { const h = req.headers.authorization; return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined }
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const r = schema.safeParse(data)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }
  const userAuth = async (req: FastifyRequest, need: 'read' | 'write' | 'full' = 'read'): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client or admin token is required')
    if (need !== 'read') requireScope(p, need, 'this operation')
    return p
  }
  /** Chief runtime: admin or an agent-scope token. */
  const chiefAuth = async (req: FastifyRequest): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip, { allowAgent: true })
    if (p.kind === 'token' && !(p.agent === true && p.role === 'client')) throw new ProtocolError('E_FORBIDDEN', 'an agent-scope (or admin) token is required for the Chief endpoints')
    return p
  }
  const assertNotProjectBot = (p: Principal, what: string): void => {
    if (p.kind === 'token' && p.projectId !== undefined) {
      throw new ProtocolError('E_FORBIDDEN', `project bot token cannot access ${what}`)
    }
  }

  app.get('/api/v1/digest', async (req) => {
    await userAuth(req)
    const q = parse(DigestQ, req.query)
    return chief.digest.query({ session: q.session, agent: q.agent, device: q.device, cwd: q.cwd, task: q.task, q: q.q, state: q.state, since: q.since, limit: q.limit, detail: q.detail })
  })
  app.get('/api/v1/digest/settings', async (req) => {
    await userAuth(req)
    return chief.digest.getAiSettings()
  })
  app.put('/api/v1/digest/settings', async (req) => {
    const p = await userAuth(req, 'write')
    const b = parse(DigestSettingsPatchBody, req.body ?? {})
    const updated = await chief.digest.updateAiSettings(b)
    await hub.auth.audit(p, 'digest.settings.update', 'digest_settings', '1', {
      llmEnabled: updated.llmEnabled,
      llmProtocol: updated.llmProtocol,
      llmModel: updated.llmModel,
      embeddingEnabled: updated.embeddingEnabled,
      embeddingModel: updated.embeddingModel,
    })
    return updated
  })
  app.post('/api/v1/digest/settings/gateway-sync', async (req) => {
    const p = await userAuth(req, 'write')
    const b = parse(DigestGatewaySyncBody, req.body ?? {})
    const updated = await chief.digest.syncGatewaySettings(b)
    await hub.auth.audit(p, 'digest.settings.gateway_sync', 'digest_settings', '1', {
      llmEnabled: updated.llmEnabled,
      llmProtocol: updated.llmProtocol,
      llmModel: updated.llmModel,
      modelsCount: updated.availableModels.length,
    })
    return updated
  })
  app.post('/api/v1/digest/settings/test', async (req) => {
    await userAuth(req, 'write')
    const b = parse(DigestTestBody, req.body ?? {})
    return chief.digest.testAiSummarizer(b)
  })
  app.get('/api/v1/digest/weekly', async (req) => {
    await userAuth(req)
    const q = parse(WeeklyDigestQuery, req.query ?? {})
    return buildWeeklyDigest(hub.db, hub, q)
  })
  app.post('/api/v1/digest/weekly/export', async (req) => {
    await userAuth(req, 'write')
    const b = parse(WeeklyDigestExportBody, req.body ?? {})
    return exportWeeklyDigestDoc({ db: hub.db, hub, log: hub.log }, b)
  })
  app.get('/api/v1/sessions/:id/digest', async (req) => {
    await userAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(SessDigestQ, req.query)
    return chief.digest.forSession(id, { limit: q.limit, ...(q.beforeTurn !== undefined ? { beforeTurn: q.beforeTurn } : {}) })
  })
  app.delete('/api/v1/sessions/:id/digest', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    await hub.store.require(id)
    await hub.auth.audit(p, 'digest.forget', 'session', id, {})
    return chief.digest.forget(id)
  })
  app.get('/api/v1/ledger', async (req) => {
    await userAuth(req)
    const q = parse(LedgerQ, req.query)
    return chief.ledger.list(q)
  })
  app.put('/api/v1/devices/:id/chief-tier', async (req) => {
    const p = await userAuth(req, 'full')
    const { id } = parse(IdParam, req.params)
    const b = parse(TierBody, req.body)
    if (!(await hub.auth.getDevice(id))) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    await hub.db.query(`INSERT INTO device_agent_tier(device_id, tier, updated_at, updated_by) VALUES ($1,$2,$3,$4) ON CONFLICT (device_id) DO UPDATE SET tier=EXCLUDED.tier, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by`,
      [id, b.tier, Date.now(), p.kind === 'token' ? p.deviceId : 'admin'])
    await hub.auth.audit(p, 'chief.tier', 'device', id, { tier: b.tier })
    return { deviceId: id, tier: b.tier }
  })
  app.get('/api/v1/devices/:id/chief-tier', async (req) => {
    await userAuth(req)
    const { id } = parse(IdParam, req.params)
    return { deviceId: id, tier: await chief.router.tierOf(id) }
  })
  app.get('/api/v1/devices/:id/agent-tiers', async (req) => {
    await userAuth(req)
    const { id } = parse(IdParam, req.params)
    if (!(await hub.auth.getDevice(id))) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    const defaultTier = await chief.router.tierOf(id)
    const rows = (await hub.db.query<{ agent_id: string; tier: string; updated_at: number }>(
      `SELECT agent_id, tier, updated_at FROM agent_device_tiers WHERE device_id=$1 ORDER BY agent_id`,
      [id],
    )).rows
    return {
      deviceId: id,
      defaultTier,
      agentTiers: rows.map((r) => ({ agentId: r.agent_id, tier: r.tier, updatedAt: Number(r.updated_at) })),
    }
  })
  app.put('/api/v1/devices/:id/agents/:agentId/chief-tier', async (req) => {
    const p = await userAuth(req, 'full')
    const { id, agentId } = parse(AgentTierParam, req.params)
    const b = parse(NullableTierBody, req.body)
    if (!(await hub.auth.getDevice(id))) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    if (b.tier === null) {
      await hub.db.query(`DELETE FROM agent_device_tiers WHERE device_id=$1 AND agent_id=$2`, [id, agentId])
      const effective = await chief.router.tierOf(id)
      await hub.auth.audit(p, 'chief.agent_tier', 'device', id, { agentId, tier: null })
      return { deviceId: id, agentId, tier: effective, inherited: true }
    }
    await hub.db.query(
      `INSERT INTO agent_device_tiers(device_id, agent_id, tier, updated_at, updated_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (device_id, agent_id) DO UPDATE SET tier=EXCLUDED.tier, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by`,
      [id, agentId, b.tier, Date.now(), p.kind === 'token' ? p.deviceId : 'admin'],
    )
    await hub.auth.audit(p, 'chief.agent_tier', 'device', id, { agentId, tier: b.tier })
    return { deviceId: id, agentId, tier: b.tier, inherited: false }
  })

  // ── user confirmations for Chief stop/archive on user-started sessions ─────────────────────────────────
  app.get('/api/v1/session-confirmations', async (req) => {
    await userAuth(req)
    const q = parse(ConfirmationListQ, req.query ?? {})
    return { confirmations: await listSessionConfirmations(hub.db, { status: q.status, limit: q.limit }) }
  })
  app.post('/api/v1/session-confirmations/:id/decide', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(DecideConfirmationBody, req.body ?? {})
    const row = await getSessionConfirmationRow(hub.db, id)
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'confirmation not found')
    if (row.status !== 'pending') throw new ProtocolError('E_CONFLICT', `confirmation is already ${row.status}`)
    const actor = p.kind === 'token' ? p.tokenId : 'admin'
    if (b.action === 'reject') {
      const updated = await markSessionConfirmation(hub.db, id, { status: 'rejected', decisionReason: b.reason, decidedBy: actor })
      if (!updated) throw new ProtocolError('E_CONFLICT', 'confirmation is no longer pending')
      await hub.auth.audit(p, 'session.confirmation_reject', 'session', row.session_id, { confirmationId: id, action: row.action })
      chief.events.emit({
        kind: 'confirmation_decided',
        sessionId: row.session_id,
        ...(updated.deviceId ? { deviceId: updated.deviceId } : {}),
        summary: `user rejected ${row.action} on session ${row.session_id}`,
        details: { confirmationId: id, action: row.action, decision: 'rejected', ...(b.reason ? { reason: b.reason } : {}) },
      })
      return { ok: true, confirmation: updated }
    }
    let result: Awaited<ReturnType<typeof hub.stopSession>> | Awaited<ReturnType<typeof hub.archiveSession>>
    if (row.action === 'agent_stop') {
      result = await hub.stopSession(row.session_id, row.drop_queue, row.reason || 'user confirmed stop')
    } else {
      const arch = await hub.archiveSession(row.session_id)
      if (!arch.archived) throw new ProtocolError('E_CONFLICT', 'device declined session archive')
      result = arch
    }
    const updated = await markSessionConfirmation(hub.db, id, { status: 'approved', decisionReason: b.reason, decidedBy: actor })
    if (!updated) throw new ProtocolError('E_CONFLICT', 'confirmation is no longer pending')
    await hub.auth.audit(p, 'session.confirmation_approve', 'session', row.session_id, { confirmationId: id, action: row.action })
    chief.events.emit({
      kind: 'confirmation_decided',
      sessionId: row.session_id,
      ...(updated.deviceId ? { deviceId: updated.deviceId } : {}),
      summary: `user approved ${row.action} on session ${row.session_id}`,
      details: { confirmationId: id, action: row.action, decision: 'approved', ...(b.reason ? { reason: b.reason } : {}) },
    })
    return { ok: true, confirmation: updated, result }
  })

  // ── Chief runtime ───────────────────────────────────────────────────────────────────────────────────────
  // ── daily journal automation (2026-11-24) ────────────────────────────────────────────────────────────────
  app.get('/api/v1/daily-digest', async (req) => {
    await userAuth(req)
    if (!hub.dailyDigest) return { enabled: false, localTime: '22:00', timezone: 'Asia/Shanghai', lastRunDate: null }
    return hub.dailyDigest.get()
  })
  app.patch('/api/v1/daily-digest', async (req) => {
    await userAuth(req, 'write')
    if (!hub.dailyDigest) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'daily digest is not configured')
    const b = z.object({ enabled: z.boolean().optional(), localTime: z.string().max(5).optional(), timezone: z.string().min(1).max(80).optional() }).strict().parse(req.body ?? {})
    return hub.dailyDigest.update(b)
  })
  // The Chief runtime polls this; Core claims the run atomically, so duplicate ticks/restarts cannot produce two reports.
  app.post('/api/v1/daily-digest/run', async (req) => {
    const p = await chiefAuth(req)
    assertNotProjectBot(p, 'daily-digest/run')
    if (!hub.dailyDigest) return { ok: false }
    if (hub.reports?.enabled && await hub.reports.isAvailable()) return { ok: false }
    // Never interrupt an active Super Agent session; wait until idle with an empty user queue before claiming today's run.
    const busyChief = (await hub.db.query<{ id: string }>(
      `SELECT s.id
         FROM sessions s
         LEFT JOIN devices d ON d.id = s.device_id
        WHERE (
            s.agent_id = 'chief'
            OR EXISTS (
              SELECT 1
                FROM jsonb_array_elements(COALESCE(d.node_hello->'agents', '[]'::jsonb)) ag
               WHERE ag->>'id' = s.agent_id AND ag->>'kind' = 'super'
            )
          )
          AND s.kind = 'normal' AND s.worker = false
          AND (s.state IN ('running', 'waiting_user') OR COALESCE(s.queued_count, 0) > 0)
        LIMIT 1`,
    )).rows[0]
    if (busyChief) return { ok: false, deferred: true, reason: 'chief_busy' }
    const r = await hub.dailyDigest.prepareRun()
    return r ? { ok: true, date: r.date, prompt: r.prompt } : { ok: false }
  })
  // ── Monitor bot self-provisioning (Chief runtime boots 监控员 automatically with restricted MCP tools) ──
  app.post('/api/v1/chief/monitor-bot', async (req) => {
    const p = await chiefAuth(req)
    if (p.kind === 'token' && (p.agentId !== undefined || p.projectId !== undefined)) {
      throw new ProtocolError('E_FORBIDDEN', 'a sub-bot token cannot provision another bot')
    }
    const b = parse(z.object({ agentId: Id }), req.body ?? {})
    const now = Date.now()
    await hub.db.tx(async (c) => {
      await c.query(`DELETE FROM agent_tool_policies WHERE agent_id=$1`, [b.agentId])
      for (const tool of MONITOR_BOT_TOOLS) {
        await c.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,true,$3)`, [b.agentId, tool, now])
      }
    })
    const issued = await hub.auth.issueMonitorBotToken(p, b.agentId)
    await hub.auth.audit(p, 'monitor.provision', 'agent', b.agentId, { deviceId: issued.deviceId, tools: [...MONITOR_BOT_TOOLS] })
    await hub.botOrg?.ensureBot({ id: b.agentId, name: MONITOR_BOT_NAME, kind: 'monitor' }).catch(() => undefined)
    return { agentId: b.agentId, token: issued.token, tools: [...MONITOR_BOT_TOOLS] }
  })
  // ── Reporter bot self-provisioning (Chief runtime boots 报告员 automatically with restricted MCP tools) ──
  app.post('/api/v1/chief/reporter-bot', async (req) => {
    const p = await chiefAuth(req)
    if (p.kind === 'token' && (p.agentId !== undefined || p.projectId !== undefined)) {
      throw new ProtocolError('E_FORBIDDEN', 'a sub-bot token cannot provision another bot')
    }
    const b = parse(z.object({ agentId: Id }), req.body ?? {})
    const now = Date.now()
    await hub.db.tx(async (c) => {
      await c.query(`DELETE FROM agent_tool_policies WHERE agent_id=$1`, [b.agentId])
      for (const tool of REPORTER_BOT_TOOLS) {
        await c.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,true,$3)`, [b.agentId, tool, now])
      }
    })
    const issued = await hub.auth.issueMonitorBotToken(p, b.agentId)
    await hub.auth.audit(p, 'reporter.provision', 'agent', b.agentId, { deviceId: issued.deviceId, tools: [...REPORTER_BOT_TOOLS] })
    await hub.botOrg?.ensureBot({ id: b.agentId, name: REPORTER_BOT_NAME, kind: 'reporter' }).catch(() => undefined)
    return { agentId: b.agentId, token: issued.token, tools: [...REPORTER_BOT_TOOLS] }
  })
  // ── Project Bot self-provisioning (Chief runtime boots a Managed Project's Bot with project-scoped token & 14 tools) ──
  app.post('/api/v1/chief/project-bot', async (req) => {
    const p = await chiefAuth(req)
    if (p.kind === 'token' && (p.agentId !== undefined || p.projectId !== undefined)) {
      throw new ProtocolError('E_FORBIDDEN', 'a sub-bot token cannot provision another bot')
    }
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalizedBody = {
      agentId: raw['agentId'] ?? raw['agent_id'],
      projectId: raw['projectId'] ?? raw['project_id'],
    }
    const b = parse(z.object({ agentId: Id, projectId: Id }), normalizedBody)
    const reservedBotIds = new Set<string>([
      'chief',
      'ag_monitor',
      'ag_reporter',
      hub.cfg.AA_MONITOR_AGENT_ID,
      hub.cfg.AA_REPORTER_AGENT_ID,
    ])
    if (reservedBotIds.has(b.agentId)) {
      throw new ProtocolError('E_FORBIDDEN', 'reserved system agent cannot be provisioned as a project bot', {
        agentId: b.agentId,
        projectId: b.projectId,
      })
    }
    const runProvision = () =>
      hub.db.tx(async (c) => {
        const proj = (
          await c.query<{ id: string; status: string; bot_agent_id: string | null; bot_device_id: string | null }>(
            `SELECT id, status, bot_agent_id, bot_device_id FROM projects WHERE id=$1 FOR UPDATE`,
            [b.projectId],
          )
        ).rows[0]
        if (!proj) throw new ProtocolError('E_NOT_FOUND', 'project not found', { projectId: b.projectId })
        if (proj.status === 'archived') {
          throw new ProtocolError('E_CONFLICT', 'archived project cannot provision a bot', { projectId: b.projectId })
        }
        if (proj.bot_agent_id === null) {
          throw new ProtocolError('E_CONFLICT', 'project does not have a bot enabled', { projectId: b.projectId })
        }
        if (proj.bot_agent_id !== b.agentId) {
          throw new ProtocolError('E_CONFLICT', 'project is bound to a different bot agent', {
            projectId: b.projectId,
            expectedAgentId: proj.bot_agent_id,
          })
        }
        const otherProj = (
          await c.query<{ id: string }>(
            `SELECT id FROM projects WHERE bot_agent_id=$1 AND id<>$2 AND status<>'archived' LIMIT 1`,
            [b.agentId, b.projectId],
          )
        ).rows[0]
        if (otherProj) {
          throw new ProtocolError('E_CONFLICT', 'bot agent is already bound to another project', {
            agentId: b.agentId,
            projectId: b.projectId,
            otherProjectId: otherProj.id,
          })
        }
        const devRows = (
          await c.query<{ id: string; node_hello: { agents?: Array<{ id: string; kind?: string }> } | null }>(
            `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL`,
          )
        ).rows
        for (const dev of devRows) {
          const decl = dev.node_hello?.agents?.find((a) => a.id === b.agentId)
          if (decl && decl.kind !== 'server-bot') {
            throw new ProtocolError('E_FORBIDDEN', 'non-bot agent cannot be provisioned as a project bot', {
              agentId: b.agentId,
              kind: decl.kind ?? 'unknown',
              deviceId: dev.id,
            })
          }
        }
        const now = Date.now()
        await c.query(`DELETE FROM agent_tool_policies WHERE agent_id=$1`, [b.agentId])
        for (const tool of PROJECT_BOT_TOOLS) {
          await c.query(
            `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,true,$3)`,
            [b.agentId, tool, now],
          )
        }
        return hub.auth.issueProjectBotToken(
          p,
          {
            agentId: b.agentId,
            projectId: b.projectId,
            ...(proj.bot_device_id ? { deviceId: proj.bot_device_id } : {}),
          },
          c,
        )
      })
    const issued = hub.projects ? await hub.projects.runInLane(b.projectId, runProvision) : await runProvision()
    await hub.auth.audit(p, 'project_bot.provision', 'project', b.projectId, {
      agentId: b.agentId,
      deviceId: issued.deviceId,
      tools: [...PROJECT_BOT_TOOLS],
    })
    return { agentId: b.agentId, projectId: b.projectId, token: issued.token, tools: [...PROJECT_BOT_TOOLS] }
  })
  app.get('/api/v1/chief/project-bots', async (req) => {
    const p = await chiefAuth(req)
    assertNotProjectBot(p, 'chief/project-bots')
    if (p.kind === 'token' && p.agentId !== undefined) {
      throw new ProtocolError('E_FORBIDDEN', 'sub-bot token cannot list project bots')
    }
    const rows = (
      await hub.db.query<{
        id: string
        name: string
        slug: string
        status: string
        device_id: string
        device_name: string | null
        root_path: string
        doc_path: string | null
        bot_agent_id: string
        bot_device_id: string | null
        bot_session_id: string | null
        routing_hint: string
        autonomy_mode: string
        default_agent_id: string | null
        default_permission: 'read' | 'write' | 'full'
        default_mode_id: string | null
        default_model: string | null
        default_effort: string | null
        updated_at: number
        device_node_hello: { agents?: Array<{ id: string; name?: string }> } | null
        bot_session_title: string | null
        bot_node_hello: { agents?: Array<{ id: string; name?: string }> } | null
      }>(
        `SELECT p.id, p.name, p.slug, p.status, p.device_id, d.name AS device_name,
                p.root_path, p.doc_path, p.bot_agent_id, p.bot_device_id, p.bot_session_id,
                p.routing_hint, p.autonomy_mode, p.default_agent_id, p.default_permission,
                p.default_mode_id, p.default_model, p.default_effort, p.updated_at,
                d.node_hello AS device_node_hello,
                bs.title AS bot_session_title, bd.node_hello AS bot_node_hello
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
           LEFT JOIN sessions bs ON bs.id = p.bot_session_id
           LEFT JOIN devices bd ON bd.id = p.bot_device_id
          WHERE p.bot_agent_id IS NOT NULL
            AND p.status <> 'archived'
          ORDER BY p.updated_at DESC, p.created_at DESC, p.id ASC`,
      )
    ).rows
    return {
      projectBots: rows.map((r) => {
        const declName = r.bot_node_hello?.agents?.find((a) => a.id === r.bot_agent_id)?.name
        const botName = (r.bot_session_title && r.bot_session_title.trim() !== '' ? r.bot_session_title : undefined) ?? declName ?? `${r.name} 管家`
        const defaultAgentName = r.default_agent_id
          ? (r.device_node_hello?.agents?.find((a) => a.id === r.default_agent_id)?.name ?? null)
          : null
        return {
          projectId: r.id,
          name: r.name,
          slug: r.slug,
          status: r.status,
          deviceId: r.device_id,
          deviceName: r.device_name ?? r.device_id,
          rootPath: r.root_path,
          docPath: r.doc_path,
          configDocPath: projectConfigDocPath(r.doc_path, r.slug),
          botAgentId: r.bot_agent_id,
          botName,
          botSessionId: r.bot_session_id,
          routingHint: r.routing_hint,
          autonomyMode: r.autonomy_mode,
          defaultAgentId: r.default_agent_id,
          defaultAgentName,
          defaultPermission: r.default_permission,
          defaultModeId: r.default_mode_id ?? null,
          defaultModel: r.default_model ?? null,
          defaultEffort: r.default_effort ?? null,
          updatedAt: Number(r.updated_at),
        }
      }),
    }
  })
  // ── Periodic report worker sessions & history (read-only UI drawer / journal backlinks / settings) ──
  app.get('/api/v1/reports/workers', async (req) => {
    await userAuth(req)
    if (!hub.reports) return { workers: [] }
    const q = parse(z.object({
      doc_path: z.string().max(500).optional(),
      scope_kind: z.enum(['daily', 'weekly', 'monthly']).optional(),
      period: z.string().max(40).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(30),
    }), req.query)
    const workers = await hub.reports.listWorkers({
      ...(q.doc_path ? { docPath: q.doc_path } : {}),
      ...(q.scope_kind ? { scopeKind: q.scope_kind } : {}),
      ...(q.period ? { period: q.period } : {}),
      limit: q.limit,
    })
    return { workers }
  })
  app.get('/api/v1/reports/recent', async (req) => {
    await userAuth(req)
    if (!hub.reports) return { reports: [] }
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query)
    return { reports: await hub.reports.listRecentReports(q.limit) }
  })
  app.post('/api/v1/reports/:id/retry-handoff', async (req) => {
    const p = await userAuth(req, 'write')
    if (!hub.reports) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'periodic report runner is not configured')
    const { id } = parse(IdParam, req.params)
    const out = await hub.reports.retryHandoff(id)
    await hub.auth.audit(p, 'reports.retry_handoff', 'report_run', id, { wakeId: out.wake_id })
    return out
  })

  // ── durable Chief wake queue (P0) ────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/chief/wakes/next', async (req) => {
    const p = await chiefAuth(req)
    const rawQ = (req.query ?? {}) as Record<string, unknown>
    const q = parse(z.object({ targetAgentId: z.string().min(1).max(200).optional() }), {
      targetAgentId: rawQ['targetAgentId'] ?? rawQ['target_agent_id'],
    })
    if (p.kind === 'token' && (p.agentId !== undefined || p.projectId !== undefined)) {
      if (q.targetAgentId !== undefined && q.targetAgentId !== p.agentId) {
        throw new ProtocolError('E_FORBIDDEN', 'agent token may only claim wakes targeted at itself')
      }
      if (!p.agentId) {
        throw new ProtocolError('E_FORBIDDEN', 'project token missing agentId')
      }
      const w = await chief.wakes.claim({ targetAgentId: p.agentId })
      return { wake: w ?? null }
    }
    const w = q.targetAgentId === '*'
      ? await chief.wakes.claim({ includeAnyTarget: true })
      : q.targetAgentId
        ? await chief.wakes.claim({ targetAgentId: q.targetAgentId })
        : await chief.wakes.claim({ targetAgentId: null })
    return { wake: w ?? null }
  })
  app.post('/api/v1/chief/wakes/:id/ack', async (req) => {
    const caller = await chiefAuth(req)
    const id = Number(z.coerce.number().int().positive().parse((req.params as { id?: string }).id))
    const b = z.object({ ok: z.boolean(), error: z.string().max(2_000).optional(), defer: z.boolean().optional() }).parse(req.body ?? {})
    if (caller.kind === 'token' && (caller.projectId !== undefined || caller.agentId !== undefined)) {
      if (!caller.agentId) {
        throw new ProtocolError('E_FORBIDDEN', 'agent token missing agentId')
      }
      const wakeTarget = (
        await hub.db.query<{ target_agent_id: string | null }>(
          `SELECT target_agent_id FROM chief_wakes WHERE id = $1`,
          [id],
        )
      ).rows[0]
      if (!wakeTarget || wakeTarget.target_agent_id !== caller.agentId) {
        throw new ProtocolError('E_FORBIDDEN', 'agent token may only acknowledge wakes targeted at itself')
      }
    }
    if (!b.ok && b.defer === true) {
      await chief.wakes.deferBusy(id)
      return { ok: true, deferred: true }
    }
    const wake = await chief.wakes.ack(id, b.ok, b.error)
    // Note: `task_candidate` is intentionally NOT pushed directly to user_notifications before Anywhere vets it
    // (otherwise dismissed noise still triggers alerts and leaks raw internal wake prompts). Proposals / inbox cards
    // notify via real-time `inbox_changed` SSE once vetted.
    const notifyKinds = new Set(['reminder_due','todo_due','calendar_soon','task_review','task_failed','approval_waiting','agent_stuck','task_stall','morning_brief','evening_brief','weekly_review','monthly_review','report_handoff','quiet_digest','project_escalation'])
    // Only global Chief wakes (`targetAgentId === null`) push user notifications; folded Project Bot wakes stay quiet.
    if (b.ok && wake && wake.targetAgentId === null && hub.notifications && notifyKinds.has(wake.kind)) {
      const labels: Record<string, string> = { reminder_due: '提醒到期', todo_due: '待办提醒', calendar_soon: '日程提醒', task_review: '任务待验收', task_failed: '任务失败', task_candidate: '任务候选', approval_waiting: '待你确认', agent_stuck: 'Agent 卡住', task_stall: '任务无进展', morning_brief: '早间简报', evening_brief: '晚间收尾', weekly_review: '周复盘', monthly_review: '月复盘', report_handoff: '定期报告', quiet_digest: '静默期汇总', project_escalation: '项目管家上抛' }
      const p = wake.payload
      const str = (k: string): string | undefined => (typeof p[k] === 'string' && (p[k] as string).trim() !== '' ? (p[k] as string).trim() : undefined)
      const num = (k: string): number | undefined => (typeof p[k] === 'number' ? p[k] as number : undefined)
      let title = labels[wake.kind] ?? 'Anywhere 主动提醒'
      let body: string
      switch (wake.kind) {
        case 'project_escalation': {
          const projName = str('projectName')
          const subj = str('subject')
          title = projName ? `[${projName}] 项目管家上抛` : '项目管家上抛'
          body = subj ?? '项目管家上抛了一项需要你关注的事项，请查看。'
          break
        }
        case 'morning_brief': body = `今天（${str('date') ?? '今日'}）的早间简报已生成，点击查看今日重点与安排。`; break
        case 'evening_brief': body = `今天（${str('date') ?? '今日'}）的晚间收尾已完成，点击查看总结与明日跟进。`; break
        case 'weekly_review': body = `本周复盘已整理完毕，点击查看主线进展与下周重点。`; break
        case 'monthly_review': body = `本月复盘（${str('periodKey') ?? ''}）已整理完毕，点击查看月度总结与下月重点。`; break
        case 'report_handoff': {
          const rLabel = str('reportLabel') ?? '定期报告'
          const period = str('periodKey')
          title = period ? `${rLabel} · ${period}` : rLabel
          body = str('headline') ?? `${rLabel}已整理交付，点击查看完整内容。`
          break
        }
        case 'quiet_digest': {
          const items = Array.isArray(p['items']) ? (p['items'] as Array<Record<string, unknown>>) : []
          const count = num('mergedCount') ?? items.length
          title = count > 0 ? `静默期汇总（${count} 条）` : '静默期汇总'
          const itemTitles = items
            .map((it) => (typeof it['label'] === 'string' && it['label'].trim() !== '' ? it['label'].trim() : ''))
            .filter(Boolean)
            .slice(0, 3)
          body = itemTitles.length > 0
            ? `${itemTitles.join('、')}${count > itemTitles.length ? ` 等 ${count} 条` : ''}静默期消息已汇总送达。`
            : `静默时段内排队的 ${count || 1} 条消息已汇总送达。`
          break
        }
        case 'reminder_due': body = [str('title'), str('body')].filter(Boolean).join(' · ') || '有一条定时提醒已到期。'; break
        case 'calendar_soon': {
          const evTitle = str('title') ?? '日程'
          const start = str('start')?.slice(11, 16)
          const mins = num('minutes')
          const loc = str('location')
          const proj = str('project')
          const people = Array.isArray(p['people']) ? (p['people'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
          const linked = Array.isArray(p['linkedDocs']) ? (p['linkedDocs'] as Array<Record<string, unknown>>) : []
          const primary = linked[0]
          const primaryTitle = primary && typeof primary['title'] === 'string' && primary['title'].trim() !== '' ? primary['title'].trim() : undefined
          const primarySummary = primary && typeof primary['summary'] === 'string' && primary['summary'].trim() !== '' ? primary['summary'].trim() : undefined
          const ctxParts = [
            proj ? `项目：${proj}` : '',
            people.length > 0 ? `参与：${people.join('、')}` : '',
            primarySummary ? `${primaryTitle ? primaryTitle + ' — ' : ''}${primarySummary}` : '',
          ].filter(Boolean)
          body = `${evTitle}${start ? `（${start}` + (mins !== undefined ? `，约 ${mins} 分钟后` : '') + '）' : ''}${loc ? ` · ${loc}` : ''}${ctxParts.length > 0 ? `｜${ctxParts.join(' · ')}` : ''}`
          break
        }
        case 'todo_due': {
          const overdue = num('overdueCount') ?? 0, todayN = num('dueTodayCount') ?? 0, upcoming = num('upcomingCount') ?? 0
          const parts = [overdue > 0 ? `${overdue} 项逾期` : '', todayN > 0 ? `${todayN} 项今天到期` : '', upcoming > 0 ? `${upcoming} 项即将到期` : ''].filter(Boolean)
          const top = Array.isArray(p['topItems']) ? (p['topItems'] as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 2) : []
          body = parts.length > 0 ? `${parts.join('、')}${top.length > 0 ? `：${top.join('；')}` : ''}` : '有到期或逾期待办需要关注。'
          break
        }
        case 'approval_waiting': body = str('title') ? `会话「${str('title')}」正在等待你的回复。` : '有一个会话正在等待你的回复。'; break
        case 'task_stall': body = str('title') ? `任务「${str('title')}」已较长时间没有新进展。` : '有一项任务长时间未更新，请查看。'; break
        default: {
          // Strip internal model-facing instructions or raw IDs if falling back to wake.text
          body = wake.text
            .replace(/（内部编号[^）]*）/g, '')
            .replace(/（reminder\s+[^）]*）/g, '')
            .replace(/请用原生[\s\S]*$/g, '')
            .replace(/请核对结果后[\s\S]*$/g, '')
            .replace(/请用自然[\s\S]*$/g, '')
            .trim() || (labels[wake.kind] ?? 'Anywhere 主动提醒')
        }
      }
      const reminderId = wake.kind === 'reminder_due' && typeof wake.payload['reminderId'] === 'string' ? wake.payload['reminderId'] : undefined
      let notifRef: string | undefined = typeof wake.payload['sessionId'] === 'string' ? wake.payload['sessionId'] : undefined
      if (wake.kind === 'calendar_soon') {
        const linked = Array.isArray(wake.payload['linkedDocs']) ? (wake.payload['linkedDocs'] as Array<Record<string, unknown>>) : []
        const linkedPath = typeof linked[0]?.['path'] === 'string' ? linked[0]['path'] : undefined
        const evPath = typeof wake.payload['path'] === 'string' ? wake.payload['path'] : undefined
        if (linkedPath) notifRef = `doc:${linkedPath}`
        else if (evPath) notifRef = `doc:${evPath}`
      } else if (wake.kind === 'report_handoff') {
        const docs = Array.isArray(wake.payload['docsUpdated']) ? (wake.payload['docsUpdated'] as Array<Record<string, unknown>>) : []
        const primaryDoc = typeof docs[0]?.['path'] === 'string' && (docs[0]['path'] as string).trim() !== '' ? (docs[0]['path'] as string).trim() : undefined
        if (primaryDoc) notifRef = `doc:${primaryDoc}`
      } else if (wake.kind === 'quiet_digest') {
        const items = Array.isArray(wake.payload['items']) ? (wake.payload['items'] as Array<Record<string, unknown>>) : []
        const firstRef = items.find((it) => typeof it['ref'] === 'string' && (it['ref'] as string).trim() !== '')?.['ref']
        if (typeof firstRef === 'string') notifRef = firstRef
      }
      await hub.notifications.create({
        kind: wake.kind,
        title,
        body: body.slice(0, 240),
        ...(notifRef !== undefined ? { ref: notifRef } : {}),
        ...(reminderId !== undefined ? { dedupeKey: `push:rem:${reminderId}` } : {}),
        priority: wake.priority,
        agentId: 'chief',
      }).catch(() => undefined)
    }
    return { ok: true }
  })
  // P2-4: a failed/dropped/deferred/expired wake can be re-queued from the settings panel (user write token or chief/admin token).
  app.post('/api/v1/chief/wakes/:id/retry', async (req) => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip, { allowAgent: true })
    assertNotProjectBot(p, 'chief/wakes/retry')
    if (p.kind === 'token') {
      if (p.role !== 'client' || p.agentId !== undefined) {
        throw new ProtocolError('E_FORBIDDEN', 'a client write token or chief/admin token is required')
      }
      if (p.agent !== true) requireScope(p, 'write', 'this operation')
    }
    const id = Number(z.coerce.number().int().positive().parse((req.params as { id?: string }).id))
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as { force?: unknown }
    const wake = await chief.wakes.retry(id, { allowDeferred: rawBody.force === true })
    if (!wake) throw new ProtocolError('E_NOT_FOUND', 'wake not found or not retryable')
    return { ok: true, wake }
  })
  app.get('/api/v1/chief/wakes', async (req) => {
    await userAuth(req)
    return { ...(await chief.wakes.stats()), recent: await chief.wakes.recent(50) }
  })
  // P2-4: delivery observability (per-kind/status counts + recent 50 with attempts/errors/timestamps).
  app.get('/api/v1/chief/wakes/observability', async (req) => {
    await userAuth(req)
    return chief.wakes.statsDetailed()
  })
  app.get('/api/v1/chief/board', async (req) => {
    const p = await chiefAuth(req)
    assertNotProjectBot(p, 'chief/board')
    const b = await buildChiefBoard(hub.db, { maxChars: hub.cfg.AA_CHIEF_BOARD_CHARS, isOnline: (id) => hub.isOnline(id), offlineSince: (id) => hub.offlineSinceOf(id) })
    return b
  })

  app.get('/api/v1/chief/bot-org', async (req) => {
    const p = await chiefAuth(req)
    assertNotProjectBot(p, 'chief/bot-org')
    if (p.kind === 'token' && p.agentId !== undefined) {
      throw new ProtocolError('E_FORBIDDEN', 'sub-bot token cannot read chief bot-org endpoint')
    }
    if (!hub.botOrg) {
      return {
        orgDocPath: 'bots/org',
        guidePath: 'bots/AGENTS.md',
        chief: { id: 'chief', name: 'Anywhere', memoryPath: 'bots/chief/memory' },
        members: [],
      }
    }
    return hub.botOrg.getOrgSnapshot()
  })

  app.get('/api/v1/chief/vault-overview', async (req, reply) => {
    const p = await chiefAuth(req)
    assertNotProjectBot(p, 'chief/vault-overview')
    const botTeamSummary = await hub.botOrg?.buildChiefTeamOverview().catch(() => undefined)
    const v = await buildVaultOverview(hub.db, {
      maxChars: hub.cfg.AA_CHIEF_VAULT_CHARS,
      vaultPath: hub.cfg.AA_VAULT,
      compact: true,
      ...(botTeamSummary ? { botTeamSummary } : {}),
    })
    const etag = `"${v.hash}"`
    void reply.header('etag', etag)
    const inm = req.headers['if-none-match']
    if (typeof inm === 'string' && inm.split(',').map((s) => s.trim()).includes(etag)) {
      return reply.status(304).send()
    }
    return v
  })

  /** Wake-up feed. SSE by default; `?wait=false` returns the retained events after `after` as JSON (polling clients). Resume with Last-Event-ID or ?after=. */
  app.get('/api/v1/chief/events', async (req, reply) => {
    const p = await chiefAuth(req)
    assertNotProjectBot(p, 'chief/events')
    const q = parse(EventsQ, req.query)
    const kinds = q.kinds ? new Set(q.kinds.split(',').map((k) => ChiefEventKindSchema.parse(k.trim())) as ChiefEventKind[]) : undefined
    const le = req.headers['last-event-id']
    const after = q.after ?? (typeof le === 'string' && /^[0-9]{1,16}$/.test(le) ? Number(le) : undefined)
    if (q.wait === false) return chief.events.sinceAsync(after ?? 0, kinds)
    reply.hijack()
    req.socket?.setNoDelay?.(true)
    req.socket?.setTimeout?.(0)
    const raw = reply.raw
    raw.setTimeout?.(0)
    raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' })
    raw.write(': ok\n\n')
    const ka = setInterval(() => { try { raw.write(': ka\n\n') } catch { /* gone */ } }, 15_000)
    ka.unref()
    const sink = {
      write: (e: { id: number; kind: string }) => { raw.write(`id: ${String(e.id)}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`) },
      backlog: () => raw.writableLength,
      close: (reason: string) => { clearInterval(ka); try { raw.write(`event: closing\ndata: ${JSON.stringify({ reason })}\n\n`); raw.end() } catch { /* gone */ } },
    }
    let closed = false
    let unsub: (() => void) | undefined
    raw.on('close', () => { closed = true; clearInterval(ka); unsub?.() })
    const sub = await chief.events.subscribeAsync(sink, after, kinds, {
      onGap: (lastId) => { if (!closed) raw.write(`event: gap\ndata: ${JSON.stringify({ lastId })}\n\n`) },
    })
    if (closed) { sub.unsubscribe(); return }
    unsub = sub.unsubscribe
  })

  // MCP: Streamable HTTP, stateless JSON responses (see chief/mcp.ts)
  app.post('/api/v1/mcp', async (req, reply) => {
    const p = await chiefAuth(req)
    const rawBotHeader = req.headers['x-anywhere-bot-id']
    const callerBotId = typeof rawBotHeader === 'string' && rawBotHeader.trim() !== '' && rawBotHeader.trim().length <= 120
      ? rawBotHeader.trim()
      : undefined
    const out = await chief.mcp.handle(req.body, p, callerBotId !== undefined ? { callerBotId } : undefined)
    void reply.status(out.status)
    if (out.body === undefined) return reply.send()
    return out.body
  })
  const noSse = async (_req: FastifyRequest, reply: import('fastify').FastifyReply): Promise<unknown> => { void reply.status(405).header('allow', 'POST'); return { error: { code: 'E_UNSUPPORTED_METHOD', message: 'this MCP endpoint is POST only (no server-initiated stream)' } } }
  app.get('/api/v1/mcp', noSse)
  app.delete('/api/v1/mcp', noSse)
}
