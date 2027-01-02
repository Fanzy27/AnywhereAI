/**
 * Adaptive per-agent and per-session `/` commands, skills, and modes client (live mode).
 * Mirrors catalog.ts caching + defensive parsing so malformed entries never crash the composer.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, isApiError } from './client'
import { wireCatalogAgentId } from './catalog'
import { hubClient } from './index'
import { hubKey, useHub } from './hub'
import type {
  AgentCommandsResult,
  AgentModeDecl,
  CommandScope,
  CommandSource,
  SessionCommandResult,
  SessionCommandsResult,
  SlashCommandDecl,
} from './protocol'
import type { InputAttachment } from '../../../../packages/protocol/src/deliver.ts'
import { storeModeEpoch, storePatchMeta } from '../../features/live/sessionStore'

export const COMMANDS_TTL_MS = 60_000
export const EMPTY_COMMANDS_TTL_MS = 3_000

const VALID_SOURCES: ReadonlySet<string> = new Set(['native', 'skill', 'custom', 'platform'])
const VALID_SCOPES: ReadonlySet<string> = new Set(['builtin', 'user', 'project', 'plugin'])

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const asErr = (e: unknown): ApiError => (isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

/** Parse one SlashCommandDecl; strips leading `/` defensively and drops malformed entries. */
export function parseSlashCommandDecl(raw: unknown): SlashCommandDecl | null {
  if (!isObj(raw)) return null
  const rawName = str(raw.name)
  if (!rawName) return null
  const name = rawName.replace(/^\/+/, '').trim()
  if (!name) return null
  const source = typeof raw.source === 'string' && VALID_SOURCES.has(raw.source) ? (raw.source as CommandSource) : null
  if (!source) return null
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  const argumentHint = str(raw.argumentHint)
  const scope = typeof raw.scope === 'string' && VALID_SCOPES.has(raw.scope) ? (raw.scope as CommandScope) : undefined
  const aliases = Array.isArray(raw.aliases)
    ? raw.aliases.map((a) => (typeof a === 'string' ? a.replace(/^\/+/, '').trim() : '')).filter(Boolean)
    : undefined
  const modeAction = str(raw.modeAction)
  return {
    name,
    description,
    source,
    ...(argumentHint ? { argumentHint } : {}),
    ...(scope ? { scope } : {}),
    ...(aliases?.length ? { aliases } : {}),
    ...(typeof raw.acceptsAttachments === 'boolean' ? { acceptsAttachments: raw.acceptsAttachments } : {}),
    ...(modeAction ? { modeAction } : {}),
  }
}

export function parseAgentModeDecl(raw: unknown): AgentModeDecl | null {
  if (!isObj(raw)) return null
  const id = str(raw.id)
  const label = str(raw.label)
  if (!id || !label) return null
  const description = str(raw.description)
  return { id, label, ...(description ? { description } : {}) }
}

function parseCommandList(raw: unknown): SlashCommandDecl[] {
  if (!Array.isArray(raw)) return []
  const out: SlashCommandDecl[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const parsed = parseSlashCommandDecl(item)
    if (!parsed) continue
    const k = parsed.name.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(parsed)
  }
  return out
}

function parseModeList(raw: unknown): AgentModeDecl[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AgentModeDecl[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const parsed = parseAgentModeDecl(item)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    out.push(parsed)
  }
  return out
}

export function parseAgentCommands(raw: unknown, agentId = ''): AgentCommandsResult | null {
  if (!isObj(raw)) return null
  if (!Array.isArray(raw.commands)) return null
  const id = str(raw.agentId) ?? str(agentId)
  const commands = parseCommandList(raw.commands)
  const modes = parseModeList(raw.modes)
  const source = raw.source === 'runtime' || raw.source === 'static' ? raw.source : undefined
  return {
    ...(id ? { agentId: id } : {}),
    commands,
    ...(modes !== undefined ? { modes } : {}),
    ...(source ? { source } : {}),
  }
}

export function parseSessionCommands(raw: unknown, sessionId = ''): SessionCommandsResult | null {
  if (!isObj(raw)) return null
  if (!Array.isArray(raw.commands)) return null
  const id = str(raw.sessionId) ?? str(sessionId)
  const commands = parseCommandList(raw.commands)
  const modes = parseModeList(raw.modes)
  const planMode = typeof raw.planMode === 'boolean' ? raw.planMode : undefined
  const modeId = str(raw.modeId)
  return {
    ...(id ? { sessionId: id } : {}),
    commands,
    ...(modes !== undefined ? { modes } : {}),
    ...(planMode !== undefined ? { planMode } : {}),
    ...(modeId ? { modeId } : {}),
  }
}

