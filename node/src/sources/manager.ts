/**
 * LocalSourceManager running inside DeviceNode.
 * Handles `node.source.probe`, `node.source.sync`, and `node.source.watch` for generic local sources.
 * AnywhereAI does not embed bespoke per-tool chat adapters (such as WeFlow); external third-party
 * tools push events through the universal open ingest API (`/api/v1/ingest/*`).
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

export interface LocalSourceManagerOpts {
  push: (params: CoreSourcePushParams) => Promise<unknown>
  isOnline: () => boolean
  fetchFn?: typeof fetch
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
}

interface WatchTask {
  spec: LocalSourceWatchSpec
  controller: AbortController
}

export class LocalSourceManager {
  private readonly watches = new Map<string, WatchTask>()

  constructor(_opts: LocalSourceManagerOpts) {}

  async probe(params: NodeSourceProbeParams): Promise<NodeSourceProbeResult> {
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
    return {
      reachable: false,
      subjects: [],
      errorCode: 'E_CONNECTOR_CONFIG',
      detail: `Unsupported local source provider: ${String(params.provider)}. Push external tools via the universal /api/v1/ingest/push API instead.`,
    }
  }

  async sync(params: NodeSourceSyncParams): Promise<NodeSourceSyncResult> {
    throw new ProtocolError(
      'E_CONNECTOR_CONFIG',
      `Unsupported local source provider: ${String(params.provider)}. Push external tools via the universal /api/v1/ingest/push API instead.`,
    )
  }

  setWatches(sources: LocalSourceWatchSpec[]): number {
    const activeIds = new Set<string>()
    for (const spec of sources) {
      if (spec.paused || spec.provider !== 'local_file') continue
      activeIds.add(spec.sourceId)
      const prev = this.watches.get(spec.sourceId)
      if (prev) prev.controller.abort()
      this.watches.set(spec.sourceId, { spec, controller: new AbortController() })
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
}
