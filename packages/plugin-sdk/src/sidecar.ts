/**
 * Zero-dependency full-duplex stdio NDJSON JSON-RPC 2.0 sidecar runtime for `@anywhereai/plugin-sdk` (`v1.0.0`).
 *
 * Speaks the complete bidirectional wire protocol with Core `SidecarHostManager`:
 *   Core -> Sidecar:
 *     - `initialize`, `ping`
 *     - `tools/list`, `tools/call` (reads `_verifiedContext` with `_meta` fallback)
 *     - `http.handle` (exact, `:param`, method-wildcard, and `*` route matching)
 *     - `capabilities/invoke`
 *     - `migration.export`, `migration.import`, `migration.fullResync`
 *     - `lifecycle.enable`, `lifecycle.disable`, `lifecycle.configUpdated`, `lifecycle.capabilitiesUpdated`
 *     - `scheduler.run`, `prompt.build`, `context.pull`, `widget.summary`, `session.beforeOpen`
 *   Sidecar -> Core (Reverse Host RPC when `AA_PLUGIN_HOST_BRIDGE=1`):
 *     - `host.storage.kv.{get,set,delete,list}`
 *     - `host.storage.collections.{get,put,delete,query}`
 *     - `host.storage.blobs.{put,get,delete}`
 *     - `host.capabilities.{has,invoke}`
 *     - `host.snapshots.push`
 *     - `host.workspaces.{listAllocations,getSessionBinding,allocate,release}`
 *     - `host.device.callVerb`
 *     - `host.ai.assist`
 *     - `host.notifications.send`
 *
 * Falls back cleanly to atomic local `$AA_PLUGIN_DATA_DIR/state.json` + `blobs/` when run standalone
 * without the Core Host RPC bridge, and remains side-effect-free when imported in unit tests.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type {
  DataSensitivity,
  DefinedPlugin,
  PluginAiHostApi,
  PluginBotsHostApi,
  PluginEventsHostApi,
  PluginNotificationHostApi,
  PluginRouteHandler,
  PluginRuntimeContext,
  PluginStorageApi,
  PluginWorkspaceHostApi,
  TaintLevel,
  VerifiedCallContext,
} from './types.ts'

interface PersistedState {
  kv: Record<string, { value: unknown; sensitivity: DataSensitivity }>
  collections: Record<string, Record<string, { doc: Record<string, unknown>; sensitivity: DataSensitivity }>>
  blobs: Record<string, { mimeType: string; sizeBytes: number; sha256: string; sensitivity: DataSensitivity }>
}

function defaultState(): PersistedState {
  return { kv: {}, collections: {}, blobs: {} }
}

function createDiskBackedStorage(dataDir: string): PluginStorageApi {
  const absDir = resolve(dataDir)
  const statePath = join(absDir, 'state.json')
  const blobsDir = join(absDir, 'blobs')

  const loadState = (): PersistedState => {
    try {
      if (!existsSync(statePath)) return defaultState()
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PersistedState>
      return {
        kv: parsed.kv && typeof parsed.kv === 'object' ? parsed.kv : {},
        collections: parsed.collections && typeof parsed.collections === 'object' ? parsed.collections : {},
        blobs: parsed.blobs && typeof parsed.blobs === 'object' ? parsed.blobs : {},
      }
    } catch {
      return defaultState()
    }
  }

  const saveState = (st: PersistedState): void => {
    mkdirSync(absDir, { recursive: true })
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, statePath)
  }

  return {
    kv: {
      async get<T = unknown>(key: string): Promise<T | null> {
        const st = loadState()
        return Object.prototype.hasOwnProperty.call(st.kv, key) ? (st.kv[key]!.value as T) : null
      },
      async set(key: string, value: unknown, opts?: { sensitivity?: DataSensitivity }): Promise<void> {
        const st = loadState()
        st.kv[key] = { value, sensitivity: opts?.sensitivity ?? 'public' }
        saveState(st)
      },
      async delete(key: string): Promise<boolean> {
        const st = loadState()
        if (!Object.prototype.hasOwnProperty.call(st.kv, key)) return false
        delete st.kv[key]
        saveState(st)
        return true
      },
      async list(prefix?: string): Promise<Array<{ key: string; value: unknown; sensitivity: DataSensitivity }>> {
        const st = loadState()
        return Object.entries(st.kv)
          .filter(([k]) => !prefix || k.startsWith(prefix))
          .map(([key, entry]) => ({ key, value: entry.value, sensitivity: entry.sensitivity }))
      },
    },
    collections: {
      async get<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, docId: string): Promise<T | null> {
        const st = loadState()
        const entry = st.collections[collection]?.[docId]
        return entry ? (entry.doc as T) : null
      },
      async put(collection: string, docId: string, doc: Record<string, unknown>, opts?: { sensitivity?: DataSensitivity }): Promise<void> {
        const st = loadState()
        if (!st.collections[collection]) st.collections[collection] = {}
        st.collections[collection]![docId] = { doc, sensitivity: opts?.sensitivity ?? 'public' }
        saveState(st)
      },
      async delete(collection: string, docId: string): Promise<boolean> {
        const st = loadState()
        if (!st.collections[collection] || !Object.prototype.hasOwnProperty.call(st.collections[collection], docId)) return false
        delete st.collections[collection]![docId]
        saveState(st)
        return true
      },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, filter?: Record<string, unknown>): Promise<Array<{ docId: string; doc: T }>> {
        const st = loadState()
        const col = st.collections[collection] ?? {}
        return Object.entries(col)
          .filter(([, entry]) => {
            if (!filter) return true
            return Object.entries(filter).every(([fk, fv]) => entry.doc[fk] === fv)
          })
          .map(([docId, entry]) => ({ docId, doc: entry.doc as T }))
      },
    },
    blobs: {
      async put(data: Buffer | Uint8Array, mimeType: string, opts?: { blobId?: string; sensitivity?: DataSensitivity }) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        const sha256 = createHash('sha256').update(buf).digest('hex')
        const rawId = opts?.blobId ?? `blob_${sha256.slice(0, 24)}`
        if (!/^[A-Za-z0-9._-]{2,128}$/.test(rawId) || rawId.includes('..')) {
          throw new Error(`Invalid blobId "${rawId}"`)
        }
        mkdirSync(blobsDir, { recursive: true })
        writeFileSync(join(blobsDir, rawId), buf)
        const st = loadState()
        st.blobs[rawId] = { mimeType, sizeBytes: buf.byteLength, sha256, sensitivity: opts?.sensitivity ?? 'public' }
        saveState(st)
        return { blobId: rawId, sizeBytes: buf.byteLength, sha256 }
      },
      async get(blobId: string) {
        if (!/^[A-Za-z0-9._-]{2,128}$/.test(blobId) || blobId.includes('..')) return null
        const st = loadState()
        const meta = st.blobs[blobId]
        const p = join(blobsDir, blobId)
        if (!meta || !existsSync(p)) return null
        const data = readFileSync(p)
        return { data, mimeType: meta.mimeType, sizeBytes: data.byteLength }
      },
      async delete(blobId: string): Promise<boolean> {
        if (!/^[A-Za-z0-9._-]{2,128}$/.test(blobId) || blobId.includes('..')) return false
        const st = loadState()
        if (!Object.prototype.hasOwnProperty.call(st.blobs, blobId)) return false
        delete st.blobs[blobId]
        saveState(st)
        try { rmSync(join(blobsDir, blobId), { force: true }) } catch { /* ignore */ }
        return true
      },
    },
  }
}

