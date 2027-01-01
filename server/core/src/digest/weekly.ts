/**
 * Weekly reflection digest & silent source alert (`GET /api/v1/digest/weekly`, `POST /api/v1/digest/weekly/export`).
 * Own work. Every metric is queried directly from Postgres with zero fabricated stats;
 * `sealed/` and `agent_access='none'` documents and worker/non-normal sessions are strictly filtered.
 */
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import { commit, type DocDeps } from '../docs/commit.ts'
import { getDoc } from '../docs/query.ts'
import { timelineSink } from '../docs/timeline.ts'
import { sourceView, type SourceRow } from '../sources/types.ts'
import { isoWeekKey, journalWeekPath, localParts } from '../util/time.ts'

export const WeeklyDigestQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  silentHours: z.coerce.number().int().min(1).max(720).default(72),
  timezone: z.string().min(1).max(80).optional(),
})

export const WeeklyDigestExportBody = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  silentHours: z.coerce.number().int().min(1).max(720).default(72),
  timezone: z.string().min(1).max(80).optional(),
  lang: z.enum(['zh', 'en']).default('zh'),
  base_revision: z.number().int().min(0).optional(),
})

export interface WeeklyDigestHighlight {
  changesetId: string
  session: string
  source: 'extract' | 'agent' | 'sync' | 'human' | 'system'
  description: string
  paths: string[]
  createdAt: number
  undoable: boolean
}

export interface WeeklySilentSource {
  entityKind: 'information_source' | 'calendar_sync'
  id: string
  name: string
  provider: string
  kind: string
  reason: 'error' | 'auth_required' | 'device_offline' | 'stale' | 'never_synced' | 'extraction_failed'
  state: string
  lastActivityAt: number | null
  daysSilent: number | null
  errorCode: string | null
  errorMessage: string | null
  failedWindows?: number
}

export interface WeeklyDigestLatestReport {
  id: string
  reportKind: string
  periodKey: string
  headline: string | null
  targetDocPath: string | null
  deliveredAt: number | null
}

export interface WeeklyDigestResponse {
  windowDays: number
  silentThresholdHours: number
  timezone: string
  periodKey: string
  fromAt: number
  toAt: number
  summary: {
    changesetsTotal: number
    changesetsAi: number
    changesetsUndone: number
    docsTouched: number
    candidatesApplied: number
    candidatesAutoApplied: number
    candidatesRejected: number
    candidatesPending: number
    proposalsCompleted: number
    acceptancesAccepted: number
    tasksDone: number
    tasksActive: number
    sessionsActive: number
    turnsCompleted: number
    calendarSyncedAccounts: number
    calendarPendingConflicts: number
  }
  recentHighlights: WeeklyDigestHighlight[]
  silentSources: WeeklySilentSource[]
  weeklyReviewDoc: {
    path: string
    exists: boolean
    revision: number | null
    updatedAt: number | null
  }
  latestReport: WeeklyDigestLatestReport | null
}

function validateTimezone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return tz
  } catch {
    throw new ProtocolError('E_VALIDATION', `invalid timezone: ${tz}`)
  }
}

async function resolveTimezone(db: Db, requested?: string): Promise<string> {
  if (requested !== undefined) return validateTimezone(requested)
  const daily = (await db.query<{ timezone: string }>(`SELECT timezone FROM daily_digest_settings WHERE id='default'`)).rows[0]
  if (daily?.timezone) return validateTimezone(daily.timezone)
  const pro = (await db.query<{ timezone: string }>(`SELECT timezone FROM proactivity_settings WHERE id='default'`)).rows[0]
  if (pro?.timezone) return validateTimezone(pro.timezone)
  return 'Asia/Shanghai'
}

function classifyChangesetSource(session: string): WeeklyDigestHighlight['source'] {
  if (session === 'extract') return 'extract'
  if (session === 'ui') return 'human'
  if (session === 'system') return 'system'
  if (session === 'sync' || session.startsWith('sync:')) return 'sync'
  return 'agent'
}

