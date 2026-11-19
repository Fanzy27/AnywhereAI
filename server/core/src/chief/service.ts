/**
 * Chief assembly: digest + ledger + tasks + events + tool router + MCP, and the producers of wake-up events. Own work.
 *  events produced : turn_done (digest entry committed, carries the reply summary) | task_review / task_failed (a running task's session finished a turn)
 *                    | task_done (task_accept) | approval_waiting (session entered waiting_user) | device_offline / device_online | agent_stuck (running, silent for a while)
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
import { ToolRouter } from './tools.ts'
import { McpServer } from './mcp.ts'

export class ChiefService {
  readonly digest: DigestService
  readonly ledger: MessageLedger
  readonly tasks: TaskService
  readonly events: ChiefEvents
  readonly router: ToolRouter
  readonly mcp: McpServer
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly states = new Map<string, string>()
  private readonly stuck = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private offs: (() => void)[] = []
  private readonly now: () => number

  constructor(o: { hub: Hub; cfg: Config; log: Log; tokenize?: Tokenizer | undefined; summarizer?: Summarizer | undefined; now?: (() => number) | undefined }) {
    this.hub = o.hub; this.cfg = o.cfg; this.log = o.log; this.now = o.now ?? Date.now
    this.events = new ChiefEvents({ now: this.now })
    this.ledger = new MessageLedger(o.hub.db, this.now)
    this.tasks = new TaskService(o.hub.db, this.now)
    this.digest = new DigestService({
      db: o.hub.db, log: o.log, store: o.hub.store, tokenize: o.tokenize, summarizer: o.summarizer, now: o.now,
      offlineSince: (id) => o.hub.offlineSinceOf(id), offlineDegradedMs: o.cfg.AA_DIGEST_OFFLINE_DEGRADED_MIN * 60_000,
      onEntry: (e) => this.onEntry(e),
      callDevice: (deviceId, params) => o.hub.callDevice(deviceId, 'node.session.digest_pull', params, 30_000),
    })
    o.hub.digest = this.digest
    this.router = new ToolRouter({ hub: o.hub, cfg: o.cfg, digest: this.digest, ledger: this.ledger, tasks: this.tasks, events: this.events, now: o.now })
    this.mcp = new McpServer(this.router)
  }

  async start(): Promise<void> {
    await this.digest.backfillHeads()
    this.offs.push(this.digest.attach())
    this.offs.push(this.hub.store.addListener({ onMeta: (m) => this.onMeta(m.id, m.state, m.privacy ?? 'normal', m.title, m.kind) }))
    this.offs.push(this.hub.onOnlineChange((id, online) => { void this.onDevice(id, online) }))
    this.timer = setInterval(() => { void this.scanStuck() }, Math.max(1_000, Math.min(60_000, this.cfg.AA_CHIEF_STUCK_MIN * 60_000 / 3)))
    this.timer.unref()
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    for (const off of this.offs) off()
    this.offs = []
    await this.digest.idle()
    this.events.closeAll('shutdown')
  }

  private onEntry(e: EntryEvent): void {
    void (async () => {
      try {
        const priv = e.privacy !== 'normal'
        // only wake the Chief for work it did not do itself in a way that loops: everything is reported, the Chief filters by kind/task
        this.events.emit({ kind: 'turn_done', sessionId: e.sessionId, ...(e.deviceId ? { deviceId: e.deviceId } : {}), ...(e.taskId ? { taskId: e.taskId } : {}),
          summary: `${e.agentId} finished a turn (${e.outcome})${priv ? '' : e.querySummary ? `: ${e.querySummary}` : ''}`.slice(0, 1_000),
          ...(!priv && e.replySummary ? { replySummary: e.replySummary } : {}), details: { turn: e.turn, outcome: e.outcome, startedBy: e.startedBy, privacy: e.privacy } })
        this.stuck.delete(e.sessionId)
        const ch = await this.tasks.onSessionTurn(e.sessionId, e.outcome)
        if (ch) this.events.emit({ kind: ch.task.state === 'failed' ? 'task_failed' : 'task_review', sessionId: e.sessionId, taskId: ch.task.id, summary: `task ${ch.task.id} "${ch.task.title}" -> ${ch.task.state}`.slice(0, 1_000), ...(!priv && e.replySummary ? { replySummary: e.replySummary } : {}) })
      } catch (err) { this.log.error({ err: (err as Error).message }, 'chief onEntry failed') }
    })()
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
      const r = await this.hub.db.query<{ name: string }>(`SELECT name FROM devices WHERE id=$1`, [deviceId])
      this.events.emit({ kind: online ? 'device_online' : 'device_offline', deviceId, summary: `device ${r.rows[0]?.name ?? deviceId} is ${online ? 'online' : 'offline'}` })
    } catch (err) { this.log.error({ err: (err as Error).message }, 'chief onDevice failed') }
  }

  /** Running sessions without a new event for AA_CHIEF_STUCK_MIN minutes (once per stall). */
  async scanStuck(): Promise<number> {
    const cutoff = this.now() - this.cfg.AA_CHIEF_STUCK_MIN * 60_000
    const rows = (await this.hub.db.query<{ id: string; device_id: string | null; title: string; privacy: string; last_at: number }>(
      `SELECT id, device_id, title, privacy, last_at FROM sessions WHERE state='running' AND kind='normal' AND last_at < $1 LIMIT 200`, [cutoff])).rows
    let n = 0
    for (const r of rows) {
      if (this.stuck.has(r.id)) continue
      this.stuck.add(r.id); n++
      this.events.emit({ kind: 'agent_stuck', sessionId: r.id, ...(r.device_id ? { deviceId: r.device_id } : {}), summary: `session ${r.id}${r.privacy === 'normal' && r.title ? ` "${r.title}"` : ''} has been running without activity for ${String(Math.round((this.now() - r.last_at) / 60_000))} min` })
    }
    return n
  }
}
