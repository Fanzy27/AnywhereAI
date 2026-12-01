/**
 * Periodic report worker API & global read-only drawer controller.
 * Fetches linked `报告员` worker sessions for documents (journals, weekly/monthly reviews, synced project docs)
 * and recent periodic report runs for Settings, and coordinates the global read-only `ReportWorkerDrawer`.
 */
import { hubClient } from './index'
import { getHub } from './hub'

export type ReportKind = 'morning_brief' | 'evening_brief' | 'daily_digest' | 'weekly_review' | 'monthly_review'
export type ReportScopeKind = 'daily' | 'weekly' | 'monthly'
export type ReportHandoffStatus =
  | 'acked'
  | 'delivered'
  | 'pending'
  | 'deferred'
  | 'expired'
  | 'failed'
  | 'dropped'
  | 'skipped'
  | 'missing'

export interface DocUpdateRef {
  path: string
  title?: string
  change_summary?: string
}

export interface ReportHandoffFields {
  handoffWakeId?: number | null
  handoffStatus?: ReportHandoffStatus | null
  handoffError?: string | null
  handoffAttempts?: number
  handoffAvailableAt?: number | null
  handoffAckedAt?: number | null
  canRetryHandoff?: boolean
}

export interface ReportWorkerRun extends ReportHandoffFields {
  id: string
  reportKind: ReportKind
  periodKey: string
  state: 'running' | 'delivered' | 'failed'
  headline: string | null
  docsUpdated: DocUpdateRef[]
  startedAt: number
  deliveredAt: number | null
  error: string | null
}

export interface ReportWorkerSummary {
  scopeKey: string
  scopeKind: ReportScopeKind
  periodLabel: string
  timezone: string
  sessionId: string
  state: 'active' | 'archived' | 'failed'
  reportsIncluded: string[]
  targetDocPath: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  runs: ReportWorkerRun[]
}

export interface RecentReportItem extends ReportHandoffFields {
  id: string
  scopeKey: string
  scopeKind: ReportScopeKind
  periodKey: string
  reportKind: ReportKind
  workerSessionId: string | null
  workerState: string | null
  targetDocPath: string | null
  state: 'running' | 'delivered' | 'failed'
  headline: string | null
  docsUpdated: DocUpdateRef[]
  startedAt: number
  deliveredAt: number | null
  error: string | null
}

export async function retryReportHandoff(runId: string): Promise<{ ok: true; run_id: string; wake_id: number; handoff_status: string }> {
  return hubClient.post<{ ok: true; run_id: string; wake_id: number; handoff_status: string }>(`/api/v1/reports/${encodeURIComponent(runId)}/retry-handoff`)
}

export async function fetchReportWorkers(filter: {
  docPath?: string
  scopeKind?: ReportScopeKind
  period?: string
  limit?: number
} = {}): Promise<ReportWorkerSummary[]> {
  if (!getHub()) return []
  const query: Record<string, string | number | undefined> = {
    doc_path: filter.docPath,
    scope_kind: filter.scopeKind,
    period: filter.period,
    limit: filter.limit,
  }
  const r = await hubClient.get<{ workers?: ReportWorkerSummary[] }>('/api/v1/reports/workers', { query })
  return Array.isArray(r.workers) ? r.workers : []
}

export async function fetchRecentReports(limit = 30): Promise<RecentReportItem[]> {
  if (!getHub()) return []
  const r = await hubClient.get<{ reports?: RecentReportItem[] }>('/api/v1/reports/recent', { query: { limit } })
  return Array.isArray(r.reports) ? r.reports : []
}

// ── global read-only worker drawer pub/sub ──────────────────────────────────────────────────────────────────
export interface WorkerDrawerTarget {
  sessionId: string
  title?: string
  scopeKind?: ReportScopeKind
  periodLabel?: string
  reportsIncluded?: string[]
  targetDocPath?: string | null
  workerState?: string | null
}

type Listener = (target: WorkerDrawerTarget | null) => void
let currentTarget: WorkerDrawerTarget | null = null
const listeners = new Set<Listener>()

export function openWorkerDrawer(sessionId: string, meta: Omit<WorkerDrawerTarget, 'sessionId'> = {}): void {
  const sid = sessionId.trim()
  if (!sid) return
  currentTarget = { sessionId: sid, ...meta }
  for (const fn of listeners) fn(currentTarget)
}

export function closeWorkerDrawer(): void {
  if (currentTarget === null) return
  currentTarget = null
  for (const fn of listeners) fn(null)
}

export function subscribeWorkerDrawer(fn: Listener): () => void {
  listeners.add(fn)
  fn(currentTarget)
  return () => { listeners.delete(fn) }
}