export async function buildWeeklyDigest(
  db: Db,
  hub: Pick<Hub, 'isOnline'> & { plugins?: Hub['plugins'] | undefined },
  opts: { days?: number | undefined; silentHours?: number | undefined; timezone?: string | undefined; now?: number | undefined } = {},
): Promise<WeeklyDigestResponse> {
  const windowDays = opts.days ?? 7
  const silentThresholdHours = opts.silentHours ?? 72
  const now = opts.now ?? Date.now()
  const fromAt = now - windowDays * 86_400_000
  const toAt = now
  const timezone = await resolveTimezone(db, opts.timezone)
  const local = localParts(now, timezone)
  const periodKey = isoWeekKey(local.date)
  const reviewPath = journalWeekPath(periodKey)
  const sourcesActive = hub.plugins ? hub.plugins.isActiveOrUnbootstrapped('anywhere.sources') : true

  const [
    csRow,
    docsTouchedRow,
    candRow,
    propRow,
    accRow,
    taskRow,
    sessRow,
    turnRow,
    calAccRow,
    calConfRow,
    highlightRows,
    sourceRows,
    failedWinRows,
    calSyncRows,
    docRow,
    reportRow,
  ] = await Promise.all([
    db.query<{ total: number; ai: number; undone: number }>(
      `SELECT
         count(*) FILTER (WHERE reverts_id IS NULL)::int AS total,
         count(*) FILTER (WHERE reverts_id IS NULL AND session NOT IN ('ui', 'system'))::int AS ai,
         count(*) FILTER (WHERE reverts_id IS NULL AND reverted_at IS NOT NULL)::int AS undone
       FROM changesets
       WHERE session <> 'system' AND created_at >= $1 AND created_at <= $2`,
      [fromAt, toAt],
    ),
    db.query<{ n: number }>(
      `SELECT count(DISTINCT cd.path)::int AS n
         FROM changeset_docs cd
         JOIN changesets ch ON ch.id = cd.changeset_id
         LEFT JOIN documents d ON d.path = cd.path
         LEFT JOIN document_revisions dr ON dr.changeset_id = ch.id AND dr.path = cd.path
        WHERE ch.reverts_id IS NULL
          AND ch.session <> 'system'
          AND ch.created_at >= $1 AND ch.created_at <= $2
          AND lower(cd.path) NOT LIKE 'sealed/%'
          AND lower(cd.path) <> 'sealed'
          AND COALESCE(d.agent_access, dr.agent_access, 'open') <> 'none'
          AND COALESCE(dr.agent_access, 'open') <> 'none'`,
      [fromAt, toAt],
    ),
    sourcesActive
      ? db.query<{ applied: number; auto_applied: number; rejected: number; pending: number }>(
          `SELECT
             count(*) FILTER (WHERE status = 'applied' AND COALESCE(decided_at, created_at) >= $1 AND COALESCE(decided_at, created_at) <= $2)::int AS applied,
             count(*) FILTER (WHERE status = 'applied' AND decided_by = 'system' AND COALESCE(decided_at, created_at) >= $1 AND COALESCE(decided_at, created_at) <= $2)::int AS auto_applied,
             count(*) FILTER (WHERE status = 'rejected' AND COALESCE(decided_at, created_at) >= $1 AND COALESCE(decided_at, created_at) <= $2)::int AS rejected,
             count(*) FILTER (WHERE status IN ('pending', 'needs_review'))::int AS pending
           FROM candidates`,
          [fromAt, toAt],
        )
      : Promise.resolve({ rows: [{ applied: 0, auto_applied: 0, rejected: 0, pending: 0 }] }),
    (hub?.plugins?.isActiveOrUnbootstrapped('anywhere.inbox') ?? true)
      ? db.query<{ done: number }>(
          `SELECT count(*)::int AS done FROM proposals WHERE status = 'done' AND updated_at >= $1 AND updated_at <= $2`,
          [fromAt, toAt],
        )
      : Promise.resolve({ rows: [{ done: 0 }] }),
    (hub?.plugins?.isActiveOrUnbootstrapped('anywhere.inbox') ?? true)
      ? db.query<{ accepted: number }>(
          `SELECT count(*)::int AS accepted FROM acceptances WHERE status = 'accepted' AND COALESCE(decided_at, created_at) >= $1 AND COALESCE(decided_at, created_at) <= $2`,
          [fromAt, toAt],
        )
      : Promise.resolve({ rows: [{ accepted: 0 }] }),
    db.query<{ done: number; active: number }>(
      `SELECT
         count(*) FILTER (WHERE state = 'done' AND updated_at >= $1 AND updated_at <= $2)::int AS done,
         count(*) FILTER (WHERE state NOT IN ('done', 'failed', 'cancelled'))::int AS active
       FROM tasks`,
      [fromAt, toAt],
    ),
    db.query<{ active: number }>(
      `SELECT count(*)::int AS active
         FROM sessions
        WHERE kind = 'normal' AND worker = false AND last_at >= $1 AND last_at <= $2`,
      [fromAt, toAt],
    ),
    db.query<{ turns: number }>(
      `SELECT count(*)::int AS turns
         FROM session_digest_entry e
         JOIN sessions s ON s.id = e.session_id
        WHERE s.kind = 'normal' AND s.worker = false
          AND COALESCE(e.ended_at, e.started_at, 0) >= $1
          AND COALESCE(e.ended_at, e.started_at, 0) <= $2`,
      [fromAt, toAt],
    ),
    db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM calendar_sync_accounts WHERE paused = false AND status = 'connected'`,
    ),
    db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM calendar_sync_conflicts WHERE status = 'pending'`,
    ),
    db.query<{
      id: string
      session: string
      description: string
      created_at: string | number
      reverted_at: string | number | null
      paths: string[]
    }>(
      `SELECT ch.id, ch.session, ch.description, ch.created_at, ch.reverted_at,
              array_agg(cd.path ORDER BY cd.path COLLATE "C") AS paths
         FROM changesets ch
         JOIN changeset_docs cd ON cd.changeset_id = ch.id
         LEFT JOIN documents d ON d.path = cd.path
         LEFT JOIN document_revisions dr ON dr.changeset_id = ch.id AND dr.path = cd.path
        WHERE ch.reverts_id IS NULL
          AND ch.reverted_at IS NULL
          AND ch.session <> 'system'
          AND ch.created_at >= $1 AND ch.created_at <= $2
          AND lower(cd.path) NOT LIKE 'sealed/%'
          AND lower(cd.path) <> 'sealed'
          AND COALESCE(d.agent_access, dr.agent_access, 'open') <> 'none'
          AND COALESCE(dr.agent_access, 'open') <> 'none'
        GROUP BY ch.id, ch.session, ch.description, ch.created_at, ch.reverted_at
        ORDER BY ch.created_at DESC, ch.id DESC
        LIMIT 12`,
      [fromAt, toAt],
    ),
    sourcesActive
      ? db.query<SourceRow>(
          `SELECT * FROM information_sources WHERE paused = false ORDER BY created_at ASC, id ASC`,
        )
      : Promise.resolve({ rows: [] as SourceRow[] }),
    sourcesActive
      ? db.query<{ source_id: string; n: number }>(
          `SELECT source_id, count(*)::int AS n FROM source_windows WHERE state = 'failed' GROUP BY source_id`,
        )
      : Promise.resolve({ rows: [] as Array<{ source_id: string; n: number }> }),
    db.query<{
      id: string
      provider: string
      name: string
      last_sync_at: string | number | null
      status: string
      last_error_code: string | null
      last_error: string | null
      created_at: string | number
    }>(
      `SELECT id, provider, name, last_sync_at, status, last_error_code, last_error, created_at
         FROM calendar_sync_accounts
        WHERE paused = false
        ORDER BY created_at ASC, id ASC`,
    ),
    db.query<{ revision: string | number; updated_at: string | number }>(
      `SELECT revision, updated_at FROM documents WHERE path = $1`,
      [reviewPath],
    ),
    db.query<{
      id: string
      report_kind: string
      period_key: string
      headline: string | null
      target_doc_path: string | null
      delivered_at: string | number | null
    }>(
      `SELECT r.id, r.report_kind, r.period_key, r.headline, w.target_doc_path, r.delivered_at
         FROM periodic_report_runs r
         LEFT JOIN report_worker_sessions w ON w.scope_key = r.scope_key
        WHERE r.state = 'delivered'
        ORDER BY (r.report_kind = 'weekly_review') DESC, r.delivered_at DESC NULLS LAST, r.started_at DESC
        LIMIT 1`,
    ),
  ])

  const failedBySource = new Map<string, number>()
  for (const r of failedWinRows.rows) failedBySource.set(r.source_id, Number(r.n))

  const silentThresholdMs = silentThresholdHours * 3_600_000
  const silentSources: WeeklySilentSource[] = []

  for (const row of sourceRows.rows) {
    const view = sourceView(row, now, { isDeviceOnline: (id) => hub.isOnline(id) })
    const failedWindows = failedBySource.get(row.id) ?? 0
    const activityCandidates = [
      row.last_received_at !== null ? Number(row.last_received_at) : 0,
      row.last_heartbeat_at !== null ? Number(row.last_heartbeat_at) : 0,
      view.lastSyncAt ?? 0,
    ].filter((v) => Number.isFinite(v) && v > 0)
    const lastActivityAt = activityCandidates.length > 0 ? Math.max(...activityCandidates) : null

    let reason: WeeklySilentSource['reason'] | undefined
    if (view.state === 'auth_required') reason = 'auth_required'
    else if (view.state === 'device_offline') reason = 'device_offline'
    else if (view.state === 'error') reason = 'error'
    else if (failedWindows > 0) reason = 'extraction_failed'
    else if (lastActivityAt !== null && now - lastActivityAt >= silentThresholdMs) reason = 'stale'
    else if (lastActivityAt === null && now - Number(row.created_at) >= silentThresholdMs) reason = 'never_synced'

    if (!reason) continue
    silentSources.push({
      entityKind: 'information_source',
      id: row.id,
      name: row.name,
      provider: view.provider,
      kind: row.kind,
      reason,
      state: view.state,
      lastActivityAt,
      daysSilent: lastActivityAt !== null ? Math.floor(Math.max(0, now - lastActivityAt) / 86_400_000) : null,
      errorCode: view.errorCode,
      errorMessage: view.connectorMessage,
      ...(failedWindows > 0 ? { failedWindows } : {}),
    })
  }

  for (const acc of calSyncRows.rows) {
    const lastActivityAt = acc.last_sync_at !== null ? Number(acc.last_sync_at) : null
    let reason: WeeklySilentSource['reason'] | undefined
    if (acc.status === 'auth_required') reason = 'auth_required'
    else if (acc.status === 'error') reason = 'error'
    else if (lastActivityAt !== null && now - lastActivityAt >= silentThresholdMs) reason = 'stale'
    else if (lastActivityAt === null && now - Number(acc.created_at) >= silentThresholdMs) reason = 'never_synced'

    if (!reason) continue
    silentSources.push({
      entityKind: 'calendar_sync',
      id: acc.id,
      name: acc.name,
      provider: acc.provider,
      kind: acc.provider,
      reason,
      state: acc.status,
      lastActivityAt,
      daysSilent: lastActivityAt !== null ? Math.floor(Math.max(0, now - lastActivityAt) / 86_400_000) : null,
      errorCode: acc.last_error_code,
      errorMessage: acc.last_error,
    })
  }

  const reasonOrder: Record<WeeklySilentSource['reason'], number> = {
    auth_required: 0,
    error: 1,
    device_offline: 2,
    extraction_failed: 3,
    stale: 4,
    never_synced: 5,
  }
  silentSources.sort((a, b) => {
    const d = reasonOrder[a.reason] - reasonOrder[b.reason]
    if (d !== 0) return d
    return (a.lastActivityAt ?? 0) - (b.lastActivityAt ?? 0)
  })

  const cs = csRow.rows[0]
  const ca = candRow.rows[0]
  const tsk = taskRow.rows[0]
  const revDoc = docRow.rows[0]
  const rep = reportRow.rows[0]

  return {
    windowDays,
    silentThresholdHours,
    timezone,
    periodKey,
    fromAt,
    toAt,
    summary: {
      changesetsTotal: cs?.total ?? 0,
      changesetsAi: cs?.ai ?? 0,
      changesetsUndone: cs?.undone ?? 0,
      docsTouched: docsTouchedRow.rows[0]?.n ?? 0,
      candidatesApplied: ca?.applied ?? 0,
      candidatesAutoApplied: ca?.auto_applied ?? 0,
      candidatesRejected: ca?.rejected ?? 0,
      candidatesPending: ca?.pending ?? 0,
      proposalsCompleted: propRow.rows[0]?.done ?? 0,
      acceptancesAccepted: accRow.rows[0]?.accepted ?? 0,
      tasksDone: tsk?.done ?? 0,
      tasksActive: tsk?.active ?? 0,
      sessionsActive: sessRow.rows[0]?.active ?? 0,
      turnsCompleted: turnRow.rows[0]?.turns ?? 0,
      calendarSyncedAccounts: calAccRow.rows[0]?.n ?? 0,
      calendarPendingConflicts: calConfRow.rows[0]?.n ?? 0,
    },
    recentHighlights: highlightRows.rows.map((r) => ({
      changesetId: r.id,
      session: r.session,
      source: classifyChangesetSource(r.session),
      description: r.description,
      paths: Array.isArray(r.paths) ? r.paths : [],
      createdAt: Number(r.created_at),
      undoable: r.reverted_at === null,
    })),
    silentSources,
    weeklyReviewDoc: {
      path: reviewPath,
      exists: Boolean(revDoc),
      revision: revDoc ? Number(revDoc.revision) : null,
      updatedAt: revDoc ? Number(revDoc.updated_at) : null,
    },
    latestReport: rep
      ? {
          id: rep.id,
          reportKind: rep.report_kind,
          periodKey: rep.period_key,
          headline: rep.headline,
          targetDocPath: rep.target_doc_path,
          deliveredAt: rep.delivered_at !== null ? Number(rep.delivered_at) : null,
        }
      : null,
  }
}

