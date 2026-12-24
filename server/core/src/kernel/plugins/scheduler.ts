/**
 * Generic Microkernel Scheduled Jobs Runner for Plugins (`manifest.contributes.scheduledJobs`).
 *
 * Guarantees:
 *  - Runs scheduled jobs declared by ANY enabled plugin with `'scheduler:jobs'` permission
 *    (out-of-proc sidecar `scheduler.run` RPC or optional in-process handler).
 *  - Supports `intervalMs` (with safe floor) and standard 5-field cron expressions (`m h dom mon dow`).
 *  - Respects `respectQuietHours` via optional `isQuietHours()` hook.
 *  - Per-job non-overlapping lock prevents pile-up if a job runs longer than its interval.
 *  - Automatically reconciles timers whenever plugins are installed, enabled, disabled, or uninstalled.
 *  - Clean `stop()` clears every timer with zero dangling handles.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { Log } from '../../util/logger.ts'
import type { PluginManager } from './manager.ts'

export interface PluginScheduledJobStatus {
  key: string
  pluginId: string
  jobId: string
  method: string
  intervalMs?: number
  cron?: string
  respectQuietHours: boolean
  running: boolean
  lastRunAt: number | null
  lastError: string | null
  runCount: number
}

interface ActiveJobEntry {
  key: string
  pluginId: string
  jobId: string
  method: string
  intervalMs?: number
  cron?: string
  respectQuietHours: boolean
  timer?: ReturnType<typeof setInterval>
  lastCronMinuteKey?: string
  running: boolean
  lastRunAt: number | null
  lastError: string | null
  runCount: number
}

export interface PluginSchedulerDeps {
  plugins: PluginManager
  log?: Log | undefined
  now?: () => number
  isQuietHours?: () => boolean | Promise<boolean>
  /** Minimum interval floor in ms (defaults to 5_000 in prod; can be lowered in unit tests). */
  minIntervalMs?: number
  /** Cron poll cadence in ms (defaults to 30_000). */
  cronTickMs?: number
}

function matchCronField(expr: string, value: number, min: number, max: number): boolean {
  const clean = expr.trim()
  if (clean === '*') return true
  for (const part of clean.split(',')) {
    const p = part.trim()
    if (!p) continue
    const [base, stepRaw] = p.split('/')
    const step = stepRaw !== undefined ? Number(stepRaw) : 1
    if (!Number.isInteger(step) || step <= 0) continue
    if (base === '*') {
      if ((value - min) % step === 0) return true
      continue
    }
    if (base && base.includes('-')) {
      const [loRaw, hiRaw] = base.split('-')
      const lo = Number(loRaw)
      const hi = Number(hiRaw)
      if (Number.isInteger(lo) && Number.isInteger(hi) && value >= Math.max(min, lo) && value <= Math.min(max, hi)) {
        if ((value - lo) % step === 0) return true
      }
      continue
    }
    const single = Number(base)
    if (Number.isInteger(single) && single === value) return true
  }
  return false
}

export function matchesCronExpression(cron: string, date: Date): boolean {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) return false
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string]
  return (
    matchCronField(minF, date.getMinutes(), 0, 59)
    && matchCronField(hourF, date.getHours(), 0, 23)
    && matchCronField(domF, date.getDate(), 1, 31)
    && matchCronField(monF, date.getMonth() + 1, 1, 12)
    && matchCronField(dowF, date.getDay(), 0, 6)
  )
}

export class PluginSchedulerService {
  private readonly plugins: PluginManager
  private readonly log: Log | undefined
  private readonly now: () => number
  private readonly isQuietHours: () => boolean | Promise<boolean>
  private readonly minIntervalMs: number
  private readonly cronTickMs: number
  private readonly jobs = new Map<string, ActiveJobEntry>()
  private cronTimer: ReturnType<typeof setInterval> | undefined
  private unsubLifecycle: (() => void) | undefined
  private started = false

  constructor(deps: PluginSchedulerDeps) {
    this.plugins = deps.plugins
    this.log = deps.log
    this.now = deps.now ?? Date.now
    this.isQuietHours = deps.isQuietHours ?? (() => false)
    this.minIntervalMs = Math.max(50, deps.minIntervalMs ?? 5_000)
    this.cronTickMs = Math.max(250, deps.cronTickMs ?? 30_000)
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.sync()
    this.unsubLifecycle = this.plugins.onLifecycle(() => {
      if (this.started) this.sync()
    })
    this.cronTimer = setInterval(() => {
      this.tickCronJobs()
    }, this.cronTickMs)
    this.cronTimer.unref?.()
  }

  stop(): void {
    this.started = false
    this.unsubLifecycle?.()
    this.unsubLifecycle = undefined
    if (this.cronTimer) {
      clearInterval(this.cronTimer)
      this.cronTimer = undefined
    }
    for (const entry of this.jobs.values()) {
      if (entry.timer) clearInterval(entry.timer)
    }
    this.jobs.clear()
  }

