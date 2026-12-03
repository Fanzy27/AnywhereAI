/**
 * Per-agent model catalogue (live mode): which models/efforts the *device* actually offers right now.
 * Source: `GET /api/v1/agents/:id/catalog` (bugfix contract 2026-11-22 §2/§3.1). Own work; one shared cache.
 *
 * Rules that matter for the UI:
 *  - `models: []` means "could not read the device catalogue": the UI degrades (no dropdown), it never invents a list.
 *  - `canSwitch: false` means a switch only applies to the next session; callers must say so instead of pretending.
 *  - `source: 'static'` means the adapter fell back to a built-in list (still real, just not read from the engine).
 *  - Cache 60 s per (hub, agent); a manual `refresh()` bypasses it. Errors (503 E_DEVICE_OFFLINE, 404, 501) stay errors.
 * Pure parsing helpers are unit-tested by scripts/live-api.mjs.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, isApiError } from './client'
import { hubClient } from './index'
import { hubKey, useHub } from './hub'

export interface EffortDecl { id: string; name?: string }
export interface ModelDecl { id: string; name?: string; contextWindow?: number; efforts?: { id: string; name?: string }[]; defaultEffort?: string }
export interface AgentCatalog {
  agentId: string
  /** Models the device really offers; empty = the catalogue could not be read (no guessing). */
  models: ModelDecl[]
  /** The model the session runs with now (runtime fact, not a UI choice). */
  model?: string
  effort?: string
  /** false = a change can only take effect in the next session. */
  canSwitch: boolean
  source: 'runtime' | 'static'
}

export const CATALOG_TTL_MS = 60_000
export const EMPTY_CATALOG_TTL_MS = 3_000

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** UI agent ids span devices (`<deviceId>:<agentId>`); the catalog route takes the wire id. */
export function wireCatalogAgentId(uiId: string): string {
  const i = uiId.indexOf(':')
  return i > 0 && i < uiId.length - 1 ? uiId.slice(i + 1) : uiId
}

/**
 * `/api/v1/agents/:agentId/catalog` path. Agent ids are unique per DEVICE, so the owning device must travel with the
 * request: several devices can declare `codex` (this is why the codex picker used to fail with E_DEVICE_AMBIGUOUS).
 */
export function catalogPath(wireId: string, deviceId?: string | null): string {
  const base = `/api/v1/agents/${encodeURIComponent(wireId)}/catalog`
  return deviceId ? `${base}?deviceId=${encodeURIComponent(deviceId)}` : base
}

function parseEfforts(raw: unknown): { id: string; name?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: { id: string; name?: string }[] = []
  for (const e of raw) {
    if (!isObj(e)) continue
    const id = str(e.id)
    if (id) out.push({ id, ...(str(e.name) ? { name: str(e.name)! } : {}) })
  }
  return out.length ? out : undefined
}

