/**
 * Pure, zero-React cross-platform OS file manager reveal model (unit-tested directly in Node.js).
 */
import type { Device, Platform } from '../data/types.ts'

export type DesktopRevealOs = 'darwin' | 'win32' | 'linux'

export type RevealMode = 'electron-local' | 'node-rpc' | 'copy-only'

export type RevealDegradeReason =
  | 'remote_device'
  | 'ssh_relay'
  | 'offline'
  | 'hub_hosted'
  | 'mobile'
  | 'remote_browser'
  | 'unsupported'

export interface RevealCapability {
  mode: RevealMode
  os: DesktopRevealOs
  /** i18n key for the primary action label (`wb.reveal.macos` / `wb.reveal.windows` / `wb.reveal.linux`). */
  labelKey: 'wb.reveal.macos' | 'wb.reveal.windows' | 'wb.reveal.linux'
  /** True when native OS file manager reveal can be attempted; false when degraded to copy-path. */
  canRevealNative: boolean
  reason?: RevealDegradeReason
}

export const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/
export const UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/

/** True when a path is empty, contains control characters, UNC/device prefixes, or `..` traversal segments. */
export function isUnsafeRevealPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 4096 || ASCII_CONTROL_RE.test(trimmed)) return true
  if (UNC_OR_DEVICE_PREFIX_RE.test(trimmed)) return true
  if (trimmed.split(/[\\/]+/).includes('..')) return true
  return false
}

/** Normalize any platform string (`macos`, `darwin`, `windows`, `win32`, `linux`) to a desktop OS token. */
export function normalizeDesktopRevealOs(raw: string | undefined | null): DesktopRevealOs | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  if (s === 'darwin' || s === 'macos' || s === 'mac' || s.includes('mac')) return 'darwin'
  if (s === 'win32' || s === 'windows' || s === 'win' || s.includes('win')) return 'win32'
  if (s === 'linux' || s.includes('linux')) return 'linux'
  return null
}

/** Determine which desktop OS label should be displayed (macOS Finder / Windows File Explorer / Linux File Manager). */
export function resolveRevealOsPlatform(opts: {
  targetDevicePlatform?: Platform | string | null
  electronPlatform?: string | null
  navigatorPlatform?: string | null
  userAgent?: string | null
} = {}): DesktopRevealOs {
  const fromDevice = normalizeDesktopRevealOs(opts.targetDevicePlatform)
  if (fromDevice) return fromDevice
  const fromElectron = normalizeDesktopRevealOs(
    opts.electronPlatform ?? (typeof window !== 'undefined' ? (window as { aaNative?: { platform?: string } }).aaNative?.platform : undefined),
  )
  if (fromElectron) return fromElectron
  const navPlat = opts.navigatorPlatform ?? (typeof navigator !== 'undefined' ? navigator.platform : '')
  const ua = opts.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  const combined = `${navPlat} ${ua}`
  if (/Mac|Macintosh|MacIntel|MacPPC|Mac68K/i.test(combined)) return 'darwin'
  if (/Win|Windows/i.test(combined)) return 'win32'
  return 'linux'
}

export function revealLabelKeyForOs(os: DesktopRevealOs): 'wb.reveal.macos' | 'wb.reveal.windows' | 'wb.reveal.linux' {
  if (os === 'darwin') return 'wb.reveal.macos'
  if (os === 'win32') return 'wb.reveal.windows'
  return 'wb.reveal.linux'
}

