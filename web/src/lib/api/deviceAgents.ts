/**
 * Client REST helpers for scanning and hot-enabling/disabling CLI & ACP agents on any online
 * DeviceNode advertising `cli-agent-host` (e.g. Linux servers running `anywhereai-chief`).
 */
import { hubClient } from './index'
import type { HubDevice } from './mappers'
import type { ScanAgent } from '../setup'

export interface RemoteDeviceScanResult {
  deviceId: string
  agents: ScanAgent[]
  enabledIds: string[]
  cliHomeDir?: string
  scannedAt: number
}

export interface RemoteDeviceEnableResult {
  deviceId: string
  enabledIds: string[]
  addedIds: string[]
  removedIds: string[]
  agents: ScanAgent[]
}

/** Pure capability check: true when a Hub device advertises remote CLI/ACP agent scanning (`cli-agent-host`). */
export function deviceSupportsCliScan(device: Pick<HubDevice, 'meta'> | null | undefined): boolean {
  const caps = device?.meta?.capabilities
  if (!Array.isArray(caps)) return false
  return caps.includes('cli-agent-host')
}

export async function scanRemoteDeviceAgents(
  deviceId: string,
  opts: { force?: boolean; includeMissing?: boolean } = {},
): Promise<RemoteDeviceScanResult> {
  return hubClient.post<RemoteDeviceScanResult>(
    `/api/v1/devices/${encodeURIComponent(deviceId)}/agents/scan`,
    {
      ...(opts.force ? { force: true } : {}),
      ...(opts.includeMissing !== undefined ? { includeMissing: opts.includeMissing } : {}),
    },
    { timeoutMs: 45_000 },
  )
}

export async function setRemoteDeviceEnabledAgents(
  deviceId: string,
  input: { ids?: string[]; add?: string[]; remove?: string[] },
): Promise<RemoteDeviceEnableResult> {
  return hubClient.post<RemoteDeviceEnableResult>(
    `/api/v1/devices/${encodeURIComponent(deviceId)}/agents/enable`,
    input,
    { timeoutMs: 60_000 },
  )
}
