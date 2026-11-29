/**
 * Chief assembly: digest + ledger + tasks + events + tool router + MCP, and the producers of wake-up events. Own work.
 *  events produced : turn_done (digest entry committed, carries the reply summary) | task_review / task_failed (a running task's session finished a turn)
 *                    | task_done (task_accept) | approval_waiting (session entered waiting_user) | agent_stuck (running, silent for a while)
 *  Device presence is NOT a wake event (bugfix-contract §3.8): it lives in `device_presence` and is read on demand by the board / `device_list`, so a
 *  flapping laptop never starts a model turn or lands a user-visible message in the Chief's conversation.
 */
import type { Hub } from '../hub/hub.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import { DigestService, type EntryEvent } from '../digest/service.ts'
import type { Summarizer } from '../digest/summarize.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import { MessageLedger } from './ledger.ts'
import { TaskService } from './tasks.ts'
import { ChiefEvents } from './events.ts'
import { ChiefWakes, wakeForEvent } from './wakes.ts'
import { ProactivitySettings } from './proactivity.ts'
import { Rules } from './rules.ts'
import { ToolRouter } from './tools.ts'
import { BrowserService } from '../browser/service.ts'
import { McpServer } from './mcp.ts'
import { completeDispatches, recoverDispatches } from './receipts.ts'

export class ChiefService {
  readonly digest: DigestService
  readonly ledger: MessageLedger
  readonly tasks: TaskService
  readonly events: ChiefEvents
  readonly wakes: ChiefWakes
  readonly proactivity: ProactivitySettings
  readonly rules: Rules
  readonly router: ToolRouter
  readonly mcp: McpServer
  /** Server-side browser for the Super Agent (persistent profile). */
  readonly browser: BrowserService
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly states = new Map<string, string>()
  private readonly stuck = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private offs: (() => void)[] = []
  private readonly deviceJobs = new Set<Promise<void>>()
  private readonly receiptJobs = new Set<Promise<void>>()
  private readonly now: () => number

  constructor(o: { hub: Hub; cfg: Config; log: Log; tokenize?: Tokenizer | undefined; summarizer?: Summarizer | undefined; now?: (() => number) | undefined }) {
    this.hub = o.hub; this.cfg = o.cfg; this.log = o.log; this.now = o.now ?? Date.now
    this.events = new ChiefEvents({ now: this.now, ...(o.hub.sseReplay ? { replay: o.hub.sseReplay } : {}) })
    this.proactivity = new ProactivitySettings(o.hub.db, o.log, this.now)
    this.rules = new Rules(o.hub.db, o.log, this.now)
    this.wakes = new ChiefWakes(o.hub.db, o.log, this.now, this.proactivity)
    this.events.setSink((ev) => {
      const input = wakeForEvent(ev); if (input !== undefined) void this.wakes.enqueue(input).catch((err: unknown) => this.log.warn({ err: (err as Error).message, kind: ev.kind }, 'wake enqueue failed'))
      void this.rules.fireEvent({ kind: ev.kind, ...(ev.taskId !== undefined ? { project: ev.taskId } : {}) }, { at: this.now(), dedupeSuffix: String(ev.id) }).then((actions) => { for (const a of actions) void this.wakes.enqueue(a) }).catch(() => undefined)
    })
    this.ledger = new MessageLedger(o.hub.db, this.now)
    this.tasks = new TaskService(o.hub.db, this.now)
    this.digest = new DigestService({
      db: o.hub.db, log: o.log, store: o.hub.store, tokenize: o.tokenize, summarizer: o.summarizer, now: o.now,
      offlineSince: (id) => o.hub.offlineSinceOf(id), offlineDegradedMs: o.cfg.AA_DIGEST_OFFLINE_DEGRADED_MIN * 60_000,
      onEntry: (e) => this.onEntry(e),
      callDevice: (deviceId, params) => o.hub.callDevice(deviceId, 'node.session.digest_pull', params, 30_000),
    })
    o.hub.digest = this.digest
    this.browser = new BrowserService({ dataDir: o.cfg.AA_DATA_DIR, log: o.log })
    this.router = new ToolRouter({ hub: o.hub, cfg: o.cfg, digest: this.digest, ledger: this.ledger, tasks: this.tasks, events: this.events, browser: this.browser, now: o.now, ...(o.tokenize ? { tokenize: o.tokenize } : {}) })
    this.mcp = new McpServer(this.router)
  }

  async start(): Promise<void> {
    await this.events.init()
    await this.digest.backfillHeads()
    await recoverDispatches(this.hub, this.events, this.ledger)
    this.offs.push(this.digest.attach())
    this.offs.push(this.hub.store.addListener({ onMeta: (m) => this.onMeta(m.id, m.state, m.privacy ?? 'normal', m.title, m.kind) }))
    this.offs.push(this.hub.onOnlineChange((id, online) => {
      const job = this.onDevice(id, online); this.deviceJobs.add(job)
      void job.finally(() => this.deviceJobs.delete(job))
    }))
    this.timer = setInterval(() => { void this.scanStuck() }, Math.max(1_000, Math.min(60_000, this.cfg.AA_CHIEF_STUCK_MIN * 60_000 / 3)))
    this.timer.unref()
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    for (const off of this.offs) off()
    this.offs = []
    await Promise.allSettled([...this.deviceJobs])
    await this.digest.idle()
    await Promise.allSettled([...this.receiptJobs])
    await this.events.flush()
    this.events.closeAll('shutdown')
    await this.browser.close()
  }

