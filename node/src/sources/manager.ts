/**
 * LocalSourceManager running inside DeviceNode.
 * Handles `node.source.probe`, `node.source.sync`, and `node.source.watch`, and pushes newly captured
 * events + cursors + heartbeats back to Core via `core.source.push` over the existing Device WebSocket.
 */
import { existsSync, statSync } from 'node:fs'
import {
  ProtocolError,
  type CoreSourcePushParams,
  type LocalSourceWatchSpec,
  type NodeSourceProbeParams,
  type NodeSourceProbeResult,
  type NodeSourceSyncParams,
  type NodeSourceSyncResult,
} from '@anywhereai/protocol'
import { probeWeFlow, syncWeFlow, watchWeFlowSse } from './weflow.ts'

export interface LocalSourceManagerOpts {
  push: (params: CoreSourcePushParams) => Promise<unknown>
  isOnline: () => boolean
  fetchFn?: typeof fetch
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
}

interface WatchTask {
  spec: LocalSourceWatchSpec
  controller: AbortController
  cursors: Record<string, string>
  syncing: boolean
  pendingTrigger: boolean
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    t.unref?.()
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class LocalSourceManager {
  private readonly o: LocalSourceManagerOpts
  private readonly fetchFn: typeof fetch
  private readonly watches = new Map<string, WatchTask>()

  constructor(opts: LocalSourceManagerOpts) {
    this.o = opts
    this.fetchFn = opts.fetchFn ?? fetch
  }

  async probe(params: NodeSourceProbeParams): Promise<NodeSourceProbeResult> {
    if (params.provider === 'wechat_weflow') {
      return probeWeFlow(params.config ?? {}, params.secret, this.fetchFn)
    }
    if (params.provider === 'local_file') {
      const filePath = typeof params.config?.filePath === 'string' ? params.config.filePath.trim() : ''
      if (!filePath) {
        return { reachable: false, subjects: [], errorCode: 'E_CONNECTOR_CONFIG', detail: 'filePath is required' }
      }
      if (!existsSync(filePath)) {
        return { reachable: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: 'File not found on this device' }
      }
      try {
        const st = statSync(filePath)
        return {
          reachable: st.isFile(),
          accountLabel: filePath,
          subjects: [],
        }
      } catch {
        return { reachable: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: 'File not readable on this device' }
      }
    }
    throw new ProtocolError('E_CONNECTOR_CONFIG', `Unsupported local source provider: ${String(params.provider)}`)
  }

  async sync(params: NodeSourceSyncParams): Promise<NodeSourceSyncResult> {
    if (params.provider === 'wechat_weflow') {
      return syncWeFlow(params, this.fetchFn)
    }
    throw new ProtocolError('E_CONNECTOR_CONFIG', `Unsupported local source provider: ${String(params.provider)}`)
  }

  setWatches(sources: LocalSourceWatchSpec[]): number {
    const activeIds = new Set<string>()
    for (const spec of sources) {
      if (spec.paused) continue
      activeIds.add(spec.sourceId)
      this.startOrUpdateWatch(spec)
    }
    for (const [id, task] of this.watches) {
      if (!activeIds.has(id)) {
        task.controller.abort()
        this.watches.delete(id)
      }
    }
    return this.watches.size
  }

  stop(): void {
    for (const task of this.watches.values()) {
      task.controller.abort()
    }
    this.watches.clear()
  }

  private startOrUpdateWatch(spec: LocalSourceWatchSpec): void {
    const prev = this.watches.get(spec.sourceId)
    if (prev) {
      prev.controller.abort()
      this.watches.delete(spec.sourceId)
    }
    const controller = new AbortController()
    const task: WatchTask = {
      spec,
      controller,
      cursors: { ...(spec.cursors ?? {}) },
      syncing: false,
      pendingTrigger: false,
    }
    this.watches.set(spec.sourceId, task)
    if (spec.provider === 'wechat_weflow') {
      void this.runWeFlowWatch(task)
    }
  }

  private async triggerSync(task: WatchTask): Promise<void> {
    if (task.controller.signal.aborted || !this.o.isOnline()) return
    if (task.syncing) {
      task.pendingTrigger = true
      return
    }
    task.syncing = true
    try {
      const res = await syncWeFlow(
        {
          sourceId: task.spec.sourceId,
          provider: 'wechat_weflow',
          config: task.spec.config ?? {},
          ...(task.spec.secret ? { secret: task.spec.secret } : {}),
          monitoring: task.spec.monitoring,
          cursors: task.cursors,
          maxPerTarget: 100,
        },
        this.fetchFn,
        task.controller.signal,
      )
      const nextCursors = { ...task.cursors, ...res.cursors }
      if (this.o.isOnline() && !task.controller.signal.aborted) {
        await this.o.push({
          sourceId: task.spec.sourceId,
          ...(res.subjects.length > 0 ? { subjects: res.subjects } : {}),
          ...(res.events.length > 0 ? { events: res.events } : {}),
          cursors: nextCursors,
          heartbeat: { status: 'ok' },
        })
        // Advance local cursors ONLY after Core acknowledges push delivery.
        task.cursors = nextCursors
      }
    } catch (err) {
      if (task.controller.signal.aborted) return
      const code = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_UNAVAILABLE'
      this.o.log?.('warn', 'local weflow sync failed', { sourceId: task.spec.sourceId, code })
      if (this.o.isOnline()) {
        await this.o.push({
          sourceId: task.spec.sourceId,
          heartbeat: { status: 'error', errorCode: code },
        }).catch(() => {})
      }
    } finally {
      task.syncing = false
      if (task.pendingTrigger && !task.controller.signal.aborted) {
        task.pendingTrigger = false
        void this.triggerSync(task)
      }
    }
  }

  private async runWeFlowWatch(task: WatchTask): Promise<void> {
    const signal = task.controller.signal
    const pollMs =
      typeof task.spec.config?.pollIntervalMs === 'number' && task.spec.config.pollIntervalMs >= 1_000
        ? task.spec.config.pollIntervalMs
        : 20_000

    // Immediate catch-up sync upon online/watch registration.
    await this.triggerSync(task)

    // Parallel SSE listener (if WeFlow Active Push is enabled) + safety periodic catch-up loop.
    const sseLoop = (async () => {
      if (task.spec.config?.disableSse === true) return
      let retryMs = 500
      let reconnecting = false
      while (!signal.aborted) {
        const startedAt = Date.now()
        try {
          if (reconnecting) {
            // Catch up any messages missed while SSE was disconnected.
            void this.triggerSync(task)
          }
          const connected = await watchWeFlowSse(
            task.spec.config ?? {},
            task.spec.secret,
            signal,
            () => {
              // On any `message.new` SSE push, run an incremental sync to fetch full fields (incl. `isSend`).
              void this.triggerSync(task)
            },
            this.fetchFn,
          )
          if (signal.aborted) return
          if (!connected) {
            // SSE not enabled in WeFlow settings -> rely quietly on poll loop, check again later.
            await sleepAbortable(60_000, signal)
            continue
          }
          // Clean EOF disconnect from SSE server: back off before reconnecting and catch up on next cycle.
          reconnecting = true
          if (Date.now() - startedAt > 5_000) retryMs = 500
          await sleepAbortable(retryMs, signal)
          retryMs = Math.min(retryMs * 2, 30_000)
        } catch {
          if (signal.aborted) return
          reconnecting = true
          await sleepAbortable(retryMs, signal)
          retryMs = Math.min(retryMs * 2, 30_000)
        }
      }
    })()

    const pollLoop = (async () => {
      while (!signal.aborted) {
        await sleepAbortable(pollMs, signal)
        if (signal.aborted) break
        await this.triggerSync(task)
      }
    })()

    await Promise.allSettled([sseLoop, pollLoop])
  }
}