export interface SidecarHostRpcClient {
  readonly enabled: boolean
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  handleResponseFrame(msg: Record<string, unknown>): boolean
  dispose(reason?: string): void
}

/**
 * Lightweight reverse JSON-RPC 2.0 client over stdout/stdin for both SDK plugins and
 * custom standalone `.mjs` sidecars talking back to Core `SidecarHostManager`.
 */
export function createSidecarHostRpcClient(opts: {
  enabled?: boolean
  writeLine?: (line: string) => void
  defaultTimeoutMs?: number
} = {}): SidecarHostRpcClient {
  const enabled = opts.enabled ?? process.env['AA_PLUGIN_HOST_BRIDGE'] === '1'
  const writeLine = opts.writeLine ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000
  let seq = 0
  const pending = new Map<string, {
    resolve: (v: unknown) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  return {
    enabled,
    call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = defaultTimeoutMs): Promise<T> {
      if (!enabled) {
        return Promise.reject(new Error(`Host RPC bridge is not active (cannot invoke "${method}")`))
      }
      const id = `host_${++seq}`
      return new Promise<T>((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectCall(new Error(`Host RPC "${method}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        pending.set(id, {
          resolve: (v) => resolveCall(v as T),
          reject: rejectCall,
          timer,
        })
        try {
          writeLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          rejectCall(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    handleResponseFrame(msg: Record<string, unknown>): boolean {
      if (typeof msg['method'] === 'string') return false
      const id = msg['id']
      if (id === undefined || id === null) return false
      const key = String(id)
      const waiter = pending.get(key)
      if (!waiter) return false
      pending.delete(key)
      clearTimeout(waiter.timer)
      const errObj = msg['error'] as { code?: number; message?: string } | undefined
      if (errObj && typeof errObj === 'object') {
        waiter.reject(new Error(typeof errObj.message === 'string' ? errObj.message : 'Host RPC error'))
      } else {
        waiter.resolve(msg['result'])
      }
      return true
    },
    dispose(reason = 'Sidecar stdio stream closed'): void {
      for (const [key, waiter] of pending.entries()) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(reason))
        pending.delete(key)
      }
    },
  }
}

function createHostBridgedStorage(rpc: SidecarHostRpcClient): PluginStorageApi {
  return {
    kv: {
      async get<T = unknown>(key: string): Promise<T | null> {
        const res = await rpc.call<{ found?: boolean; value?: T | null }>('host.storage.kv.get', { key })
        return res && res.found === false ? null : ((res?.value ?? null) as T | null)
      },
      async set(key: string, value: unknown, opts?: { sensitivity?: DataSensitivity }): Promise<void> {
        await rpc.call('host.storage.kv.set', { key, value, ...(opts?.sensitivity ? { sensitivity: opts.sensitivity } : {}) })
      },
      async delete(key: string): Promise<boolean> {
        const res = await rpc.call<{ deleted?: boolean }>('host.storage.kv.delete', { key })
        return Boolean(res?.deleted)
      },
      async list(prefix?: string): Promise<Array<{ key: string; value: unknown; sensitivity: DataSensitivity }>> {
        const res = await rpc.call<{ items?: Array<{ key: string; value: unknown; sensitivity: DataSensitivity }> }>(
          'host.storage.kv.list',
          { ...(prefix !== undefined ? { prefix } : {}) },
        )
        return Array.isArray(res?.items) ? res.items : []
      },
    },
    collections: {
      async get<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, docId: string): Promise<T | null> {
        const res = await rpc.call<{ doc?: T | null }>('host.storage.collections.get', { collection, docId })
        return (res?.doc ?? null) as T | null
      },
      async put(collection: string, docId: string, doc: Record<string, unknown>, opts?: { sensitivity?: DataSensitivity }): Promise<void> {
        await rpc.call('host.storage.collections.put', {
          collection,
          docId,
          doc,
          ...(opts?.sensitivity ? { sensitivity: opts.sensitivity } : {}),
        })
      },
      async delete(collection: string, docId: string): Promise<boolean> {
        const res = await rpc.call<{ deleted?: boolean }>('host.storage.collections.delete', { collection, docId })
        return Boolean(res?.deleted)
      },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(collection: string, filter?: Record<string, unknown>): Promise<Array<{ docId: string; doc: T }>> {
        const res = await rpc.call<{ items?: Array<{ docId: string; doc: T }> }>('host.storage.collections.query', {
          collection,
          ...(filter ? { filter } : {}),
        })
        return Array.isArray(res?.items) ? res.items : []
      },
    },
    blobs: {
      async put(data: Buffer | Uint8Array, mimeType: string, opts?: { blobId?: string; sensitivity?: DataSensitivity }) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        return rpc.call<{ blobId: string; sizeBytes: number; sha256: string }>('host.storage.blobs.put', {
          dataBase64: buf.toString('base64'),
          mimeType,
          ...(opts?.blobId ? { blobId: opts.blobId } : {}),
          ...(opts?.sensitivity ? { sensitivity: opts.sensitivity } : {}),
        })
      },
      async get(blobId: string) {
        const res = await rpc.call<{ found?: boolean; dataBase64?: string; mimeType?: string; sizeBytes?: number } | null>(
          'host.storage.blobs.get',
          { blobId },
        )
        if (!res || res.found === false || typeof res.dataBase64 !== 'string') return null
        const data = Buffer.from(res.dataBase64, 'base64')
        return {
          data,
          mimeType: typeof res.mimeType === 'string' ? res.mimeType : 'application/octet-stream',
          sizeBytes: typeof res.sizeBytes === 'number' ? res.sizeBytes : data.byteLength,
        }
      },
      async delete(blobId: string): Promise<boolean> {
        const res = await rpc.call<{ deleted?: boolean }>('host.storage.blobs.delete', { blobId })
        return Boolean(res?.deleted)
      },
    },
  }
}

function createHostBridgedWorkspaces(rpc: SidecarHostRpcClient): PluginWorkspaceHostApi {
  return {
    async listAllocations(filter) {
      const res = await rpc.call<{ allocations?: Array<Record<string, unknown>> }>('host.workspaces.listAllocations', {
        ...(filter ?? {}),
      })
      return Array.isArray(res?.allocations) ? res.allocations : []
    },
    async getSessionBinding(sessionId: string) {
      const res = await rpc.call<{
        deviceId?: string | null
        projectId?: string | null
        cwd?: string | null
        allocation?: Record<string, unknown> | null
        binding?: Record<string, unknown> | null
      } | null>('host.workspaces.getSessionBinding', { sessionId })
      return res ?? null
    },
    async allocate(input) {
      return rpc.call<Record<string, unknown>>('host.workspaces.allocate', input as unknown as Record<string, unknown>, 60_000)
    },
    async release(input) {
      return rpc.call<Record<string, unknown>>('host.workspaces.release', input as unknown as Record<string, unknown>, 60_000)
    },
    async callDeviceVerb(deviceId, params, opts) {
      return rpc.call<Record<string, unknown>>('host.device.callVerb', {
        deviceId,
        params,
        ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
        ...(opts?.allocationId !== undefined ? { allocationId: opts.allocationId } : {}),
        ...(opts?.humanDecisionId !== undefined ? { humanDecisionId: opts.humanDecisionId } : {}),
        ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      }, 60_000)
    },
  }
}

function createHostBridgedAi(rpc: SidecarHostRpcClient): PluginAiHostApi {
  return {
    assist(input) {
      return rpc.call<{ configured: boolean; text?: string; model?: string }>(
        'host.ai.assist',
        input as unknown as Record<string, unknown>,
        60_000,
      )
    },
  }
}

function createHostBridgedNotifications(rpc: SidecarHostRpcClient): PluginNotificationHostApi {
  return {
    send(input) {
      return rpc.call<{ ok: true; id?: number }>(
        'host.notifications.send',
        input as unknown as Record<string, unknown>,
      )
    },
  }
}

function createHostBridgedEvents(rpc: SidecarHostRpcClient): PluginEventsHostApi {
  return {
    emit(input) {
      return rpc.call<{ ok: true; eventId: number; eventType: string }>(
        'host.events.emit',
        input as unknown as Record<string, unknown>,
      )
    },
  }
}

function createHostBridgedBots(rpc: SidecarHostRpcClient): PluginBotsHostApi {
  return {
    wake(input) {
      return rpc.call<{ ok: boolean; wakeId?: number; skippedReason?: string }>(
        'host.bots.wake',
        input as unknown as Record<string, unknown>,
      )
    },
  }
}

function matchRouteHandler(
  routes: Readonly<Record<string, PluginRouteHandler>>,
  httpMethod: string,
  path: string,
): PluginRouteHandler | undefined {
  const direct =
    routes[`${httpMethod}:${path}`]
    ?? routes[path]
  if (direct) return direct

  const pathSegs = path.split('/').filter(Boolean)
  for (const [pattern, handler] of Object.entries(routes)) {
    let patMethod: string | null = null
    let patPath = pattern
    const colonIdx = pattern.indexOf(':')
    if (colonIdx > 0 && /^[A-Z]+$/.test(pattern.slice(0, colonIdx))) {
      patMethod = pattern.slice(0, colonIdx)
      patPath = pattern.slice(colonIdx + 1)
    }
    if (patMethod && patMethod !== httpMethod) continue
    if (patPath === '*') continue
    const cleanPat = patPath.replace(/^\/+/, '')
    if (!cleanPat.includes(':')) continue
    const patSegs = cleanPat.split('/').filter(Boolean)
    if (patSegs.length !== pathSegs.length) continue
    let matched = true
    for (let i = 0; i < patSegs.length; i++) {
      if (patSegs[i]!.startsWith(':')) continue
      if (patSegs[i] !== pathSegs[i]) {
        matched = false
        break
      }
    }
    if (matched) return handler
  }

  return routes[`${httpMethod}:*`] ?? routes['*']
}

/** True iff the current ESM module was executed directly by `node <entry>` (not imported by a test runner). */
export function isDirectMainModule(importMetaUrl: string): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return false
  }
}

/**
 * Start a full-duplex stdio NDJSON JSON-RPC 2.0 loop for `plugin`.
 * Reads Core requests and reverse Host RPC responses line-by-line from `stdin`
 * and writes JSON-RPC frames to `stdout`.
 */
export function runStdioSidecar(
  plugin: DefinedPlugin,
  opts: { dataDir?: string | undefined; useHostBridge?: boolean | undefined } = {},
): void {
  const dataDir = opts.dataDir ?? process.env['AA_PLUGIN_DATA_DIR'] ?? join(process.cwd(), '.plugin-data')
  let config: Record<string, unknown> = {}
  try {
    const rawCfg = process.env['AA_PLUGIN_CONFIG_JSON']
    if (rawCfg) {
      const parsed = JSON.parse(rawCfg) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>
      }
    }
  } catch {
    config = {}
  }

  const hostBridgeEnabled = opts.useHostBridge ?? process.env['AA_PLUGIN_HOST_BRIDGE'] === '1'
  const hostRpc = createSidecarHostRpcClient({ enabled: hostBridgeEnabled })
  const activeCapabilities = new Set<string>()

  const storage: PluginStorageApi = hostBridgeEnabled
    ? createHostBridgedStorage(hostRpc)
    : createDiskBackedStorage(dataDir)
  const workspaces = hostBridgeEnabled ? createHostBridgedWorkspaces(hostRpc) : undefined
  const ai = hostBridgeEnabled ? createHostBridgedAi(hostRpc) : undefined
  const notifications = hostBridgeEnabled ? createHostBridgedNotifications(hostRpc) : undefined
  const events = hostBridgeEnabled ? createHostBridgedEvents(hostRpc) : undefined
  const bots = hostBridgeEnabled ? createHostBridgedBots(hostRpc) : undefined

  const makeCtx = (verified?: Partial<VerifiedCallContext>): PluginRuntimeContext => ({
    pluginId: plugin.manifest.id,
    slug: plugin.manifest.slug,
    config,
    call: {
      callerActor: verified?.callerActor ?? (`plugin:${plugin.manifest.id}` as const),
      ...(verified?.sessionId ? { sessionId: verified.sessionId } : {}),
      ...(verified?.sessionPrivacy ? { sessionPrivacy: verified.sessionPrivacy } : {}),
      ...(verified?.taintLevel ? { taintLevel: verified.taintLevel } : {}),
      ...(verified?.humanDecisionId ? { humanDecisionId: verified.humanDecisionId } : {}),
      ...(verified?.boundScope ? { boundScope: verified.boundScope } : {}),
    },
    storage,
    capabilities: {
      has: (capabilityId: string) => activeCapabilities.has(capabilityId),
      async invoke<TReq = unknown, TRes = unknown>(capabilityId: string, method: string, payload: TReq): Promise<TRes> {
        if (!hostBridgeEnabled) {
          throw new Error('Cross-plugin capability invocation requires Hub Host RPC bridge (AA_PLUGIN_HOST_BRIDGE=1)')
        }
        return hostRpc.call<TRes>('host.capabilities.invoke', {
          capabilityId,
          method,
          payload,
          ...(verified ? { _verifiedContext: verified } : {}),
        })
      },
    },
    snapshots: {
      async push(providerId: string, scopeKey: string, contentText: string, snapOpts?: { taintLevel?: TaintLevel }): Promise<void> {
        if (!hostBridgeEnabled) return
        await hostRpc.call('host.snapshots.push', {
          providerId,
          scopeKey,
          contentText,
          ...(snapOpts?.taintLevel ? { taintLevel: snapOpts.taintLevel } : {}),
        })
      },
    },
    ...(workspaces ? { workspaces } : {}),
    ...(ai ? { ai } : {}),
    ...(notifications ? { notifications } : {}),
    ...(events ? { events } : {}),
    ...(bots ? { bots } : {}),
  })

  const writeResponse = (id: unknown, result?: unknown, error?: { code: number; message: string }) => {
    const frame = error
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result }
    process.stdout.write(`${JSON.stringify(frame)}\n`)
  }

  const syncCapabilities = (list: unknown): void => {
    if (!Array.isArray(list)) return
    activeCapabilities.clear()
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) activeCapabilities.add(item.trim())
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('close', () => {
    hostRpc.dispose('Sidecar stdin closed')
  })

  rl.on('line', (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    let parsed: Record<string, unknown>
    try {
      const raw = JSON.parse(line) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        writeResponse(null, undefined, { code: -32600, message: 'Invalid Request' })
        return
      }
      parsed = raw as Record<string, unknown>
    } catch {
      writeResponse(null, undefined, { code: -32700, message: 'Parse error' })
      return
    }

    // Handle reverse Host RPC response frames synchronously so in-flight handlers resume immediately.
    if (hostRpc.handleResponseFrame(parsed)) return

    void (async () => {
      const id = parsed['id'] ?? null
      const method = String(parsed['method'] ?? '')
      const params = (parsed['params'] && typeof parsed['params'] === 'object' && !Array.isArray(parsed['params'])
        ? (parsed['params'] as Record<string, unknown>)
        : {})
      const rawVerified =
        (params['_verifiedContext'] && typeof params['_verifiedContext'] === 'object' && !Array.isArray(params['_verifiedContext']))
          ? (params['_verifiedContext'] as Partial<VerifiedCallContext>)
          : (params['_meta'] && typeof params['_meta'] === 'object' && !Array.isArray(params['_meta']))
            ? (params['_meta'] as Partial<VerifiedCallContext>)
            : undefined

      try {
        if (method === 'initialize') {
          if (params['config'] && typeof params['config'] === 'object' && !Array.isArray(params['config'])) {
            config = params['config'] as Record<string, unknown>
          }
          syncCapabilities(params['activeCapabilities'])
          writeResponse(id, {
            protocolVersion: '2025-11-25',
            serverInfo: { name: plugin.manifest.id, version: plugin.manifest.version },
            capabilities: { tools: {}, hostBridge: hostBridgeEnabled },
          })
          return
        }
        if (method === 'ping') {
          writeResponse(id, { ok: true, pluginId: plugin.manifest.id, version: plugin.manifest.version })
          return
        }
        if (method === 'tools/list') {
          writeResponse(id, {
            tools: (plugin.manifest.contributes.tools ?? []).map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
            })),
          })
          return
        }
        if (method === 'tools/call') {
          const toolName = String(params['name'] ?? '')
          const handler = plugin.tools[toolName]
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `Unknown tool "${toolName}"` })
            return
          }
          const args = (params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
            ? (params['arguments'] as Record<string, unknown>)
            : {})
          const res = await handler(args, makeCtx(rawVerified))
          writeResponse(id, res)
          return
        }
        if (method === 'http.handle') {
          const httpMethod = String(params['method'] ?? 'GET').toUpperCase()
          const path = String(params['path'] ?? '').replace(/^\/+/, '')
          const handler = matchRouteHandler(plugin.routes, httpMethod, path)
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `No HTTP handler for ${httpMethod} ${path}` })
            return
          }
          const res = await handler(
            {
              method: httpMethod,
              path,
              query: (params['query'] && typeof params['query'] === 'object' ? (params['query'] as Record<string, unknown>) : {}),
              body: (params['body'] && typeof params['body'] === 'object' ? (params['body'] as Record<string, unknown>) : {}),
            },
            makeCtx(rawVerified),
          )
          writeResponse(id, res)
          return
        }
        if (method === 'capabilities/invoke') {
          const capabilityId = String(params['capabilityId'] ?? '')
          const capMethod = String(params['method'] ?? '')
          const handler = plugin.capabilities[capabilityId]?.[capMethod]
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `Unknown capability handler "${capabilityId}.${capMethod}"` })
            return
          }
          const res = await handler(params['payload'], makeCtx(rawVerified))
          writeResponse(id, res)
          return
        }
        if (method === 'lifecycle.enable') {
          await plugin.onEnable?.(makeCtx(rawVerified))
          writeResponse(id, { ok: true })
          return
        }
        if (method === 'lifecycle.disable') {
          await plugin.onDisable?.(makeCtx(rawVerified))
          writeResponse(id, { ok: true })
          return
        }
        if (method === 'lifecycle.configUpdated') {
          const nextCfg = params['config'] && typeof params['config'] === 'object' && !Array.isArray(params['config'])
            ? (params['config'] as Record<string, unknown>)
            : config
          const patch = params['patch'] && typeof params['patch'] === 'object' && !Array.isArray(params['patch'])
            ? (params['patch'] as Record<string, unknown>)
            : {}
          config = nextCfg
          await plugin.onConfigUpdated?.(config, patch, makeCtx(rawVerified))
          writeResponse(id, { ok: true })
          return
        }
        if (method === 'lifecycle.capabilitiesUpdated') {
          syncCapabilities(params['activeCapabilities'])
          if (id !== null) writeResponse(id, { ok: true })
          return
        }
        if (method === 'scheduler.run') {
          const jobId = String(params['jobId'] ?? '')
          const jobMethod = String(params['method'] ?? '')
          const handler = plugin.jobs[jobId] ?? plugin.jobs[jobMethod]
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `Unknown scheduled job "${jobId || jobMethod}"` })
            return
          }
          const res = await handler({ jobId, method: jobMethod }, makeCtx(rawVerified))
          writeResponse(id, res ?? { ok: true })
          return
        }
        if (method === 'prompt.build') {
          const promptId = String(params['promptId'] ?? '')
          const builderMethod = String(params['method'] ?? '')
          const handler = plugin.promptBuilders[builderMethod] ?? plugin.promptBuilders[promptId]
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `Unknown prompt builder "${builderMethod || promptId}"` })
            return
          }
          const lang: 'zh' | 'en' = params['lang'] === 'en' ? 'en' : 'zh'
          const out = await handler(
            {
              promptId,
              method: builderMethod,
              lang,
              ...(typeof params['sessionId'] === 'string' ? { sessionId: params['sessionId'] } : {}),
              ...(typeof params['botTemplateId'] === 'string' || params['botTemplateId'] === null
                ? { botTemplateId: params['botTemplateId'] as string | null }
                : {}),
            },
            makeCtx(rawVerified),
          )
          writeResponse(id, typeof out === 'string' ? { text: out } : out)
          return
        }
        if (method === 'context.pull') {
          const providerId = String(params['providerId'] ?? '')
          const pullMethod = String(params['method'] ?? '')
          const handler = plugin.contextProviders[pullMethod] ?? plugin.contextProviders[providerId]
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `Unknown context provider "${pullMethod || providerId}"` })
            return
          }
          const out = await handler(
            {
              providerId,
              method: pullMethod,
              ...(typeof params['sessionId'] === 'string' ? { sessionId: params['sessionId'] } : {}),
              ...(typeof params['projectId'] === 'string' || params['projectId'] === null
                ? { projectId: params['projectId'] as string | null }
                : {}),
            },
            makeCtx(rawVerified),
          )
          if (out === null || out === undefined) {
            writeResponse(id, { contentText: '' })
          } else if (typeof out === 'string') {
            writeResponse(id, { contentText: out })
          } else {
            writeResponse(id, out)
          }
          return
        }
        if (method === 'widget.summary') {
          const widgetId = String(params['widgetId'] ?? '')
          const summaryMethod = String(params['summaryMethod'] ?? '')
          const handler = plugin.mobileWidgets[summaryMethod] ?? plugin.mobileWidgets[widgetId]
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `Unknown mobile widget "${summaryMethod || widgetId}"` })
            return
          }
          const out = await handler(
            {
              widgetId,
              summaryMethod,
              limit: Math.max(1, Math.min(20, Number(params['limit'] ?? 5) || 5)),
              includePrivate: Boolean(params['includePrivate']),
            },
            makeCtx(rawVerified),
          )
          writeResponse(id, Array.isArray(out) ? { cards: out } : out)
          return
        }
        if (method === 'session.beforeOpen') {
          if (!plugin.sessionHooks?.beforeOpen) {
            writeResponse(id, undefined, { code: -32601, message: 'Plugin does not implement session.beforeOpen' })
            return
          }
          const out = await plugin.sessionHooks.beforeOpen(
            {
              sessionId: String(params['sessionId'] ?? ''),
              ...(typeof params['deviceId'] === 'string' ? { deviceId: params['deviceId'] } : {}),
              ...(typeof params['projectId'] === 'string' || params['projectId'] === null
                ? { projectId: params['projectId'] as string | null }
                : {}),
              ...(typeof params['cwd'] === 'string' ? { cwd: params['cwd'] } : {}),
              options: (params['options'] && typeof params['options'] === 'object' && !Array.isArray(params['options'])
                ? (params['options'] as Record<string, unknown>)
                : {}),
            },
            makeCtx(rawVerified),
          )
          writeResponse(id, out ?? {})
          return
        }
        if (method === 'events.onEvent') {
          if (plugin.onEvent) {
            const eventType = String(params['eventType'] ?? '')
            const payload = (params['payload'] && typeof params['payload'] === 'object' && !Array.isArray(params['payload']))
              ? (params['payload'] as Record<string, unknown>)
              : {}
            const createdAt = typeof params['createdAt'] === 'number' ? params['createdAt'] : undefined
            await plugin.onEvent({ eventType, payload, ...(createdAt !== undefined ? { createdAt } : {}) }, makeCtx(rawVerified))
          }
          writeResponse(id, { ok: true })
          return
        }
        if (method === 'migration.export' && plugin.migration?.export) {
          const res = await plugin.migration.export(
            { includeSensitive: Boolean(params['includeSensitive']) },
            makeCtx(rawVerified),
          )
          writeResponse(id, res)
          return
        }
        if (method === 'migration.import' && plugin.migration?.import) {
          const res = await plugin.migration.import(
            {
              schemaVersion: Number(params['schemaVersion'] ?? 1),
              mode: params['mode'] === 'replace' ? 'replace' : 'merge',
              allowSensitive: Boolean(params['allowSensitive']),
              dryRun: Boolean(params['dryRun']),
              payload: (params['payload'] as Record<string, unknown>) ?? {},
            },
            makeCtx(rawVerified),
          )
          writeResponse(id, res)
          return
        }
        if (method === 'migration.fullResync' && plugin.migration?.fullResync) {
          const res = await plugin.migration.fullResync(
            { ...(typeof params['reason'] === 'string' ? { reason: params['reason'] } : {}) },
            makeCtx(rawVerified),
          )
          writeResponse(id, res)
          return
        }
        writeResponse(id, undefined, { code: -32601, message: `Method not found: ${method}` })
      } catch (err) {
        writeResponse(id, undefined, {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        })
      }
    })()
  })
}
