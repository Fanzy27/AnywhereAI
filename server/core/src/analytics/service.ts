/**
 * Background AnalyticsService: coordinates non-blocking event recording, SessionStore observation,
 * idempotent startup backfill, and periodic materialized snapshot persistence (DB + ${AA_DATA_DIR}/analytics/).
 * Own work. Completely fail-open: errors are logged and swallowed so primary platform behavior is never affected.
 */
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore } from '../store/sessions.ts'
import { AnalyticsRecorder } from './recorder.ts'
import {
  backfillFromExistingData,
  buildSummary,
  exportBundle,
  refreshSnapshots,
  type BackfillResult,
  type RefreshSnapshotResult,
} from './aggregator.ts'
import type { AnalyticsExportBundle, BuildSummaryOptions, ExportBundleOptions, SummaryReport } from './types.ts'

export interface AnalyticsServiceDeps {
  db: Db
  cfg: Config
  log: Log
  store?: SessionStore | undefined
  now?: (() => number) | undefined
}

export class AnalyticsService {
  readonly recorder: AnalyticsRecorder
  private readonly db: Db
  private readonly cfg: Config
  private readonly log: Log
  private readonly store: SessionStore | undefined
  private readonly now: () => number
  private offStore: (() => void) | undefined
  private bootTimer: ReturnType<typeof setTimeout> | undefined
  private snapshotTimer: ReturnType<typeof setInterval> | undefined
  private snapshotRunning = false
  private stopped = false

  constructor(deps: AnalyticsServiceDeps) {
    this.db = deps.db
    this.cfg = deps.cfg
    this.log = deps.log
    this.store = deps.store
    this.now = deps.now ?? Date.now
    this.recorder = new AnalyticsRecorder({
      db: deps.db,
      log: deps.log,
      enabled: deps.cfg.AA_ANALYTICS_ENABLED,
      now: deps.now,
    })
  }

  get enabled(): boolean { return this.cfg.AA_ANALYTICS_ENABLED }

  /** Attach SessionStore listener and schedule background backfill + periodic snapshot rollups. Never blocks boot. */
  start(): void {
    if (!this.enabled || this.stopped) return
    if (this.store && !this.offStore) {
      this.offStore = this.store.addListener({
        onEvents: (c) => this.recorder.recordSessionEvents(c.sessionId, c.events, c.meta),
      })
    }
    if (this.bootTimer === undefined) {
      this.bootTimer = setTimeout(() => {
        this.bootTimer = undefined
        if (this.stopped) return
        void this.runBackfillAndSnapshot().catch((err: unknown) => {
          this.log.warn({ err: (err as Error).message }, 'analytics startup backfill/snapshot failed (ignored)')
        })
      }, this.cfg.AA_ANALYTICS_BACKFILL_DELAY_MS)
      this.bootTimer.unref?.()
    }
    if (this.snapshotTimer === undefined) {
      this.snapshotTimer = setInterval(() => {
        if (this.stopped) return
        void this.refreshSnapshotsSafe()
      }, this.cfg.AA_ANALYTICS_SNAPSHOT_INTERVAL_MS)
      this.snapshotTimer.unref?.()
    }
  }

  /** Clean shutdown: stop timers, detach listener, and drain pending writes with a bounded timeout. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.bootTimer !== undefined) { clearTimeout(this.bootTimer); this.bootTimer = undefined }
    if (this.snapshotTimer !== undefined) { clearInterval(this.snapshotTimer); this.snapshotTimer = undefined }
    this.offStore?.()
    this.offStore = undefined
    await this.recorder.flush(3_000).catch(() => undefined)
  }

  /** Wait for all currently queued analytics writes to complete (used in tests and before manual exports). */
  async flush(timeoutMs = 5_000): Promise<void> {
    await this.recorder.flush(timeoutMs)
  }

  async backfill(): Promise<BackfillResult> {
    await this.recorder.flush()
    return backfillFromExistingData(this.db, this.log, this.now())
  }

  async refreshSnapshots(): Promise<RefreshSnapshotResult> {
    await this.recorder.flush()
    return refreshSnapshots(this.db, this.cfg, this.log, this.now())
  }

  async buildSummary(opts: BuildSummaryOptions = {}): Promise<SummaryReport> {
    await this.recorder.flush()
    return buildSummary(this.db, { now: this.now(), ...opts })
  }

  async exportBundle(opts: ExportBundleOptions = {}): Promise<AnalyticsExportBundle> {
    await this.recorder.flush()
    return exportBundle(this.db, { now: this.now(), ...opts })
  }