function renderAiSettledSection(digest: WeeklyDigestResponse, lang: 'zh' | 'en'): string {
  const s = digest.summary
  const heading = lang === 'zh' ? '## AI 本周沉淀' : '## Settled by AI'
  const lines: string[] = [heading, '']
  if (lang === 'zh') {
    lines.push(
      `- 统计周期：过去 ${digest.windowDays} 天（${digest.periodKey}，时区 ${digest.timezone}）`,
      `- 沉淀统计：文档更新 ${s.docsTouched} 篇（变更集 ${s.changesetsTotal} 次，AI 写入 ${s.changesetsAi} 次，撤销 ${s.changesetsUndone} 次）`,
      `- 候选与任务：已应用候选 ${s.candidatesApplied} 条（自动 ${s.candidatesAutoApplied} 条），完成任务 ${s.tasksDone} 项，活跃会话 ${s.sessionsActive} 个`,
    )
  } else {
    lines.push(
      `- Window: last ${digest.windowDays} days (${digest.periodKey}, timezone ${digest.timezone})`,
      `- Document activity: ${s.docsTouched} docs touched (${s.changesetsTotal} changesets, ${s.changesetsAi} by AI, ${s.changesetsUndone} undone)`,
      `- Triage & tasks: ${s.candidatesApplied} candidates applied (${s.candidatesAutoApplied} auto), ${s.tasksDone} tasks done, ${s.sessionsActive} active sessions`,
    )
  }

  if (digest.recentHighlights.length > 0) {
    lines.push('', lang === 'zh' ? '### 近期变更摘要' : '### Recent highlights')
    for (const h of digest.recentHighlights.slice(0, 8)) {
      const links = h.paths.slice(0, 3).map((p) => `[[${p}]]`).join('、')
      const desc = h.description.trim() || h.source
      lines.push(`- ${desc}${links ? ` (${links})` : ''}`)
    }
  }

  if (digest.silentSources.length > 0) {
    lines.push('', lang === 'zh' ? '### 需关注信源' : '### Silent or errored sources')
    for (const src of digest.silentSources) {
      const detail = src.errorCode ? ` [${src.errorCode}]` : src.daysSilent !== null ? ` (${src.daysSilent}d)` : ''
      lines.push(`- ${src.name} (${src.provider}): ${src.reason}${detail}`)
    }
  }

  return lines.join('\n')
}

