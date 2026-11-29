/**
 * HTTP surface of the digest store and the Chief: /api/v1/digest, /sessions/:id/digest, /ledger, /chief/board, /chief/events (SSE), /mcp, /devices/:id/chief-tier. Own work.
 * Auth: user routes need a normal client/admin token (an agent token is refused there by default); the Chief's own routes (/mcp, /chief/*) accept admin and
 * agent tokens only. Agent tokens therefore cannot approve proposals, write documents, pair devices or use the client API.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, Id, ChiefEventKindSchema, PermissionTierSchema, type ChiefEventKind, type JsonValue } from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import { requireScope } from '../auth/service.ts'
import type { RateLimiter } from '../util/ratelimit.ts'
import type { ChiefService } from './service.ts'
import { buildChiefBoard } from './board.ts'
import { buildVaultOverview } from '../extract/structure.ts'
import { MONITOR_BOT_TOOLS } from '../extract/worker.ts'
import { REPORTER_BOT_TOOLS } from '../reports/runner.ts'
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

  app.get('/api/v1/digest', async (req) => {
    await userAuth(req)
    const q = parse(DigestQ, req.query)
    return chief.digest.query({ session: q.session, agent: q.agent, device: q.device, cwd: q.cwd, task: q.task, q: q.q, state: q.state, since: q.since, limit: q.limit, detail: q.detail })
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
    await chiefAuth(req)
    if (!hub.dailyDigest) return { ok: false }
    if (hub.reports?.enabled && await hub.reports.isAvailable()) return { ok: false }
    const r = await hub.dailyDigest.prepareRun()
    return r ? { ok: true, date: r.date, prompt: r.prompt } : { ok: false }
  })
  // ── Monitor bot self-provisioning (Chief runtime boots 监控员 automatically with restricted MCP tools) ──
  app.post('/api/v1/chief/monitor-bot', async (req) => {
    const p = await chiefAuth(req)
    if (p.kind === 'token' && p.agentId !== undefined) {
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
    return { agentId: b.agentId, token: issued.token, tools: [...MONITOR_BOT_TOOLS] }
  })
  // ── Reporter bot self-provisioning (Chief runtime boots 报告员 automatically with restricted MCP tools) ──
  app.post('/api/v1/chief/reporter-bot', async (req) => {
    const p = await chiefAuth(req)
    if (p.kind === 'token' && p.agentId !== undefined) {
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
    return { agentId: b.agentId, token: issued.token, tools: [...REPORTER_BOT_TOOLS] }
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

  // ── durable Chief wake queue (P0) ────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/chief/wakes/next', async (req) => {
    await chiefAuth(req)
    const w = await chief.wakes.claim()
    return { wake: w ?? null }
  })
  app.post('/api/v1/chief/wakes/:id/ack', async (req) => {
    await chiefAuth(req)
    const id = Number(z.coerce.number().int().positive().parse((req.params as { id?: string }).id))
    const b = z.object({ ok: z.boolean(), error: z.string().max(2_000).optional() }).parse(req.body ?? {})
    const wake = await chief.wakes.ack(id, b.ok, b.error)
    // Note: `task_candidate` is intentionally NOT pushed directly to user_notifications before Anywhere vets it
    // (otherwise dismissed noise still triggers alerts and leaks raw internal wake prompts). Proposals / inbox cards
    // notify via real-time `inbox_changed` SSE once vetted.
    const notifyKinds = new Set(['reminder_due','todo_due','calendar_soon','task_review','task_failed','approval_waiting','agent_stuck','task_stall','morning_brief','evening_brief','weekly_review','monthly_review','report_handoff'])
    if (b.ok && wake && hub.notifications && notifyKinds.has(wake.kind)) {
      const labels: Record<string, string> = { reminder_due: '提醒到期', todo_due: '待办提醒', calendar_soon: '日程提醒', task_review: '任务待验收', task_failed: '任务失败', task_candidate: '任务候选', approval_waiting: '待你确认', agent_stuck: 'Agent 卡住', task_stall: '任务无进展', morning_brief: '早间简报', evening_brief: '晚间收尾', weekly_review: '周复盘', monthly_review: '月复盘', report_handoff: '定期报告' }
      const p = wake.payload
      const str = (k: string): string | undefined => (typeof p[k] === 'string' && (p[k] as string).trim() !== '' ? (p[k] as string).trim() : undefined)
      const num = (k: string): number | undefined => (typeof p[k] === 'number' ? p[k] as number : undefined)
      let title = labels[wake.kind] ?? 'Anywhere 主动提醒'
      let body: string
      switch (wake.kind) {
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
  // P2-4: a failed wake can be re-queued from the settings panel; only failed→pending, attempts are kept.
  app.post('/api/v1/chief/wakes/:id/retry', async (req) => {
    await chiefAuth(req)
    const id = Number(z.coerce.number().int().positive().parse((req.params as { id?: string }).id))
    const wake = await chief.wakes.retry(id)
    if (!wake) throw new ProtocolError('E_NOT_FOUND', 'wake not found or not failed')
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
    await chiefAuth(req)
    const b = await buildChiefBoard(hub.db, { maxChars: hub.cfg.AA_CHIEF_BOARD_CHARS, isOnline: (id) => hub.isOnline(id), offlineSince: (id) => hub.offlineSinceOf(id) })
    return b
  })

  app.get('/api/v1/chief/vault-overview', async (req, reply) => {
    await chiefAuth(req)
    const v = await buildVaultOverview(hub.db, { maxChars: hub.cfg.AA_CHIEF_VAULT_CHARS, vaultPath: hub.cfg.AA_VAULT, compact: true })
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
    await chiefAuth(req)
    const q = parse(EventsQ, req.query)
    const kinds = q.kinds ? new Set(q.kinds.split(',').map((k) => ChiefEventKindSchema.parse(k.trim())) as ChiefEventKind[]) : undefined
    const le = req.headers['last-event-id']
    const after = q.after ?? (typeof le === 'string' && /^[0-9]{1,16}$/.test(le) ? Number(le) : undefined)
    if (q.wait === false) return chief.events.sinceAsync(after ?? 0, kinds)
    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' })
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
    const out = await chief.mcp.handle(req.body, p)
    void reply.status(out.status)
    if (out.body === undefined) return reply.send()
    return out.body
  })
  const noSse = async (_req: FastifyRequest, reply: import('fastify').FastifyReply): Promise<unknown> => { void reply.status(405).header('allow', 'POST'); return { error: { code: 'E_UNSUPPORTED_METHOD', message: 'this MCP endpoint is POST only (no server-initiated stream)' } } }
  app.get('/api/v1/mcp', noSse)
  app.delete('/api/v1/mcp', noSse)
}
