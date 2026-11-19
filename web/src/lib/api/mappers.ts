/**
 * Hub wire shapes -> the UI types in data/types.ts. Pure functions (no React, no zod), unit-tested by scripts/live-api.mjs.
 * Hub shapes: GET /devices, /agents, /sessions (server/core/src/http/server.ts); SessionMeta in packages/protocol/src/session.ts.
 */
import type { Agent, AgentState, Device, DeviceState, Platform, Session } from '../../data/types'
import type { SessionMeta } from './protocol'

const PLATFORMS: readonly Platform[] = ['macos', 'windows', 'linux', 'android', 'ios', 'web']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const iso = (ms: number | undefined): string => new Date(ms ?? 0).toISOString()

export interface HubAgent { id: string; deviceId: string; deviceName: string; deviceOnline: boolean; kind: string; name?: string; state: string; engine?: { runtime?: string; version?: string; model?: string } }
export interface HubDevice { id: string; name: string; platform: string; createdAt: number; revoked: boolean; online: boolean; presence?: { state?: string; lastActivityAt?: number; focusApp?: string; battery?: number; active?: boolean } | null; agents: unknown[] }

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
    tools: [],                                                // GET /devices does not return declared tools yet
  }
}

const READINESS: Record<string, AgentState> = { ready: 'idle', busy: 'working', offline: 'offline', needs_login: 'blocked', unavailable: 'offline' }
export function mapAgent(a: HubAgent): Agent {
  const rt = a.engine?.runtime ?? 'agent'
  const kind: Agent['kind'] = a.kind === 'device-bot' ? 'device-bot' : a.kind === 'external' ? 'external' : a.kind === 'server-bot' ? 'server-bot' : a.kind === 'super' ? 'super' : 'cli'
  return {
    id: a.id, name: a.name ?? rt, role: [rt, a.engine?.version].filter(Boolean).join(' '), kind, deviceId: a.deviceId,
    state: a.deviceOnline ? (READINESS[a.state] ?? 'idle') : 'offline',
    model: a.engine?.model ?? rt, tokensToday: 0, docScope: { read: '*', write: '' },
  }
}

export function mapSession(s: SessionMeta): Session {
  return {
    id: s.id, agentId: s.agentId, title: s.title || '…', ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.engineRef ? { engineRef: s.engineRef } : {}),
    state: s.state, startedBy: s.startedBy, writes: s.writes, ...(s.taskId ? { taskId: s.taskId } : {}),
    lastAt: iso(s.lastAt ?? s.createdAt), ...(s.queued ? { queued: s.queued } : {}),
  }
}

/** List filters: hub-internal fork sessions never reach the UI. */
export const visibleSession = (s: SessionMeta): boolean => s.kind !== 'ask-fork'
