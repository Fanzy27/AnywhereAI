/**
 * Cross-platform native "Reveal in Finder / Show in File Explorer / Show in File Manager" React hook & executor.
 */
import { useCallback, useEffect, useState } from 'react'
import { getHub, hubClient, onHubChange, type HubConfig } from './api'
import { isApiError } from './api/client'
import { copyText } from './clipboard'
import { useT } from './i18n'
import { kind as runtimeKind } from './native'
import * as storeModule from './store'
import { errText } from '../features/live/errors'
import {
  ASCII_CONTROL_RE,
  UNC_OR_DEVICE_PREFIX_RE,
  evaluateRevealCapability,
  isLoopbackLocation,
  isUnsafeRevealPath,
  normalizeDesktopRevealOs,
  resolveRevealOsPlatform,
  resolveRevealTargetPath,
  revealLabelKeyForOs,
  type DesktopRevealOs,
  type EvaluateRevealCapabilityInput,
  type RevealCapability,
  type RevealDegradeReason,
  type RevealMode,
} from './fileRevealModel'

export {
  UNC_OR_DEVICE_PREFIX_RE,
  evaluateRevealCapability,
  isLoopbackLocation,
  isUnsafeRevealPath,
  normalizeDesktopRevealOs,
  resolveRevealOsPlatform,
  resolveRevealTargetPath,
  revealLabelKeyForOs,
  type DesktopRevealOs,
  type EvaluateRevealCapabilityInput,
  type RevealCapability,
  type RevealDegradeReason,
  type RevealMode,
}

interface ElectronFileRevealBridge {
  getLocalDevice(): Promise<
    | { ok: true; value: { deviceId: string | null; platform: string } }
    | { ok: false; error?: { code?: string; message?: string } }
  >
  reveal(input: { path: string; deviceId?: string; liveConnected?: boolean }): Promise<
    | { ok: true; value: { revealed: boolean; path: string; platform: string } }
    | { ok: false; error?: { code?: string; message?: string } }
  >
}

declare global {
  interface Window {
    aaFileReveal?: ElectronFileRevealBridge
  }
}

let cachedLocalDevice: { deviceId: string; platform: string | null } | null = null
let inFlightLocalDevicePromise: Promise<{ deviceId: string | null; platform: string | null }> | null = null

export function resetElectronLocalDeviceCache(): void {
  cachedLocalDevice = null
  inFlightLocalDevicePromise = null
}

/**
 * Query Electron main process for this computer's local paired deviceId.
 * Only caches a non-empty `deviceId` so startup/pre-pairing `null` responses never stick permanently.
 */
export function readElectronLocalDevice(opts?: { force?: boolean }): Promise<{ deviceId: string | null; platform: string | null }> {
  if (typeof window === 'undefined' || !window.aaFileReveal?.getLocalDevice) {
    return Promise.resolve({ deviceId: null, platform: null })
  }
  if (opts?.force) {
    resetElectronLocalDeviceCache()
  }
  if (cachedLocalDevice) {
    return Promise.resolve(cachedLocalDevice)
  }
  if (!inFlightLocalDevicePromise) {
    const req = window.aaFileReveal.getLocalDevice()
      .then((res) => {
        const rawId = res?.ok && typeof res.value?.deviceId === 'string' ? res.value.deviceId.trim() : ''
        const platform = res?.ok && typeof res.value?.platform === 'string' ? res.value.platform : null
        if (rawId) {
          cachedLocalDevice = { deviceId: rawId, platform }
          return cachedLocalDevice
        }
        return { deviceId: null, platform }
      })
      .catch(() => ({ deviceId: null, platform: null }))
      .finally(() => {
        if (inFlightLocalDevicePromise === req) inFlightLocalDevicePromise = null
      })
    inFlightLocalDevicePromise = req
  }
  return inFlightLocalDevicePromise
}

export type RevealExecutionResult =
  | { ok: true; mode: 'revealed'; path: string }
  | { ok: true; mode: 'copied'; path: string; reason: RevealDegradeReason }
  | { ok: false; code: string; message?: string; details?: Record<string, unknown> }

