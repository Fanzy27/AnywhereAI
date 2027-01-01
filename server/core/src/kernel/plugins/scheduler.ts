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
import type { Db } from '../../db/pool.ts'
import type { Log } from '../../util/logger.ts'
import { localCronClock, matchesCronInTimezone, minCronIntervalMinutes, parseCronExpression } from '../../util/cron.ts'
import { wrapUntrustedData } from '../taint.ts'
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
  db?: Db | undefined
  log?: Log | undefined
  now?: () => number
  isQuietHours?: () => boolean | Promise<boolean>
  /** Authoritative IANA timezone resolver (wired to `proactivity.timezone`; defaults to `'Asia/Shanghai'`). */
  getTimezone?: () => string | Promise<string>
  /** Wake sink for `botTemplates[].triggers[kind='schedule']` (routes through `ChiefWakes`). */
  wakeTemplateBot?: (input: {
    pluginId: string
    targetBotId: string
    dedupeKey: string
    text: string
    priority?: number
    payload?: Record<string, unknown>
    taintLevel: 'trusted_metadata' | 'user_local' | 'external_untrusted'
    cascadeDepth: number
  }) => Promise<unknown>
  /** Minimum interval floor in ms (defaults to 5_000 in prod; can be lowered in unit tests). */
  minIntervalMs?: number
  /** Cron poll cadence in ms (defaults to 30_000). */
  cronTickMs?: number
}

export function matchesCronExpression(cron: string, date: Date, timeZone?: string): boolean {
  const spec = parseCronExpression(cron)
  if (!spec) return false
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  return matchesCronInTimezone(spec, date.getTime(), tz)
}

const THIRD_PARTY_CRON_MIN_INTERVAL_MIN = 5

export class PluginSchedulerService {
  private readonly plugins: PluginManager
  private readonly db: Db | undefined
  private readonly log: Log | undefined
  private readonly now: () => number
  private readonly isQuietHours: () => boolean | Promise<boolean>
  private readonly getTimezone: () => string | Promise<string>
  private readonly wakeTemplateBot: PluginSchedulerDeps['wakeTemplateBot']
  private readonly minIntervalMs: number
  private readonly cronTickMs: number
  private readonly jobs = new Map<string, ActiveJobEntry>()
  private readonly lastTemplateCronMinute = new Map<string, string>()
  private cronTimer: ReturnType<typeof setInterval> | undefined
  private unsubLifecycle: (() => void) | undefined
  private started = false

