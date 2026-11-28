/**
 * Hub wire shapes -> the UI types in data/types.ts. Pure functions (no React, no zod), unit-tested by scripts/live-api.mjs.
 * Hub shapes: GET /devices, /agents, /sessions (server/core/src/http/server.ts); SessionMeta in packages/protocol/src/session.ts.
 */
import type { Agent, AgentState, Device, DeviceState, Platform, Session, Tier } from '../../data/types'
import type { SessionMeta } from './protocol'

const PLATFORMS: readonly Platform[] = ['macos', 'windows', 'linux', 'android', 'ios', 'web']
/** Tool tiers a device may declare in `node.hello`; anything else is dropped instead of being shown as a guess. */
const TIERS: readonly Tier[] = ['read', 'act', 'control', 'never']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const iso = (ms: number | undefined): string => new Date(ms ?? 0).toISOString()

export interface HubDeviceMeta {
  transport?: string
  sshHost?: string
  relayedBy?: string
  remoteHostname?: string
  remoteHome?: string
  [k: string]: unknown
}
export interface HubAgent { id: string; deviceId: string; deviceName: string; deviceOnline: boolean; deviceMeta?: HubDeviceMeta; kind: string; name?: string; state: string; defaultPermission?: 'read' | 'write' | 'full'; engine?: { runtime?: string; version?: string; model?: string }; capabilities?: { fork?: 'native' | 'snapshot' | 'none' } }
/** `presence` / `tools` / `meta` are what the device declared in `node.hello` (GET /devices passes them through). */
export interface HubDevice { id: string; name: string; platform: string; createdAt: number; revoked: boolean; online: boolean; role?: 'device' | 'client'; clientKind?: string; lastUsedAt?: number; presence?: { state?: string; lastActivityAt?: number; focusApp?: string; battery?: number; active?: boolean } | null; tools?: { name?: string; tier?: string; description?: string }[]; agents: unknown[]; meta?: HubDeviceMeta }

/** Session fields the hub owns that are not part of the demo `Session` shape (data/types.ts belongs to the chat track). */
export type SessionTitleSource = 'default' | 'auto' | 'user' | 'engine'
export interface SessionExtras { model?: string; effort?: string; titleSource?: SessionTitleSource; pendingCount?: number; lastTurnReason?: 'done' | 'cancelled' | 'error' | 'overflow' }
export type MappedSession = Session & SessionExtras

/** Declared tools as the UI `Device` can hold them (`{name, tier}`); unknown/blank entries are dropped. */
export function mapTools(raw: unknown): { name: string; tier: Tier }[] {
  if (!Array.isArray(raw)) return []
  const out: { name: string; tier: Tier }[] = []
  for (const t of raw) {
    if (!isObj(t)) continue
    const name = str(t.name), tier = str(t.tier)
    if (!name || !tier || !(TIERS as readonly string[]).includes(tier)) continue
    out.push({ name, tier: tier as Tier })
  }
  return out
}

/** A revoked device is gone from the UI list (Settings keeps it out; the hub keeps it for audit). */
export function mapDevice(d: HubDevice): Device {
  const p = isObj(d.presence) ? d.presence : {}
  const presenceState = str(p.state)
  const state: DeviceState = !d.online ? 'offline' : presenceState === 'intermittent' ? 'intermittent' : 'online'
  const platform = (PLATFORMS as readonly string[]).includes(d.platform) ? (d.platform as Platform) : 'linux'
  return {
    id: d.id, name: d.name, platform, state, active: d.online && p.active === true,
    ...(num(p.battery) !== undefined ? { battery: num(p.battery)! } : {}),
    lastSeen: iso(num(p.lastActivityAt) ?? d.createdAt),    // the hub keeps no `last seen`; presence activity, else the pairing time
    ...(str(p.focusApp) ? { focusApp: str(p.focusApp)! } : {}),
    tools: mapTools(d.tools),                                 // declared in node.hello; [] = the device declared none
  }
}

const READINESS: Record<string, AgentState> = { ready: 'idle', busy: 'working', offline: 'offline', needs_login: 'blocked', unavailable: 'offline' }
/** Agent identifiers in the protocol are unique within a device. UI identifiers span devices. */
export const uiAgentId = (deviceId: string | null | undefined, agentId: string): string => deviceId ? `${deviceId}:${agentId}` : agentId
export const wireAgentId = (deviceId: string, uiId: string): string => uiId.startsWith(deviceId + ':') ? uiId.slice(deviceId.length + 1) : uiId
export function mapAgent(a: HubAgent): Agent {
  const rt = a.engine?.runtime ?? 'agent'
  const kind: Agent['kind'] = a.kind === 'device-bot' ? 'device-bot' : a.kind === 'external' ? 'external' : a.kind === 'server-bot' ? 'server-bot' : a.kind === 'super' ? 'super' : 'cli'
  return {
    id: uiAgentId(a.deviceId, a.id), name: a.name ?? rt, role: [a.deviceName, rt, a.engine?.version].filter(Boolean).join(' '), kind, deviceId: a.deviceId, ...(a.deviceName ? { deviceName: a.deviceName } : {}),
    // Older/partial `/agents` payloads omit deviceOnline; only an explicit false means offline.
    state: a.deviceOnline === false ? 'offline' : (READINESS[a.state] ?? 'idle'),
    ...(a.defaultPermission ? { defaultPermission: a.defaultPermission } : {}),
    // Display-only: the model the device says the agent currently runs. The *switchable* choices come from
    // `useAgentCatalog` (GET /agents/:id/catalog), never from this field.
    model: a.engine?.model ?? rt, tokensToday: 0, docScope: { read: '*', write: '' }, ...(a.capabilities?.fork ? { fork: a.capabilities.fork } : {}),
  }
}

/** Hub session -> UI session. An untitled hub session maps to '' (the UI decides how to name it); new hub fields ride along. */
export function mapSession(s: SessionMeta): MappedSession {
  return {
    id: s.id, agentId: uiAgentId(s.deviceId, s.agentId), title: s.title ?? '', ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.engineRef ? { engineRef: s.engineRef } : {}),
    noProject: s.noProject ?? false, state: s.state, startedBy: s.startedBy, writes: s.writes, permissionMode: s.permissionMode ?? (s.writes ? 'write' : 'read'), ...(s.taskId ? { taskId: s.taskId } : {}),
    lastAt: iso(s.lastAt ?? s.createdAt), ...(s.queued ? { queued: s.queued } : {}),
    ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}),
    ...(s.titleSource ? { titleSource: s.titleSource } : {}), ...(typeof s.pendingCount === 'number' ? { pendingCount: s.pendingCount } : {}), ...(s.lastTurnReason ? { lastTurnReason: s.lastTurnReason } : {}),
  }
}

/** List filters: hub-internal fork sessions never reach the UI. */
export const visibleSession = (s: SessionMeta): boolean => s.kind !== 'ask-fork'