export async function executeFileReveal(opts: {
  path: string
  baseDir?: string | null
  capability: RevealCapability
  sessionId?: string | null
  deviceId?: string | null
}): Promise<RevealExecutionResult> {
  const resolved = resolveRevealTargetPath(opts.path, opts.baseDir)
  if (!resolved || ASCII_CONTROL_RE.test(resolved)) {
    return { ok: false, code: 'E_VALIDATION', message: 'Invalid file path' }
  }

  if (opts.capability.mode === 'copy-only') {
    await copyText(resolved)
    return { ok: true, mode: 'copied', path: resolved, reason: opts.capability.reason ?? 'unsupported' }
  }

  if (isUnsafeRevealPath(resolved)) {
    return { ok: false, code: 'E_VALIDATION', message: 'Unsafe file path' }
  }

  if (opts.capability.mode === 'electron-local') {
    const bridge = typeof window !== 'undefined' ? window.aaFileReveal : undefined
    if (!bridge?.reveal) {
      await copyText(resolved)
      return { ok: true, mode: 'copied', path: resolved, reason: 'unsupported' }
    }
    try {
      const res = await bridge.reveal({
        path: resolved,
        ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
        ...(getHub() ? { liveConnected: true } : {}),
      })
      if (res?.ok) {
        return { ok: true, mode: 'revealed', path: res.value.path || resolved }
      }
      const code = res?.error?.code || 'E_IO'
      if (code === 'E_REMOTE_DEVICE' || code === 'E_UNSUPPORTED_METHOD') {
        await copyText(resolved)
        return {
          ok: true,
          mode: 'copied',
          path: resolved,
          reason: code === 'E_REMOTE_DEVICE' ? 'remote_device' : 'unsupported',
        }
      }
      return { ok: false, code, message: res?.error?.message }
    } catch (e) {
      return { ok: false, code: 'E_IO', message: e instanceof Error ? e.message : String(e) }
    }
  }

  // `node-rpc` via Hub (`/api/v1/devices/:id/files/reveal` or `/api/v1/sessions/:id/files/reveal`)
  const endpoint = opts.deviceId
    ? `/api/v1/devices/${encodeURIComponent(opts.deviceId)}/files/reveal`
    : opts.sessionId
      ? `/api/v1/sessions/${encodeURIComponent(opts.sessionId)}/files/reveal`
      : null
  if (!endpoint) {
    await copyText(resolved)
    return { ok: true, mode: 'copied', path: resolved, reason: 'unsupported' }
  }
  try {
    const res = await hubClient.post<{ path: string; revealed: boolean; platform: string }>(endpoint, { path: resolved })
    return { ok: true, mode: 'revealed', path: res?.path || resolved }
  } catch (e) {
    if (isApiError(e)) {
      if (e.code === 'E_UNSUPPORTED_METHOD' || e.status === 404 || e.status === 405 || e.status === 501) {
        await copyText(resolved)
        return { ok: true, mode: 'copied', path: resolved, reason: 'unsupported' }
      }
      return {
        ok: false,
        code: e.code,
        message: e.message,
        ...(e.details && typeof e.details === 'object' ? { details: e.details as Record<string, unknown> } : {}),
      }
    }
    return { ok: false, code: 'E_NETWORK', message: e instanceof Error ? e.message : undefined }
  }
}

/**
 * React hook giving any Inspector / Workspace / Git component cross-platform reveal labels,
 * graceful remote/Web fallback, and toast feedback in one line.
 */