/** One model declaration; null when it has no usable id (a malformed entry is dropped, never rendered). */
export function parseModelDecl(raw: unknown): ModelDecl | null {
  if (!isObj(raw)) return null
  const id = str(raw.id)
  if (!id) return null
  const efforts = parseEfforts(raw.efforts)
  const defaultEffort = str(raw.defaultEffort)
  const cw = typeof raw.contextWindow === 'number' && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0 ? Math.round(raw.contextWindow) : undefined
  return {
    id,
    ...(str(raw.name) ? { name: str(raw.name)! } : {}),
    ...(cw !== undefined ? { contextWindow: cw } : {}),
    ...(efforts ? { efforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  }
}

/** `{catalog}` / bare catalog body -> AgentCatalog; null when the body is not a catalogue (caller reports an error). */
export function parseCatalog(raw: unknown, agentId = ''): AgentCatalog | null {
  if (!isObj(raw)) return null
  const body = isObj(raw.catalog) ? raw.catalog : raw
  const id = str(body.agentId) ?? str(agentId)
  if (!id || !Array.isArray(body.models)) return null
  const models: ModelDecl[] = []
  for (const m of body.models) { const p = parseModelDecl(m); if (p) models.push(p) }
  const model = str(body.model), effort = str(body.effort)
  return {
    agentId: id,
    models,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    canSwitch: body.canSwitch === true,
    source: body.source === 'runtime' ? 'runtime' : 'static',
  }
}

/** The model declaration for `id`, or the current/first model when `id` is absent/unknown. */
export function modelOf(c: AgentCatalog | undefined, id?: string): ModelDecl | undefined {
  if (!c) return undefined
  const want = id ?? c.model
  return (want ? c.models.find((m) => m.id === want) : undefined) ?? (c.model ? c.models.find((m) => m.id === c.model) : undefined) ?? c.models[0]
}
/** Efforts the given model supports ([] = no effort control for this model). */
export const effortsOf = (c: AgentCatalog | undefined, modelId?: string): { id: string; name?: string }[] => modelOf(c, modelId)?.efforts ?? []
/** Effort to show as selected: the session's current effort, else the model's default, else none. */
export function effortOf(c: AgentCatalog | undefined, modelId?: string): string | undefined {
  const m = modelOf(c, modelId)
  return c?.effort ?? m?.defaultEffort ?? m?.efforts?.[0]?.id
}
/** Model id to show as selected. */
export const modelIdOf = (c: AgentCatalog | undefined): string | undefined => modelOf(c)?.id

/* ---------------- hook ---------------- */

interface Entry { at: number; data: AgentCatalog }
const cache = new Map<string, Entry>()
const inflight = new Map<string, Promise<AgentCatalog>>()
const asErr = (e: unknown): ApiError => (isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

async function fetchCatalog(key: string, wireId: string, deviceId: string | null, force: boolean): Promise<AgentCatalog> {
  const hit = cache.get(key)
  const ttl = hit && hit.data.models.length === 0 ? EMPTY_CATALOG_TTL_MS : CATALOG_TTL_MS
  if (!force && hit && Date.now() - hit.at < ttl) return hit.data
  const running = inflight.get(key)
  if (running) return running
  const p = (async () => {
    const r = await hubClient.get<unknown>(catalogPath(wireId, deviceId), { timeoutMs: 30_000 })
    const c = parseCatalog(r, wireId)
    if (!c) throw new ApiError('E_VALIDATION', 'catalog response failed validation')
    cache.set(key, { at: Date.now(), data: c })
    return c
  })().finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

export interface CatalogState {
  data?: AgentCatalog
  loading: boolean
  error: ApiError | null
  refresh(): Promise<void>
}

/**
 * Live-mode catalogue for one agent. Inert (no fetch, no data, no error) without a hub or without an agent id:
 * demo mode keeps its own mock engine list.
 */
export function useAgentCatalog(agentId: string | undefined, deviceId?: string | null): CatalogState {
  const hub = useHub()
  const wire = agentId ? wireCatalogAgentId(agentId) : ''
  const dev = deviceId ?? null
  const key = hub && wire ? `catalog:${hubKey(hub)}:${dev ?? ''}:${wire}` : ''
  const [data, setData] = useState<AgentCatalog | undefined>(() => (key ? cache.get(key)?.data : undefined))
  const [loading, setLoading] = useState<boolean>(() => !!key && !cache.get(key))
  const [error, setError] = useState<ApiError | null>(null)
  const keyRef = useRef(key); keyRef.current = key
  const wireRef = useRef(wire); wireRef.current = wire
  const devRef = useRef(dev); devRef.current = dev

  useEffect(() => {
    const entry = key ? cache.get(key) : undefined
    const hit = entry?.data
    const ttl = hit && hit.models.length === 0 ? EMPTY_CATALOG_TTL_MS : CATALOG_TTL_MS
    const fresh = entry !== undefined && Date.now() - entry.at < ttl
    setData(hit); setError(null)
    setLoading(!!key && (!hit || !fresh))
    if (!key || fresh) return
    let dead = false
    void fetchCatalog(key, wire, dev, false)
      .then((c) => { if (!dead) { setData(c); setError(null) } })
      .catch((e) => { if (!dead) setError(asErr(e)) })
      .finally(() => { if (!dead) setLoading(false) })
    return () => { dead = true }
  }, [key, wire, dev])

  const refresh = useCallback(async () => {
    const k = keyRef.current
    if (!k) return
    setLoading(true)
    try { setData(await fetchCatalog(k, wireRef.current, devRef.current, true)); setError(null) }
    catch (e) { setError(asErr(e)) }
    finally { setLoading(false) }
  }, [])

  return { data, loading, error, refresh }
}

/** Invalidate the cached model catalogue for one agent (e.g. immediately after completing CLI sign-in). */
export function invalidateAgentCatalog(agentId: string, deviceId?: string | null): void {
  const wire = wireCatalogAgentId(agentId)
  if (!wire) return
  const suffix = `:${deviceId ?? ''}:${wire}`
  for (const k of cache.keys()) {
    if (k.endsWith(suffix)) cache.delete(k)
  }
}

/** Drop every cached agent catalogue (e.g. immediately after updating the user's model gateway or Chief model list). */
export function invalidateAllCatalogs(): void {
  cache.clear()
}

/** Test/QA hook: forget every cached catalogue. */
export function __clearCatalogCache() { cache.clear(); inflight.clear() }