  constructor(deps: PluginSchedulerDeps) {
    this.plugins = deps.plugins
    this.db = deps.db
    this.log = deps.log
    this.now = deps.now ?? Date.now
    this.isQuietHours = deps.isQuietHours ?? (() => false)
    this.getTimezone = deps.getTimezone ?? (() => 'Asia/Shanghai')
    this.wakeTemplateBot = deps.wakeTemplateBot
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
      void this.tickCronJobs().catch(() => undefined)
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

  /** Reconcile active job timers against currently enabled plugins (both out-of-proc sidecars & in-process handlers). */
  sync(): void {
    const desiredKeys = new Set<string>()
    for (const rec of this.plugins.listPlugins({ includeUninstalled: false })) {
      if (!rec.enabled) continue
      const isSidecar = rec.runtimeKind === 'out-of-proc-sidecar'
      const perms = rec.manifest.permissions ?? []
      if (!perms.some((p) => p === 'scheduler:jobs')) continue
      for (const decl of rec.manifest.contributes?.scheduledJobs ?? []) {
        if (!decl || typeof decl.id !== 'string' || typeof decl.method !== 'string') continue
        const hasInProc = !isSidecar && typeof this.plugins.getScheduledJobHandler === 'function' && (
          this.plugins.getScheduledJobHandler(rec.pluginId, decl.method) !== undefined
          || this.plugins.getScheduledJobHandler(rec.pluginId, decl.id) !== undefined
        )
        if (!isSidecar && !hasInProc) continue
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

  /** Evaluate timezone-aware cron jobs + `botTemplates[].triggers[kind='schedule']` once (deterministic hook for tests & timer). */
  async tickCronJobs(overrideNowMs?: number): Promise<{ jobsTriggered: number; templateTriggersFired: number }> {
    const nowMs = overrideNowMs ?? this.now()
    let tz = 'Asia/Shanghai'
    try {
      const resolved = await Promise.resolve(this.getTimezone())
      if (typeof resolved === 'string' && resolved.trim() !== '') tz = resolved.trim()
    } catch { /* fallback to Asia/Shanghai */ }
    const clk = localCronClock(nowMs, tz)
    const minuteKey = `${clk.minuteKey}@${tz}`

    let jobsTriggered = 0
    for (const entry of this.jobs.values()) {
      if (!entry.cron || entry.intervalMs !== undefined) continue
      if (entry.lastCronMinuteKey === minuteKey) continue
      const spec = parseCronExpression(entry.cron)
      if (!spec || !matchesCronInTimezone(spec, nowMs, tz)) continue
      entry.lastCronMinuteKey = minuteKey
      jobsTriggered++
      void this.executeEntry(entry)
    }

    const templateTriggersFired = await this.tickBotTemplateScheduleTriggers(nowMs, tz, minuteKey)
    return { jobsTriggered, templateTriggersFired }
  }

  private async tickBotTemplateScheduleTriggers(nowMs: number, tz: string, minuteKey: string): Promise<number> {
    if (!this.db || !this.wakeTemplateBot) return 0
    let fired = 0
    for (const rec of this.plugins.listPlugins({ includeUninstalled: false })) {
      if (!rec.enabled) continue
      const templates = rec.manifest.contributes?.botTemplates ?? []
      if (templates.length === 0) continue
      const isOfficial = rec.trustTier === 'official'
      for (const tpl of templates) {
        const triggers = (tpl.triggers ?? []).filter(
          (tr): tr is { kind: 'schedule'; defaultCron: string; configurable: boolean } =>
            tr.kind === 'schedule' && typeof tr.defaultCron === 'string' && tr.defaultCron.trim() !== '',
        )
        if (triggers.length === 0) continue
        const templateId = `${rec.pluginId}:${tpl.key}`
        for (let idx = 0; idx < triggers.length; idx++) {
          const tr = triggers[idx]!
          const cron = tr.defaultCron.trim()
          const spec = parseCronExpression(cron)
          if (!spec) continue
          // Enforce >= 5 min floor on third-party template schedule triggers to prevent wake spam.
          if (!isOfficial) {
            const minGap = minCronIntervalMinutes(spec)
            if (minGap < THIRD_PARTY_CRON_MIN_INTERVAL_MIN) continue
          }
          const trigKey = `${templateId}:sched:${String(idx)}:${cron}`
          if (this.lastTemplateCronMinute.get(trigKey) === minuteKey) continue
          if (!matchesCronInTimezone(spec, nowMs, tz)) continue
          if (await Promise.resolve(this.isQuietHours()).catch(() => false)) continue

          // Exclude legacy built-in system workers (`monitor` / `reporter`) whose schedules are owned by
          // `ExtractionWorker` and `PeriodicReportRunner` so they never double-wake on generic template ticks.
          const activeBots = (await this.db.query<{ id: string }>(
            `SELECT id FROM bots WHERE template_id = $1 AND status = 'active' AND kind NOT IN ('monitor', 'reporter') ORDER BY created_at ASC LIMIT 20`,
            [templateId],
          ).catch(() => ({ rows: [] as Array<{ id: string }> }))).rows
          if (activeBots.length === 0) continue

          this.lastTemplateCronMinute.set(trigKey, minuteKey)
          while (this.lastTemplateCronMinute.size > 512) {
            const oldest = this.lastTemplateCronMinute.keys().next().value
            if (oldest === undefined) break
            this.lastTemplateCronMinute.delete(oldest)
          }

          const taintLevel = isOfficial ? 'user_local' as const : 'external_untrusted' as const
          const rawPrompt = `Scheduled trigger (${cron}) for template ${templateId}`
          const text = taintLevel === 'external_untrusted'
            ? `[Plugin Schedule Trigger: ${rec.pluginId}]\n${wrapUntrustedData(rawPrompt, { source: `plugin_schedule:${rec.pluginId}`, id: minuteKey })}`
            : `[Plugin Schedule Trigger: ${rec.pluginId}]\n${rawPrompt}`

          for (const bot of activeBots) {
            await this.wakeTemplateBot({
              pluginId: rec.pluginId,
              targetBotId: bot.id,
              dedupeKey: `tplsched:${bot.id}:${String(idx)}:${minuteKey}`.slice(0, 180),
              text: text.slice(0, 11_500),
              priority: isOfficial ? 65 : 60,
              payload: {
                templateId,
                triggerKind: 'schedule',
                cron,
                timezone: tz,
                sourcePluginId: rec.pluginId,
                taintLevel,
              },
              taintLevel,
              cascadeDepth: 1,
            }).catch((err: unknown) => {
              this.log?.warn({ pluginId: rec.pluginId, botId: bot.id, err: err instanceof Error ? err.message : String(err) }, 'template schedule wake failed')
            })
            fired++
          }
        }
      }
    }
    return fired
  }

  private async executeEntry(entry: ActiveJobEntry, opts: { force?: boolean } = {}): Promise<unknown> {
    if (!this.plugins.isEnabled(entry.pluginId)) return { skipped: 'disabled' }
    if (!opts.force && entry.respectQuietHours && (await Promise.resolve(this.isQuietHours()).catch(() => false))) {
      return { skipped: 'quiet_hours' }
    }
    if (entry.running) return { skipped: 'already_running' }
    const inProcHandler = typeof this.plugins.getScheduledJobHandler === 'function'
      ? (this.plugins.getScheduledJobHandler(entry.pluginId, entry.method)
        ?? this.plugins.getScheduledJobHandler(entry.pluginId, entry.jobId))
      : undefined
    const sidecars = this.plugins.sidecars
    if (!inProcHandler && !sidecars) return { skipped: 'no_runner' }
    entry.running = true
    try {
      const res = inProcHandler
        ? await inProcHandler({ jobId: entry.jobId, method: entry.method })
        : await sidecars!.callMethod(entry.pluginId, 'scheduler.run', {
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