  private async runBackfillAndSnapshot(): Promise<void> {
    if (this.stopped) return
    await this.backfill()
    if (this.stopped) return
    await this.refreshSnapshotsSafe()
  }

  private async refreshSnapshotsSafe(): Promise<void> {
    if (this.snapshotRunning || this.stopped) return
    this.snapshotRunning = true
    try {
      await refreshSnapshots(this.db, this.cfg, this.log, this.now())
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'analytics periodic snapshot failed (ignored)')
    } finally {
      this.snapshotRunning = false
    }
  }

  // ── Thin fail-open delegates to recorder (safe to call from any hot path) ─────────────────────────────────
  recordEvent: AnalyticsRecorder['recordEvent'] = (e) => { try { this.recorder.recordEvent(e) } catch { /* ignore */ } }
  recordSessionAnswer: AnalyticsRecorder['recordSessionAnswer'] = (i) => { try { this.recorder.recordSessionAnswer(i) } catch { /* ignore */ } }
  recordCandidatesInserted: AnalyticsRecorder['recordCandidatesInserted'] = (i) => { try { this.recorder.recordCandidatesInserted(i) } catch { /* ignore */ } }
  recordCandidateDecision: AnalyticsRecorder['recordCandidateDecision'] = (i) => { try { this.recorder.recordCandidateDecision(i) } catch { /* ignore */ } }
  recordTaskCandidateResolution: AnalyticsRecorder['recordTaskCandidateResolution'] = (i) => { try { this.recorder.recordTaskCandidateResolution(i) } catch { /* ignore */ } }
  recordWindowOutcome: AnalyticsRecorder['recordWindowOutcome'] = (i) => { try { this.recorder.recordWindowOutcome(i) } catch { /* ignore */ } }
  recordProposalCreated: AnalyticsRecorder['recordProposalCreated'] = (i) => { try { this.recorder.recordProposalCreated(i) } catch { /* ignore */ } }
  recordProposalDecision: AnalyticsRecorder['recordProposalDecision'] = (i) => { try { this.recorder.recordProposalDecision(i) } catch { /* ignore */ } }
  recordAcceptanceCreated: AnalyticsRecorder['recordAcceptanceCreated'] = (i) => { try { this.recorder.recordAcceptanceCreated(i) } catch { /* ignore */ } }
  recordAcceptanceDecision: AnalyticsRecorder['recordAcceptanceDecision'] = (i) => { try { this.recorder.recordAcceptanceDecision(i) } catch { /* ignore */ } }
  recordTaskReviewRequested: AnalyticsRecorder['recordTaskReviewRequested'] = (i) => { try { this.recorder.recordTaskReviewRequested(i) } catch { /* ignore */ } }
  recordTaskReviewDecision: AnalyticsRecorder['recordTaskReviewDecision'] = (i) => { try { this.recorder.recordTaskReviewDecision(i) } catch { /* ignore */ } }
  recordDocApprovalRequired: AnalyticsRecorder['recordDocApprovalRequired'] = (i) => { try { this.recorder.recordDocApprovalRequired(i) } catch { /* ignore */ } }
  recordDocApprovalGranted: AnalyticsRecorder['recordDocApprovalGranted'] = (i) => { try { this.recorder.recordDocApprovalGranted(i) } catch { /* ignore */ } }
  recordDocCommit: AnalyticsRecorder['recordDocCommit'] = (i) => { try { this.recorder.recordDocCommit(i) } catch { /* ignore */ } }
  recordDocCommitFailed: AnalyticsRecorder['recordDocCommitFailed'] = (i) => { try { this.recorder.recordDocCommitFailed(i) } catch { /* ignore */ } }
  recordDocReverted: AnalyticsRecorder['recordDocReverted'] = (i) => { try { this.recorder.recordDocReverted(i) } catch { /* ignore */ } }
  recordSessionLifecycle: AnalyticsRecorder['recordSessionLifecycle'] = (i) => { try { this.recorder.recordSessionLifecycle(i) } catch { /* ignore */ } }
  recordChiefToolCall: AnalyticsRecorder['recordChiefToolCall'] = (i) => { try { this.recorder.recordChiefToolCall(i) } catch { /* ignore */ } }
  recordReportDelivered: AnalyticsRecorder['recordReportDelivered'] = (i) => { try { this.recorder.recordReportDelivered(i) } catch { /* ignore */ } }
}