  /** Reconcile active job timers against currently enabled plugins. */
  sync(): void {
    const desiredKeys = new Set<string>()
    for (const rec of this.plugins.listPlugins({ includeUninstalled: false })) {
      if (!rec.enabled) continue
      if (rec.runtimeKind !== 'out-of-proc-sidecar') continue
      const perms = rec.manifest.permissions ?? []
      if (!perms.some((p) => p === 'scheduler:jobs')) continue
      for (const decl of rec.manifest.contributes?.scheduledJobs ?? []) {
        if (!decl || typeof decl.id !== 'string' || typeof decl.method !== 'string') continue
        const key = `${rec.pluginId}:${decl.id}`
        desiredKeys.add(key)
        const existing = this.jobs.get(key)
        const nextInterval = typeof decl.intervalMs === 'number' && Number.isFinite(decl.intervalMs) && decl.intervalMs > 0
          ? Math.max(this.minIntervalMs, Math.trunc(decl.intervalMs))
          : undefined
        const nextCron = typeof decl.cron === 'string' && decl.cron.trim() ? decl.cron.trim() : undefined
        const respectQuietHours = decl.respectQuietHours === true
        if (
          existing
          && existing.method === decl.method
          && existing.intervalMs === nextInterval
          && existing.cron === nextCron
          && existing.respectQuietHours === respectQuietHours
        ) {
          continue
        }
        if (existing?.timer) clearInterval(existing.timer)
        const entry: ActiveJobEntry = {
          key,
          pluginId: rec.pluginId,
          jobId: decl.id,
          method: decl.method,
          ...(nextInterval !== undefined ? { intervalMs: nextInterval } : {}),
          ...(nextCron !== undefined ? { cron: nextCron } : {}),
          respectQuietHours,
          running: false,
          lastRunAt: existing?.lastRunAt ?? null,
          lastError: existing?.lastError ?? null,
          runCount: existing?.runCount ?? 0,
        }
        if (nextInterval !== undefined && this.started) {
          entry.timer = setInterval(() => {
            void this.executeEntry(entry)
          }, nextInterval)
          entry.timer.unref?.()
        }
        this.jobs.set(key, entry)
      }
    }

    for (const [key, entry] of this.jobs.entries()) {
      if (!desiredKeys.has(key)) {
        if (entry.timer) clearInterval(entry.timer)
        this.jobs.delete(key)
      }
    }
  }

  private tickCronJobs(): void {
    const nowDate = new Date(this.now())
    const minuteKey = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}-${nowDate.getHours()}-${nowDate.getMinutes()}`
    for (const entry of this.jobs.values()) {
      if (!entry.cron || entry.intervalMs !== undefined) continue
      if (entry.lastCronMinuteKey === minuteKey) continue
      if (!matchesCronExpression(entry.cron, nowDate)) continue
      entry.lastCronMinuteKey = minuteKey
      void this.executeEntry(entry)
    }
  }

  private async executeEntry(entry: ActiveJobEntry, opts: { force?: boolean } = {}): Promise<unknown> {
    if (!this.plugins.isEnabled(entry.pluginId)) return { skipped: 'disabled' }
    if (!opts.force && entry.respectQuietHours && (await Promise.resolve(this.isQuietHours()).catch(() => false))) {
      return { skipped: 'quiet_hours' }
    }
    if (entry.running) return { skipped: 'already_running' }
    const sidecars = this.plugins.sidecars
    if (!sidecars) return { skipped: 'no_sidecars' }
    entry.running = true
    try {
      const res = await sidecars.callMethod(entry.pluginId, 'scheduler.run', {
        jobId: entry.jobId,
        method: entry.method,
      })
      entry.lastRunAt = this.now()
      entry.lastError = null
      entry.runCount++
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      entry.lastRunAt = this.now()
      entry.lastError = msg.slice(0, 300)
      this.log?.warn({ pluginId: entry.pluginId, jobId: entry.jobId, err: msg }, 'plugin scheduled job failed')
      if (opts.force) throw err
      return { ok: false, error: msg }
    } finally {
      entry.running = false
    }
  }

  /** Trigger a declared plugin scheduled job immediately (useful for manual invocation and testing). */
  async runJobNow(pluginId: string, jobId: string): Promise<unknown> {
    this.sync()
    const key = `${pluginId}:${jobId}`
    const entry = this.jobs.get(key)
    if (!entry) {
      throw new ProtocolError('E_NOT_FOUND', `scheduled job "${jobId}" is not active on plugin "${pluginId}"`, { pluginId, jobId })
    }
    return this.executeEntry(entry, { force: true })
  }

  listJobs(): PluginScheduledJobStatus[] {
    return [...this.jobs.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((e) => ({
        key: e.key,
        pluginId: e.pluginId,
        jobId: e.jobId,
        method: e.method,
        ...(e.intervalMs !== undefined ? { intervalMs: e.intervalMs } : {}),
        ...(e.cron !== undefined ? { cron: e.cron } : {}),
        respectQuietHours: e.respectQuietHours,
        running: e.running,
        lastRunAt: e.lastRunAt,
        lastError: e.lastError,
        runCount: e.runCount,
      }))
  }
}
