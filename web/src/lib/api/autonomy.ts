/**
 * Live-mode autonomy calibration, per-source extraction policy, and Agent x Device permission matrix API client.
 * Backend sources of truth: `server/core/src/extract/autonomy.ts`, `extract/routes.ts`, `chief/routes.ts`.
 */
import { hubClient } from './index'
import type { HubClient } from './client'
import { parsePolicy, type ExtractionPolicy, type PolicyUpdateInput } from './extraction'

export type PermissionTier = 'none' | 'read' | 'act'

export interface AutonomyCalibration {
  reviewedTotal: number
  approvedCount: number
  approvalRate: number | null
  autoAppliedCount: number
  autoUndoneCount: number
  acceptancesAccepted: number
  acceptancesRejected: number
}

export interface AutonomySourcePolicy extends ExtractionPolicy {
  dailyCap: number
}

export interface AutonomySource {
  sourceId: string
  name: string
  kind: string
  paused: boolean
  cloudAnalysis: boolean
  policy: AutonomySourcePolicy
}

export interface AutonomyDeviceAgent {
  agentId: string
  name: string
  kind: string
  tier: PermissionTier
  inherited: boolean
}

export interface AutonomyDevice {
  deviceId: string
  name: string
  platform: string
  online: boolean
  chiefTier: PermissionTier
  agents: AutonomyDeviceAgent[]
}

export interface AutonomySummary {
  windowDays: number
  calibration: AutonomyCalibration
  sources: AutonomySource[]
  devices: AutonomyDevice[]
}

export interface PermissionsMatrix {
  defaultTier: PermissionTier
  devices: AutonomyDevice[]
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const tierOf = (v: unknown, fallback: PermissionTier = 'none'): PermissionTier =>
  v === 'none' || v === 'read' || v === 'act' ? v : fallback

function parseMatrixDevices(rawDevices: unknown): AutonomyDevice[] {
  const devices: AutonomyDevice[] = []
  for (const d of arr(rawDevices)) {
    if (!isObj(d)) continue
    const deviceId = str(d.deviceId)
    if (!deviceId) continue
    const chiefTier = tierOf(d.chiefTier, 'read')
    const agents: AutonomyDeviceAgent[] = []
    for (const ag of arr(d.agents)) {
      if (!isObj(ag)) continue
      const agentId = str(ag.agentId)
      if (!agentId) continue
      agents.push({
        agentId,
        name: str(ag.name) ?? agentId,
        kind: str(ag.kind) ?? 'cli',
        tier: tierOf(ag.tier, chiefTier),
        inherited: ag.inherited !== false,
      })
    }
    devices.push({
      deviceId,
      name: str(d.name) ?? deviceId,
      platform: str(d.platform) ?? 'linux',
      online: d.online === true,
      chiefTier,
      agents,
    })
  }
  return devices
}

export function parsePermissionsMatrix(raw: unknown): PermissionsMatrix {
  const o = isObj(raw) ? raw : {}
  return {
    defaultTier: tierOf(o.defaultTier, 'read'),
    devices: parseMatrixDevices(o.devices),
  }
}

export function parseAutonomySummary(raw: unknown): AutonomySummary {
  const o = isObj(raw) ? raw : {}
  const cal = isObj(o.calibration) ? o.calibration : {}
  const reviewedTotal = num(cal.reviewedTotal) ?? 0
  const approvedCount = num(cal.approvedCount) ?? 0
  const rawRate = cal.approvalRate
  const approvalRate = rawRate === null ? null : (num(rawRate) ?? (reviewedTotal > 0 ? Math.round((approvedCount / reviewedTotal) * 100) : null))

  const sources: AutonomySource[] = []
  for (const s of arr(o.sources)) {
    if (!isObj(s)) continue
    const sourceId = str(s.sourceId)
    if (!sourceId) continue
    const rawPol = isObj(s.policy) ? s.policy : {}
    const parsedPol = parsePolicy(rawPol, sourceId)
    const dailyCap = num(rawPol.dailyCap) ?? 20
    sources.push({
      sourceId,
      name: str(s.name) ?? sourceId,
      kind: str(s.kind) ?? 'webhook',
      paused: s.paused === true,
      cloudAnalysis: s.cloudAnalysis === true,
      policy: { ...parsedPol, dailyCap },
    })
  }

  const devices = parseMatrixDevices(o.devices)

  return {
    windowDays: num(o.windowDays) ?? 7,
    calibration: {
      reviewedTotal,
      approvedCount,
      approvalRate,
      autoAppliedCount: num(cal.autoAppliedCount) ?? 0,
      autoUndoneCount: num(cal.autoUndoneCount) ?? 0,
      acceptancesAccepted: num(cal.acceptancesAccepted) ?? 0,
      acceptancesRejected: num(cal.acceptancesRejected) ?? 0,
    },
    sources,
    devices,
  }
}

export async function fetchPermissionsMatrix(client: Pick<HubClient, 'get'> = hubClient): Promise<PermissionsMatrix> {
  const raw = await client.get<unknown>('/api/v1/permissions/matrix')
  return parsePermissionsMatrix(raw)
}

export async function fetchAutonomySummary(days = 7, client: Pick<HubClient, 'get'> = hubClient): Promise<AutonomySummary> {
  const raw = await client.get<unknown>('/api/v1/autonomy/summary', { query: { days } })
  return parseAutonomySummary(raw)
}

export async function updateSourcePolicy(
  sourceId: string,
  body: PolicyUpdateInput,
  client: Pick<HubClient, 'request'> = hubClient,
): Promise<AutonomySourcePolicy> {
  const raw = await client.request<unknown>('PUT', `/api/v1/sources/${encodeURIComponent(sourceId)}/policy`, { body })
  const o = isObj(raw) ? raw : {}
  const pol = isObj(o.policy) ? o.policy : {}
  const parsed = parsePolicy(pol, sourceId)
  const cap = num(pol.dailyCap) ?? body.dailyCap ?? 20
  return { ...parsed, dailyCap: cap }
}

export async function updateDeviceChiefTier(
  deviceId: string,
  tier: PermissionTier,
  client: Pick<HubClient, 'put'> = hubClient,
): Promise<{ deviceId: string; tier: PermissionTier }> {
  const raw = await client.put<{ deviceId?: string; tier?: PermissionTier }>(
    `/api/v1/devices/${encodeURIComponent(deviceId)}/chief-tier`,
    { tier },
  )
  return {
    deviceId: str(raw?.deviceId) ?? deviceId,
    tier: tierOf(raw?.tier, tier),
  }
}

export async function updateAgentDeviceTier(
  deviceId: string,
  agentId: string,
  tier: PermissionTier | null,
  client: Pick<HubClient, 'put'> = hubClient,
): Promise<{ deviceId: string; agentId: string; tier: PermissionTier; inherited: boolean }> {
  const raw = await client.put<{ deviceId?: string; agentId?: string; tier?: PermissionTier; inherited?: boolean }>(
    `/api/v1/devices/${encodeURIComponent(deviceId)}/agents/${encodeURIComponent(agentId)}/chief-tier`,
    { tier },
  )
  return {
    deviceId: str(raw?.deviceId) ?? deviceId,
    agentId: str(raw?.agentId) ?? agentId,
    tier: tierOf(raw?.tier, tier ?? 'read'),
    inherited: raw?.inherited === true || tier === null,
  }
}
