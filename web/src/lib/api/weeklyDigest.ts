/**
 * Weekly reflection digest & silent source alert client (`GET /api/v1/digest/weekly`, `POST /api/v1/digest/weekly/export`).
 * Mirrors `server/core/src/digest/weekly.ts`. Inert in demo mode (no fabricated metrics).
 */
import { useEffect, useMemo } from 'react'
import type { Lang, Source } from '../../data/types'
import { useCached } from '../cache'
import { hubClient, hubKey, useHub } from './index'
import { ApiError, isApiError, type HubClient } from './client'
import { clientStream } from './clientStream'
import { usePluginEnabled } from '../../kernel/uiRegistry'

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

export interface WeeklyDigestExportResult {
  ok: true
  path: string
  revision: number
  changesetId: string | null
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

const VALID_SOURCES = new Set(['extract', 'agent', 'sync', 'human', 'system'])
const VALID_REASONS = new Set(['error', 'auth_required', 'device_offline', 'stale', 'never_synced', 'extraction_failed'])

export function parseWeeklyDigest(raw: unknown): WeeklyDigestResponse {
  const o = isObj(raw) ? raw : {}
  const s = isObj(o.summary) ? o.summary : {}
  const revDoc = isObj(o.weeklyReviewDoc) ? o.weeklyReviewDoc : {}
  const rep = isObj(o.latestReport) ? o.latestReport : null

  const recentHighlights: WeeklyDigestHighlight[] = []
  for (const h of arr(o.recentHighlights)) {
    if (!isObj(h) || !str(h.changesetId)) continue
    const src = str(h.source)
    recentHighlights.push({
      changesetId: h.changesetId as string,
      session: str(h.session) ?? '',
      source: (src && VALID_SOURCES.has(src) ? src : 'agent') as WeeklyDigestHighlight['source'],
      description: typeof h.description === 'string' ? h.description : '',
      paths: arr(h.paths).filter((p): p is string => typeof p === 'string' && p.length > 0),
      createdAt: num(h.createdAt) ?? 0,
      undoable: h.undoable !== false,
    })
  }

  const silentSources: WeeklySilentSource[] = []
  for (const item of arr(o.silentSources)) {
    if (!isObj(item) || !str(item.id) || !str(item.name)) continue
    const reason = str(item.reason)
    silentSources.push({
      entityKind: item.entityKind === 'calendar_sync' ? 'calendar_sync' : 'information_source',
      id: item.id as string,
      name: item.name as string,
      provider: str(item.provider) ?? '',
      kind: str(item.kind) ?? '',
      reason: (reason && VALID_REASONS.has(reason) ? reason : 'error') as WeeklySilentSource['reason'],
      state: str(item.state) ?? 'error',
      lastActivityAt: num(item.lastActivityAt) ?? null,
      daysSilent: num(item.daysSilent) ?? null,
      errorCode: str(item.errorCode) ?? null,
      errorMessage: str(item.errorMessage) ?? null,
      ...(num(item.failedWindows) !== undefined ? { failedWindows: num(item.failedWindows) } : {}),
    })
  }

  return {
    windowDays: num(o.windowDays) ?? 7,
    silentThresholdHours: num(o.silentThresholdHours) ?? 72,
    timezone: str(o.timezone) ?? 'Asia/Shanghai',
    periodKey: str(o.periodKey) ?? '',
    fromAt: num(o.fromAt) ?? 0,
    toAt: num(o.toAt) ?? 0,
    summary: {
      changesetsTotal: num(s.changesetsTotal) ?? 0,
      changesetsAi: num(s.changesetsAi) ?? 0,
      changesetsUndone: num(s.changesetsUndone) ?? 0,
      docsTouched: num(s.docsTouched) ?? 0,
      candidatesApplied: num(s.candidatesApplied) ?? 0,
      candidatesAutoApplied: num(s.candidatesAutoApplied) ?? 0,
      candidatesRejected: num(s.candidatesRejected) ?? 0,
      candidatesPending: num(s.candidatesPending) ?? 0,
      proposalsCompleted: num(s.proposalsCompleted) ?? 0,
      acceptancesAccepted: num(s.acceptancesAccepted) ?? 0,
      tasksDone: num(s.tasksDone) ?? 0,
      tasksActive: num(s.tasksActive) ?? 0,
      sessionsActive: num(s.sessionsActive) ?? 0,
      turnsCompleted: num(s.turnsCompleted) ?? 0,
      calendarSyncedAccounts: num(s.calendarSyncedAccounts) ?? 0,
      calendarPendingConflicts: num(s.calendarPendingConflicts) ?? 0,
    },
    recentHighlights,
    silentSources,
    weeklyReviewDoc: {
      path: str(revDoc.path) ?? '',
      exists: revDoc.exists === true,
      revision: num(revDoc.revision) ?? null,
      updatedAt: num(revDoc.updatedAt) ?? null,
    },
    latestReport: rep && str(rep.id)
      ? {
          id: rep.id as string,
          reportKind: str(rep.reportKind) ?? 'weekly_review',
          periodKey: str(rep.periodKey) ?? '',
          headline: str(rep.headline) ?? null,
          targetDocPath: str(rep.targetDocPath) ?? null,
          deliveredAt: num(rep.deliveredAt) ?? null,
        }
      : null,
  }
}

export function computeSilentSources(input: {
  live: boolean
  digest?: WeeklyDigestResponse | null
  demoSources?: readonly Source[]
  nowMs?: number
}): WeeklySilentSource[] {
  if (input.live) {
    return input.digest?.silentSources ?? []
  }
  const now = input.nowMs ?? Date.now()
  const out: WeeklySilentSource[] = []
  for (const s of input.demoSources ?? []) {
    if (s.state !== 'error' && s.state !== 'quiet') continue
    const lastMs = s.last ? Date.parse(s.last) : NaN
    const lastActivityAt = Number.isFinite(lastMs) ? lastMs : null
    const daysSilent = lastActivityAt !== null ? Math.max(0, Math.floor((now - lastActivityAt) / 86_400_000)) : null
    out.push({
      entityKind: 'information_source',
      id: s.id,
      name: s.name,
      provider: s.kind,
      kind: s.kind,
      reason: s.state === 'error' ? 'error' : 'stale',
      state: s.state,
      lastActivityAt,
      daysSilent,
      errorCode: null,
      errorMessage: s.note ?? null,
    })
  }
  return out
}

export async function fetchWeeklyDigest(
  opts: { days?: number; silentHours?: number; timezone?: string } = {},
  client: Pick<HubClient, 'get'> = hubClient,
): Promise<WeeklyDigestResponse> {
  const raw = await client.get<unknown>('/api/v1/digest/weekly', {
    query: {
      ...(opts.days !== undefined ? { days: opts.days } : {}),
      ...(opts.silentHours !== undefined ? { silentHours: opts.silentHours } : {}),
      ...(opts.timezone ? { timezone: opts.timezone } : {}),
    },
  })
  return parseWeeklyDigest(raw)
}

export async function exportWeeklyDigest(
  body: { days?: number; silentHours?: number; timezone?: string; lang?: Lang } = {},
  client: Pick<HubClient, 'post'> = hubClient,
): Promise<WeeklyDigestExportResult> {
  const raw = await client.post<unknown>('/api/v1/digest/weekly/export', body)
  const o = isObj(raw) ? raw : {}
  return {
    ok: true,
    path: str(o.path) ?? '',
    revision: num(o.revision) ?? 1,
    changesetId: str(o.changesetId) ?? null,
  }
}

export interface LiveWeeklyDigestState {
  data: WeeklyDigestResponse | null
  loading: boolean
  error: ApiError | null
  refresh: () => Promise<void>
}

export function useWeeklyDigest(days = 7, enabled = true): LiveWeeklyDigestState {
  const hub = useHub()
  const reportsEnabled = usePluginEnabled('anywhere.reports')
  const on = hub !== null && enabled && reportsEnabled
  const timezone = useMemo(() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined } catch { return undefined }
  }, [])
  const c = useCached<WeeklyDigestResponse | null>(
    `live:${hubKey(hub)}:weekly-digest:${days}`,
    async () => {
      try {
        return await fetchWeeklyDigest({ days, timezone })
      } catch (err) {
        if (isApiError(err) && (err.status === 404 || err.code === 'E_PLUGIN_DISABLED')) return null
        throw err
      }
    },
    { ttl: 15_000, enabled: on },
  )

  useEffect(() => {
    if (!on) return
    const stream = clientStream()
    let prev = stream.state
    let due: number | null = null
    const schedule = (delayMs = 300) => {
      if (due !== null) return
      due = window.setTimeout(() => { due = null; void c.refresh() }, delayMs)
    }
    const offInbox = stream.subscribeInbox(() => schedule())
    const offReset = stream.subscribeReset(() => schedule(2_000))
    const offState = stream.onState((st) => {
      if (st === 'live' && prev !== 'live' && stream.shouldReconcileRest()) schedule(2_000)
      prev = st
    })
    const offFrame = stream.subscribe((frame) => {
      if (frame.msg.type === 'event' && frame.msg.event.kind === 'doc_written') schedule()
    })
    return () => {
      offInbox()
      offReset()
      offState()
      offFrame()
      if (due !== null) window.clearTimeout(due)
    }
  }, [on, c.refresh])

  const err = c.error == null ? null : isApiError(c.error) ? c.error : new ApiError('E_NETWORK', 'hub unreachable')
  return {
    data: on ? (c.data ?? null) : null,
    loading: on && c.data === undefined && !c.error,
    error: err,
    refresh: c.refresh,
  }
}
