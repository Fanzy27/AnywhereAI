/**
 * Shared cloud-connector runtime contracts and safe helper utilities. Own work.
 * Secrets are passed in-memory only and must never appear in logs, error messages, or persisted state.
 */
import type { EventInput, SourceMonitoring, SourceSubject, ConnectorState } from '../types.ts'
import type { z } from 'zod'
export {
  sleepAbortable,
  fetchSignal,
  parseRetryAfterMs,
  retryAfterOf,
  isRetryableHttpStatus,
  waitTransientRetry,
  safeErrMsg,
} from '../../util/http.ts'

export type NormalizedEvent = z.output<typeof EventInput>

export interface ConnectorTestResult {
  ok: boolean
  accountLabel?: string
  subjects: SourceSubject[]
  errorCode?: string
  detail?: string
}

export interface ConnectorSyncResult {
  subjects: SourceSubject[]
  events: NormalizedEvent[]
  statePatch?: Partial<ConnectorState>
}

export interface ConnectorRuntimeCtx {
  readonly sourceId: string
  readonly kind: string
  readonly provider: string
  readonly config: Record<string, unknown>
  readonly secret: Record<string, unknown>
  readonly monitoring: SourceMonitoring
  readonly state: ConnectorState
  readonly signal: AbortSignal
  readonly fetchFn: typeof fetch
  /** Ingest a batch of normalized events into Core (applies dedupe and monitoring scope). */
  ingest(events: NormalizedEvent[]): Promise<{ accepted: number; duplicates: number; filtered: number }>
  /** Publish discovered subjects into `source_subject_catalog`. */
  publishCatalog(subjects: SourceSubject[]): Promise<void>
  /** Report connector health / heartbeat back to `information_sources`. */
  heartbeat(status: 'ok' | 'error', errorCode?: string, message?: string | null): Promise<void>
  /** Persist updated connector state (cursors, accountLabel, lastSyncAt, etc.) atomically. */
  saveState(patch: Partial<ConnectorState>): Promise<ConnectorState>
  /** Merge refreshed OAuth tokens or rotated secrets into encrypted DB storage (never plaintext). */
  updateSecret(patch: Record<string, unknown>): Promise<void>
  /** Reload the latest encrypted secret from DB into `ctx.secret` (syncs tokens rotated by concurrent syncs). */
  reloadSecret?(): Promise<Record<string, unknown>>
  /** Serialize concurrent OAuth token refreshes for this source so single-use refresh tokens are never double-spent. */
  withSecretLock?<T>(fn: () => Promise<T>): Promise<T>
  /** Update in-memory + DB status badge. */
  setStatus(status: NonNullable<ConnectorState['status']>, message?: string | null): Promise<void>
  /** Reload latest monitoring scope / config from DB (so target toggles apply without restart). */
  reload(): Promise<{ monitoring: SourceMonitoring; config: Record<string, unknown>; state: ConnectorState; paused: boolean }>
  log: {
    info(obj: Record<string, unknown>, msg: string): void
    warn(obj: Record<string, unknown>, msg: string): void
    error(obj: Record<string, unknown>, msg: string): void
  }
}

export interface CloudConnector {
  readonly provider: string
  /** Verify credentials and discover initial subject catalog without persisting anything (persists rotated OAuth tokens if `onRefresh` is supplied). */
  test(
    config: Record<string, unknown>,
    secret: Record<string, unknown>,
    fetchFn?: typeof fetch,
    onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
  ): Promise<ConnectorTestResult>
  /** Pull an on-demand catalog + incremental sync pass. */
  syncOnce(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult>
  /** Long-running background monitor loop until `ctx.signal` is aborted. */
  run(ctx: ConnectorRuntimeCtx): Promise<void>
}

export function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v.trim() : fallback
}

export function num(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : fallback
}

export function toIsoMs(ms: number | undefined | null): string {
  const n = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : Date.now()
  return new Date(n).toISOString()
}

export function clampText(s: string, max = 90_000): string {
  const t = s.trim()
  if (t.length <= max) return t
  return t.slice(0, max - 1) + '…'
}