  async idle(): Promise<void> {
    await this.digest.idle()
    await Promise.allSettled([...this.receiptJobs])
  }

  private onEntry(e: EntryEvent): void {
    const job = (async () => {
      try {
        const priv = e.privacy !== 'normal'
        const receipts = await completeDispatches(this.hub,e,this.events,this.ledger)
        // only wake the Chief for work it did not do itself in a way that loops: everything is reported, the Chief filters by kind/task
        if (!receipts) this.events.emit({ kind: 'turn_done', sessionId: e.sessionId, ...(e.deviceId ? { deviceId: e.deviceId } : {}), ...(e.taskId ? { taskId: e.taskId } : {}),
          summary: `${e.agentId} finished a turn (${e.outcome})${priv ? '' : e.querySummary ? `: ${e.querySummary}` : ''}`.slice(0, 1_000),
          ...(!priv && e.replySummary ? { replySummary: e.replySummary } : {}), details: { turn: e.turn, outcome: e.outcome, startedBy: e.startedBy, privacy: e.privacy } })
        this.stuck.delete(e.sessionId)
        const ch = await this.tasks.onSessionTurn(e.sessionId, e.outcome, !priv && e.replySummary ? e.replySummary : undefined)
        if (ch) this.events.emit({ kind: ch.task.state === 'failed' ? 'task_failed' : 'task_review', sessionId: e.sessionId, taskId: ch.task.id, summary: `task ${ch.task.id} "${ch.task.title}" -> ${ch.task.state}`.slice(0, 1_000), ...(!priv && e.replySummary ? { replySummary: e.replySummary } : {}), details: { taskId: ch.task.id, origin: ch.task.origin } })
      } catch (err) { this.log.error({ err: (err as Error).message }, 'chief onEntry failed') }
    })()
    this.receiptJobs.add(job)
    void job.finally(() => this.receiptJobs.delete(job))
  }

  private onMeta(id: string, state: string, privacy: string, title: string, kind: string | undefined): void {
    if (kind === 'ask-fork') return
    const prev = this.states.get(id)
    this.states.set(id, state)
    if (this.states.size > 50_000) this.states.clear()
    if (state === 'waiting_user' && prev !== 'waiting_user') {
      this.events.emit({ kind: 'approval_waiting', sessionId: id, summary: `a session is waiting for an answer${privacy === 'normal' && title ? `: ${title}` : ''}`.slice(0, 1_000), details: { privacy } })
    }
    if (state !== 'running') this.stuck.delete(id)
  }

  private async onDevice(deviceId: string, online: boolean): Promise<void> {
    try {
      // Presence is persisted by the Hub (`device_presence`) and read on demand; it is deliberately not a Chief wake event.
      if (online) {
        const sessions = (await this.hub.db.query<{ id: string }>("SELECT id FROM sessions WHERE device_id=$1 AND kind='normal' AND worker=false ORDER BY id", [deviceId])).rows
        for (const session of sessions) {
          if (!this.hub.isOnline(deviceId)) break
          try { await this.digest.pullFromDevice(session.id) }
          catch (err) { this.log.warn({ deviceId, sessionId: session.id, code: (err as { code?: string }).code }, 'device digest catchup failed; retry on reconnect') }
        }
      }
    } catch (err) { this.log.error({ err: (err as Error).message }, 'chief onDevice failed') }
  }

  /** Running sessions without a new event for AA_CHIEF_STUCK_MIN minutes (once per stall). Excludes Chief's own session and offline devices. */
  async scanStuck(): Promise<number> {
    const cutoff = this.now() - this.cfg.AA_CHIEF_STUCK_MIN * 60_000
    const rows = (await this.hub.db.query<{ id: string; device_id: string | null; title: string; privacy: string; last_at: number }>(
      `SELECT id, device_id, title, privacy, last_at FROM sessions
        WHERE state='running' AND kind='normal' AND agent_id <> 'chief' AND worker=false AND last_at < $1 LIMIT 200`, [cutoff])).rows
    let n = 0
    for (const r of rows) {
      if (r.device_id !== null && !this.hub.isOnline(r.device_id)) continue
      if (this.stuck.has(r.id)) continue
      this.stuck.add(r.id); n++
      this.events.emit({ kind: 'agent_stuck', sessionId: r.id, ...(r.device_id ? { deviceId: r.device_id } : {}), summary: `session ${r.id}${r.privacy === 'normal' && r.title ? ` "${r.title}"` : ''} has been running without activity for ${String(Math.round((this.now() - r.last_at) / 60_000))} min` })
    }
    return n
  }
}