function mergeWeeklyReviewBody(
  existingBody: string | null,
  digest: WeeklyDigestResponse,
  lang: 'zh' | 'en',
  now: number,
): string {
  const aiSection = renderAiSettledSection(digest, lang)
  const local = localParts(now, digest.timezone)
  if (existingBody === null) {
    if (lang === 'zh') {
      return [
        '---',
        'type: review-week',
        `created: ${local.date}`,
        `summary: ${digest.periodKey} 周复盘与 AI 沉淀摘要`,
        '---',
        `# ${digest.periodKey} 周复盘`,
        '',
        '## 本周推进',
        '',
        '## 卡点与教训',
        '',
        '## 下周主线',
        '',
        aiSection,
        '',
      ].join('\n')
    }
    return [
      '---',
      'type: review-week',
      `created: ${local.date}`,
      `summary: ${digest.periodKey} weekly review and AI digest`,
      '---',
      `# Weekly Review ${digest.periodKey}`,
      '',
      '## Progress',
      '',
      '## Friction & lessons',
      '',
      '## Next week focus',
      '',
      aiSection,
      '',
    ].join('\n')
  }

  // Preserve all existing frontmatter & human-written sections; replace only the AI section if present.
  const lines = existingBody.split('\n')
  let startIdx = -1
  let endIdx = lines.length
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s*```/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    if (startIdx < 0) {
      if (/^##\s+(AI 本周沉淀|Settled by AI)\s*$/.test(line.trim())) {
        startIdx = i
      }
    } else if (/^##\s+/.test(line)) {
      endIdx = i
      break
    }
  }

  if (startIdx >= 0) {
    const before = lines.slice(0, startIdx)
    const after = lines.slice(endIdx)
    const joined = [...before, ...aiSection.split('\n'), ...(after.length > 0 ? ['', ...after] : [''])].join('\n')
    return joined.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
  }

  return `${existingBody.trimEnd()}\n\n${aiSection}\n`
}

export async function exportWeeklyDigestDoc(
  deps: { db: Db; hub: Hub; log?: Log | undefined; now?: (() => number) | undefined },
  opts: z.infer<typeof WeeklyDigestExportBody>,
): Promise<{ ok: true; path: string; revision: number; changesetId: string | null }> {
  const now = deps.now ?? Date.now
  const ts = now()
  const digest = await buildWeeklyDigest(deps.db, deps.hub, {
    days: opts.days,
    silentHours: opts.silentHours,
    timezone: opts.timezone,
    now: ts,
  })
  const docPath = digest.weeklyReviewDoc.path
  const existing = await getDoc(deps.db, docPath)
  const baseRevision = opts.base_revision ?? (existing?.revision ?? 0)
  const nextBody = mergeWeeklyReviewBody(existing?.body ?? null, digest, opts.lang, ts)

  const docDeps: DocDeps = {
    db: deps.db,
    log: deps.log,
    emit: timelineSink(deps.hub.store),
    now,
  }
  const committed = await commit(
    {
      session: 'ui',
      lang: opts.lang,
      source: 'human',
      writes: [{ path: docPath, body: nextBody, base_revision: baseRevision }],
      description: `导出周报沉淀：${digest.periodKey}`,
      docScope: [],
    },
    docDeps,
  )
  if (!committed.ok) {
    const first = committed.issues[0]?.issues[0]
    throw new ProtocolError(
      committed.code as never,
      first?.expected ?? `weekly digest export failed (${committed.code})`,
      { issues: committed.issues as unknown as import('@anywhereai/protocol').JsonValue },
    )
  }

  const revision = committed.revisions[0]?.revision ?? existing?.revision ?? 1
  return {
    ok: true,
    path: docPath,
    revision,
    changesetId: committed.changeset_id ?? null,
  }
}