export function useFileReveal(opts: {
  deviceId?: string | null
  sessionId?: string | null
  baseDir?: string | null
  attachmentOnly?: boolean
} = {}) {
  const t = useT()
  const useOptionalBox = (storeModule as { useOptionalStoreBox?: typeof storeModule.useOptionalStoreBox }).useOptionalStoreBox
  const storeBox = useOptionalBox ? useOptionalBox() : null
  const [hub, setHubState] = useState<HubConfig | null>(() => getHub())
  const [devices, setDevices] = useState(() => (storeBox ? storeBox.get().devices : []))
  const [localDeviceId, setLocalDeviceId] = useState<string | null>(null)

  useEffect(() => {
    setHubState(getHub())
    if (typeof window === 'undefined') return
    return onHubChange(() => {
      resetElectronLocalDeviceCache()
      setHubState(getHub())
    })
  }, [])

  useEffect(() => {
    if (!storeBox) {
      setDevices((prev) => (prev.length === 0 ? prev : []))
      return
    }
    const sync = () => {
      const next = storeBox.get().devices
      setDevices((prev) => (Object.is(prev, next) ? prev : next))
    }
    sync()
    return storeBox.subscribe(sync)
  }, [storeBox])

  const hubUrl = hub?.url ?? null
  const hubTokenKey = hub ? `${hub.url}|${hub.token.slice(0, 8)}` : ''
  const deviceCount = devices.length

  useEffect(() => {
    if (typeof window === 'undefined' || !window.aaFileReveal) return
    let active = true
    void readElectronLocalDevice().then((info) => {
      if (active) setLocalDeviceId(info.deviceId)
    })
    return () => { active = false }
  }, [hubTokenKey, deviceCount])

  const notifyToast = useCallback((text: string, toastOpts?: { tone?: 'default' | 'ok' | 'danger' }) => {
    storeBox?.get().toast(text, toastOpts)
  }, [storeBox])

  const onlineDesktopDeviceCount = devices.filter(
    (d) => d.state !== 'offline' && !d.isRemoteRelay && normalizeDesktopRevealOs(d.platform) !== null,
  ).length
  const targetDevice = opts.deviceId ? devices.find((d) => d.id === opts.deviceId) ?? null : null
  const rt = typeof window !== 'undefined' ? runtimeKind() : 'web'
  const computeCapability = useCallback((override?: { deviceId?: string | null; attachmentOnly?: boolean }) => {
    const effDeviceId = override?.deviceId !== undefined ? override.deviceId : opts.deviceId
    const effDevice = effDeviceId ? devices.find((d) => d.id === effDeviceId) ?? null : targetDevice
    return evaluateRevealCapability({
      runtime: rt,
      hasElectronBridge: typeof window !== 'undefined' && typeof window.aaFileReveal?.reveal === 'function',
      localDeviceId,
      targetDeviceId: effDeviceId,
      targetDevice: effDevice,
      sessionId: opts.sessionId,
      attachmentOnly: override?.attachmentOnly ?? opts.attachmentOnly,
      liveConnected: Boolean(hub),
      hubUrl,
      onlineDesktopDeviceCount,
    })
  }, [opts.deviceId, opts.sessionId, opts.attachmentOnly, devices, targetDevice, rt, localDeviceId, hub, hubUrl, onlineDesktopDeviceCount])

  const capability = computeCapability()

  const hintFor = useCallback((cap: RevealCapability) => (
    cap.canRevealNative
      ? t(cap.labelKey)
      : cap.reason === 'offline'
        ? t('wb.reveal.offlineHint')
        : t('wb.reveal.remoteHint')
  ), [t])

  const label = t(capability.labelKey)
  const hint = hintFor(capability)

  const capabilityFor = useCallback((override?: { deviceId?: string | null; attachmentOnly?: boolean }) => {
    const cap = override ? computeCapability(override) : capability
    return {
      capability: cap,
      canRevealNative: cap.canRevealNative,
      label: t(cap.labelKey),
      hint: hintFor(cap),
    }
  }, [computeCapability, capability, t, hintFor])

  const reveal = useCallback(async (
    targetPath: string,
    override?: { deviceId?: string | null; baseDir?: string | null; attachmentOnly?: boolean },
  ): Promise<RevealExecutionResult> => {
    const effDeviceId = override?.deviceId !== undefined ? override.deviceId : opts.deviceId
    const effCap = override ? computeCapability(override) : capability

    const res = await executeFileReveal({
      path: targetPath,
      baseDir: override?.baseDir !== undefined ? override.baseDir : opts.baseDir,
      capability: effCap,
      sessionId: opts.sessionId,
      deviceId: effDeviceId,
    })
    if (res.ok) {
      if (res.mode === 'copied') {
        notifyToast(t('wb.reveal.copiedLocalOnly'))
      }
      return res
    }
    const reason = errText(t, res.code, res.details, res.message)
    notifyToast(t('wb.reveal.failed', { reason }), { tone: 'danger' })
    return res
  }, [opts.deviceId, opts.sessionId, opts.baseDir, computeCapability, capability, notifyToast, t])

  const copyPath = useCallback(async (targetPath: string, baseDir?: string | null): Promise<boolean> => {
    const resolved = resolveRevealTargetPath(targetPath, baseDir !== undefined ? baseDir : opts.baseDir)
    if (!resolved) return false
    const ok = await copyText(resolved)
    notifyToast(t(ok ? 'wb.reveal.copied' : 'sources.copyFailed'), ok ? undefined : { tone: 'danger' })
    return ok
  }, [opts.baseDir, notifyToast, t])

  return {
    capability,
    label,
    hint,
    canRevealNative: capability.canRevealNative,
    capabilityFor,
    reveal,
    copyPath,
  }
}
