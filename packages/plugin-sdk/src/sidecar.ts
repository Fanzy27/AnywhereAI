/**
 * Zero-dependency stdio NDJSON JSON-RPC 2.0 sidecar runtime for `@anywhereai/plugin-sdk` (`v1.0.0`).
 * Speaks the exact wire protocol expected by Core `SidecarHostManager`:
 *   - `initialize`, `ping`
 *   - `tools/list`, `tools/call`
 *   - `http.handle`
 *   - `migration.export`, `migration.import`, `migration.fullResync`
 *   - `capabilities/invoke`
 *
 * Persists KV/collections/blobs atomically under `process.env.AA_PLUGIN_DATA_DIR` so plugins
 * scaffolded via `@anywhereai/create-plugin` or `packages/plugin-template` run out-of-the-box
 * as real Core out-of-proc sidecars while remaining side-effect-free when imported in unit tests.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type {
  DataSensitivity,
  DefinedPlugin,
  PluginRuntimeContext,
  PluginStorageApi,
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
 * Start a standards-compliant stdio NDJSON JSON-RPC 2.0 loop for `plugin`.
 * Reads requests line-by-line from `stdin` and writes JSON-RPC responses to `stdout`.
 */
export function runStdioSidecar(plugin: DefinedPlugin, opts: { dataDir?: string | undefined } = {}): void {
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

  const storage = createDiskBackedStorage(dataDir)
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
      has: () => false,
      async invoke() {
        throw new Error('Cross-plugin capability invocation requires Hub RPC bridge')
      },
    },
    snapshots: {
      async push() {
        // No-op in standalone stdio sidecar unless Hub snapshot bridge is attached
      },
    },
  })

  const writeResponse = (id: unknown, result?: unknown, error?: { code: number; message: string }) => {
    const frame = error
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result }
    process.stdout.write(`${JSON.stringify(frame)}\n`)
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    void (async () => {
      let req: { id?: unknown; method?: string; params?: Record<string, unknown> }
      try {
        req = JSON.parse(line) as typeof req
      } catch {
        writeResponse(null, undefined, { code: -32700, message: 'Parse error' })
        return
      }
      const id = req.id ?? null
      const method = String(req.method ?? '')
      const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>
      const verified = (params['_verifiedContext'] && typeof params['_verifiedContext'] === 'object'
        ? (params['_verifiedContext'] as Partial<VerifiedCallContext>)
        : undefined)

      try {
        if (method === 'initialize') {
          writeResponse(id, {
            protocolVersion: '2025-11-25',
            serverInfo: { name: plugin.manifest.id, version: plugin.manifest.version },
            capabilities: { tools: {} },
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
          const args = (params['arguments'] && typeof params['arguments'] === 'object'
            ? (params['arguments'] as Record<string, unknown>)
            : {})
          const res = await handler(args, makeCtx(verified))
          writeResponse(id, res)
          return
        }
        if (method === 'http.handle') {
          const httpMethod = String(params['method'] ?? 'GET').toUpperCase()
          const path = String(params['path'] ?? '').replace(/^\/+/, '')
          const handler =
            plugin.routes[`${httpMethod}:${path}`]
            ?? plugin.routes[path]
            ?? plugin.routes[`${httpMethod}:*`]
            ?? plugin.routes['*']
          if (!handler) {
            writeResponse(id, undefined, { code: -32601, message: `No HTTP handler for ${httpMethod} ${path}` })
            return
          }
          const res = await handler(
            {
              method: httpMethod,
              path,
              query: (params['query'] as Record<string, unknown>) ?? {},
              body: (params['body'] as Record<string, unknown>) ?? {},
            },
            makeCtx(verified),
          )
          writeResponse(id, res)
          return
        }
        if (method === 'migration.export' && plugin.migration?.export) {
          const res = await plugin.migration.export(
            { includeSensitive: Boolean(params['includeSensitive']) },
            makeCtx(verified),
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
            makeCtx(verified),
          )
          writeResponse(id, res)
          return
        }
        if (method === 'migration.fullResync' && plugin.migration?.fullResync) {
          const res = await plugin.migration.fullResync(
            { ...(typeof params['reason'] === 'string' ? { reason: params['reason'] } : {}) },
            makeCtx(verified),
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