export function parseSessionCommandResult(raw: unknown): SessionCommandResult | null {
  if (!isObj(raw) || typeof raw.ok !== 'boolean') return null
  const output = typeof raw.output === 'string' ? raw.output : undefined
  const error = typeof raw.error === 'string' ? raw.error : undefined
  const modeId = str(raw.modeId)
  const planMode = typeof raw.planMode === 'boolean' ? raw.planMode : undefined
  const handled = typeof raw.handled === 'boolean' ? raw.handled : undefined
  const stateDelta = isObj(raw.stateDelta) ? (raw.stateDelta as SessionCommandResult['stateDelta']) : undefined
  return {
    ok: raw.ok,
    ...(handled !== undefined ? { handled } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(planMode !== undefined ? { planMode } : {}),
    ...(modeId ? { modeId } : {}),
    ...(stateDelta ? { stateDelta } : {}),
  }
}

export function agentCommandsPath(wireId: string, deviceId?: string | null, cwd?: string | null): string {
  const base = `/api/v1/agents/${encodeURIComponent(wireId)}/commands`
  const params = new URLSearchParams()
  if (deviceId) params.set('deviceId', deviceId)
  const cleanCwd = cwd?.trim()
  if (cleanCwd && !cleanCwd.startsWith('~')) params.set('cwd', cleanCwd)
  const q = params.toString()
  return q ? `${base}?${q}` : base
}

/* ---------------- cache + hooks ---------------- */

interface Entry { at: number; data: AgentCommandsResult }
const cache = new Map<string, Entry>()
const inflight = new Map<string, Promise<AgentCommandsResult>>()

export async function fetchAgentCommands(
  wireId: string,
  deviceId?: string | null,
  cwd?: string | null,
  force = false,
  hk = 'default',
): Promise<AgentCommandsResult> {
  const cleanCwd = cwd?.trim()
  const normCwd = cleanCwd && !cleanCwd.startsWith('~') ? cleanCwd : ''
  const key = `commands:${hk}:${deviceId ?? ''}:${wireId}:${normCwd}`
  const hit = cache.get(key)
  const hitEmpty = hit && hit.data.commands.length === 0 && (!hit.data.modes || hit.data.modes.length === 0)
  if (!force && hit && Date.now() - hit.at < (hitEmpty ? EMPTY_COMMANDS_TTL_MS : COMMANDS_TTL_MS)) return hit.data
  const running = inflight.get(key)
  if (running) return running
  const p = (async () => {
    const r = await hubClient.get<unknown>(agentCommandsPath(wireId, deviceId, normCwd || undefined), { timeoutMs: 30_000 })
    const parsed = parseAgentCommands(r, wireId)
    if (!parsed) throw new ApiError('E_VALIDATION', 'agent commands response failed validation')
    cache.set(key, { at: Date.now(), data: parsed })
    return parsed
  })().finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

export interface AgentCommandsState {
  data?: AgentCommandsResult
  loading: boolean
  error: ApiError | null
  refresh(): Promise<void>
}

export function useAgentCommands(
  agentId: string | undefined,
  deviceId?: string | null,
  cwd?: string | null,
): AgentCommandsState {
  const hub = useHub()
  const hk = hub ? hubKey(hub) : ''
  const wire = agentId ? wireCatalogAgentId(agentId) : ''
  const dev = deviceId ?? null
  const cleanCwd = cwd?.trim()
  const normCwd = cleanCwd && !cleanCwd.startsWith('~') ? cleanCwd : ''
  const key = hub && wire ? `commands:${hk}:${dev ?? ''}:${wire}:${normCwd}` : ''

  const [data, setData] = useState<AgentCommandsResult | undefined>(() => (key ? cache.get(key)?.data : undefined))
  const [loading, setLoading] = useState<boolean>(() => !!key && !cache.get(key))
  const [error, setError] = useState<ApiError | null>(null)
  const keyRef = useRef(key); keyRef.current = key
  const wireRef = useRef(wire); wireRef.current = wire
  const devRef = useRef(dev); devRef.current = dev
  const cwdRef = useRef(normCwd); cwdRef.current = normCwd
  const hkRef = useRef(hk); hkRef.current = hk

  useEffect(() => {
    const hit = key ? cache.get(key)?.data : undefined
    setData(hit)
    setError(null)
    setLoading(!!key && !hit)
    if (!key) return
    const fresh = cache.get(key) !== undefined && Date.now() - cache.get(key)!.at < COMMANDS_TTL_MS
    if (fresh) return
    let dead = false
    void fetchAgentCommands(wire, dev, normCwd || undefined, false, hk)
      .then((res) => { if (!dead) { setData(res); setError(null) } })
      .catch((e) => { if (!dead) setError(asErr(e)) })
      .finally(() => { if (!dead) setLoading(false) })
    return () => { dead = true }
  }, [key, wire, dev, normCwd, hk])

  const refresh = useCallback(async () => {
    const k = keyRef.current
    if (!k) return
    setLoading(true)
    try {
      setData(await fetchAgentCommands(wireRef.current, devRef.current, cwdRef.current || undefined, true, hkRef.current))
      setError(null)
    } catch (e) {
      setError(asErr(e))
    } finally {
      setLoading(false)
    }
  }, [])

  return { data, loading, error, refresh }
}

export async function fetchSessionCommands(sessionId: string): Promise<SessionCommandsResult> {
  const r = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/commands`)
  const parsed = parseSessionCommands(r, sessionId)
  if (!parsed) throw new ApiError('E_VALIDATION', 'session commands response failed validation')
  return parsed
}

export interface SessionCommandsState {
  data?: SessionCommandsResult
  loading: boolean
  error: ApiError | null
  refresh(): Promise<void>
}

/**
 * Apply a `GET /sessions/:id/commands` response to the live session store without clobbering
 * newer `modeId` / `planMode` updates from concurrent `PATCH /sessions/:id` or SSE `mode_changed` events.
 */
export function applySessionCommandsResult(
  targetHk: string,
  sid: string,
  res: SessionCommandsResult,
  startEpoch: number,
): SessionCommandsResult {
  const modeFresh = !targetHk || storeModeEpoch(targetHk, sid) === startEpoch
  const applied: SessionCommandsResult = modeFresh
    ? res
    : { sessionId: res.sessionId, commands: res.commands, ...(res.modes !== undefined ? { modes: res.modes } : {}) }
  if (targetHk) {
    storePatchMeta(
      targetHk,
      sid,
      {
        commands: applied.commands,
        ...(applied.modes !== undefined ? { availableModes: applied.modes } : {}),
        ...(modeFresh && applied.planMode !== undefined ? { planMode: applied.planMode } : {}),
        ...(modeFresh && applied.modeId !== undefined ? { modeId: applied.modeId } : {}),
      },
      { modeAuthoritative: false },
    )
  }
  return applied
}

export function useSessionCommands(
  sessionId: string | undefined,
  opts?: { enabled?: boolean; hubKey?: string },
): SessionCommandsState {
  const hub = useHub()
  const hk = opts?.hubKey ?? (hub ? hubKey(hub) : '')
  const enabled = (opts?.enabled ?? true) && !!hub && !!sessionId
  const [data, setData] = useState<SessionCommandsResult | undefined>(undefined)
  const [loading, setLoading] = useState<boolean>(false)
  const [error, setError] = useState<ApiError | null>(null)
  const sidRef = useRef(sessionId); sidRef.current = sessionId
  const hkRef = useRef(hk); hkRef.current = hk

  useEffect(() => {
    setData(undefined)
    setError(null)
    if (!enabled || !sessionId) { setLoading(false); return }
    let dead = false
    const startEpoch = hk ? storeModeEpoch(hk, sessionId) : 0
    setLoading(true)
    void fetchSessionCommands(sessionId)
      .then((res) => {
        if (dead) return
        const applied = applySessionCommandsResult(hk, sessionId, res, startEpoch)
        setData(applied)
        setError(null)
      })
      .catch((e) => { if (!dead) setError(asErr(e)) })
      .finally(() => { if (!dead) setLoading(false) })
    return () => { dead = true }
  }, [enabled, sessionId, hk])

  const refresh = useCallback(async () => {
    const sid = sidRef.current
    if (!sid) return
    const targetHk = hkRef.current
    const startEpoch = targetHk ? storeModeEpoch(targetHk, sid) : 0
    setLoading(true)
    try {
      const res = await fetchSessionCommands(sid)
      const applied = applySessionCommandsResult(targetHk, sid, res, startEpoch)
      if (sidRef.current !== sid || hkRef.current !== targetHk) return
      setData(applied)
      setError(null)
    } catch (e) {
      if (sidRef.current !== sid || hkRef.current !== targetHk) return
      setError(asErr(e))
    } finally {
      if (sidRef.current === sid && hkRef.current === targetHk) setLoading(false)
    }
  }, [])

  return { data, loading, error, refresh }
}

export async function executeSessionCommand(
  sessionId: string,
  input: { command: string; args?: string; attachments?: InputAttachment[] },
): Promise<SessionCommandResult> {
  const command = input.command.replace(/^\/+/, '').trim()
  const r = await hubClient.post<unknown>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/commands`, {
    command,
    ...(input.args !== undefined ? { args: input.args } : {}),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
  })
  const parsed = parseSessionCommandResult(r)
  if (!parsed) throw new ApiError('E_VALIDATION', 'command result response failed validation')
  return parsed
}

export function __clearCommandsCache(): void {
  cache.clear()
  inflight.clear()
}