/** True when a browser URL is on loopback (`localhost`, `127.0.0.1`, `[::1]`). */
export function isLoopbackLocation(rawUrl?: string | null): boolean {
  const href = rawUrl ?? (typeof window !== 'undefined' ? window.location?.href : '')
  if (!href) return false
  try {
    const u = new URL(href)
    const host = u.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/** Resolve a possibly relative path (e.g. from Git diff) against a base directory without introducing `..` traversal or UNC prefixes. */
export function resolveRevealTargetPath(rawPath: string, baseDir?: string | null): string {
  const trimmed = rawPath.trim()
  if (!trimmed || isUnsafeRevealPath(trimmed)) return ''
  const isAbs =
    trimmed.startsWith('/')
    || trimmed === '~'
    || trimmed.startsWith('~/')
    || trimmed.startsWith('~\\')
    || /^[A-Za-z]:[\\/]/.test(trimmed)
  if (isAbs) return trimmed
  const cleanBase = (baseDir ?? '').trim()
  if (!cleanBase || cleanBase === '.') return trimmed
  if (isUnsafeRevealPath(cleanBase)) return ''
  const useWinSep = /^[A-Za-z]:[\\/]/.test(cleanBase) || (cleanBase.includes('\\') && !cleanBase.includes('/'))
  const sep = useWinSep ? '\\' : '/'
  const baseTrimmed = cleanBase.replace(/[\\/]+$/, '')
  const relTrimmed = trimmed.replace(/^\.[\\/]/, '').replace(/^[\\/]+/, '')
  return `${baseTrimmed}${sep}${useWinSep ? relTrimmed.replace(/\//g, '\\') : relTrimmed}`
}

export interface EvaluateRevealCapabilityInput {
  runtime?: 'electron' | 'capacitor' | 'web'
  hasElectronBridge?: boolean
  electronPlatform?: string | null
  localDeviceId?: string | null
  targetDeviceId?: string | null
  targetDevice?: Pick<Device, 'id' | 'platform' | 'state' | 'capabilities' | 'isRemoteRelay'> | null
  sessionId?: string | null
  attachmentOnly?: boolean
  liveConnected?: boolean
  /** Configured Hub base URL (`''` or `'/'` = same-origin as current browser window). */
  hubUrl?: string | null
  /** Count of currently online non-relay desktop devices paired to the Hub (used in pure Web loopback mode). */
  onlineDesktopDeviceCount?: number
  loopbackBrowser?: boolean
  navigatorPlatform?: string | null
  userAgent?: string | null
}

/**
 * Pure decision function for how "Reveal in Finder / Explorer / File Manager" behaves across
 * local Electron desktop, remote paired devices, loopback web preview, remote browsers, and mobile.
 */
export function evaluateRevealCapability(input: EvaluateRevealCapabilityInput): RevealCapability {
  const rt = input.runtime ?? 'web'
  const os = resolveRevealOsPlatform({
    targetDevicePlatform: input.targetDevice?.platform,
    electronPlatform: input.electronPlatform,
    navigatorPlatform: input.navigatorPlatform,
    userAgent: input.userAgent,
  })
  const labelKey = revealLabelKeyForOs(os)

  if (input.attachmentOnly) {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'hub_hosted' }
  }
  if (rt === 'capacitor') {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'mobile' }
  }
  if (input.targetDevice?.isRemoteRelay) {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'ssh_relay' }
  }

  // Electron desktop shell: direct `shell.showItemInFolder` ONLY when the file belongs to THIS local computer.
  if (rt === 'electron' && input.hasElectronBridge !== false) {
    const localId = input.localDeviceId?.trim() || null
    const targetId = input.targetDeviceId?.trim() || input.targetDevice?.id?.trim() || null
    if (input.liveConnected) {
      if (localId && targetId && targetId === localId) {
        return { mode: 'electron-local', os, labelKey, canRevealNative: true }
      }
      // Fail-closed in live mode: never feed an unattributed or remote device path to this machine's local Finder/Explorer.
      return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'remote_device' }
    }
    // Offline / local demo mode only: allow when unattributed or matching localId; still block foreign deviceIds.
    if (!targetId || (localId && targetId === localId)) {
      return { mode: 'electron-local', os, labelKey, canRevealNative: true }
    }
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'remote_device' }
  }

  // Desktop browser mode: allow node-side reveal ONLY when browsing loopback (`localhost` / `127.0.0.1`),
  // talking to a loopback Hub, and there is a single unambiguous online desktop node (never pop Finder
  // on a remote computer or an ambiguous multi-node Hub from a plain browser tab).
  const isLoopback = input.loopbackBrowser ?? isLoopbackLocation()
  if (!isLoopback) {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'remote_browser' }
  }
  if (!input.liveConnected) {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'offline' }
  }
  const trimmedHubUrl = typeof input.hubUrl === 'string' ? input.hubUrl.trim() : ''
  if (trimmedHubUrl && trimmedHubUrl !== '/' && !isLoopbackLocation(trimmedHubUrl)) {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'remote_device' }
  }
  if (typeof input.onlineDesktopDeviceCount === 'number' && input.onlineDesktopDeviceCount !== 1) {
    return {
      mode: 'copy-only',
      os,
      labelKey,
      canRevealNative: false,
      reason: input.onlineDesktopDeviceCount > 1 ? 'remote_device' : 'offline',
    }
  }
  if (input.targetDevice) {
    if (input.targetDevice.state === 'offline') {
      return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'offline' }
    }
    if (normalizeDesktopRevealOs(input.targetDevice.platform) === null) {
      return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'unsupported' }
    }
  }
  const devCaps = input.targetDevice?.capabilities
  if (Array.isArray(devCaps) && devCaps.length > 0 && !devCaps.includes('file.reveal.v1')) {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'unsupported' }
  }
  if (input.sessionId || input.targetDeviceId || input.targetDevice?.id) {
    return { mode: 'node-rpc', os, labelKey, canRevealNative: true }
  }
  return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'unsupported' }
}
