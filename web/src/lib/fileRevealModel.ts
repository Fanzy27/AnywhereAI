/**
 * Pure, zero-React cross-platform OS file manager reveal model for the 0.1.x desktop/web shell.
 *
 * Strictly fail-closed across devices:
 * - Only Electron desktop shell viewing THIS local computer (`localDeviceId === targetDeviceId` in live mode,
 *   or unattributed local demo mode) enables native `shell.showItemInFolder`.
 * - Remote paired devices, SSH relays, Hub-hosted attachments, mobile Capacitor, and plain web browsers
 *   degrade cleanly to copy-path and NEVER feed remote or UNC paths to local Finder / Explorer / File Manager.
 */
import type { Device, Platform } from '../data/types.ts'

export type DesktopRevealOs = 'darwin' | 'win32' | 'linux'

export type RevealMode = 'electron-local' | 'copy-only'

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
  targetDevice?: (Pick<Device, 'id' | 'platform' | 'state'> & { isRemoteRelay?: boolean; capabilities?: readonly string[] }) | null
  sessionId?: string | null
  attachmentOnly?: boolean
  liveConnected?: boolean
  navigatorPlatform?: string | null
  userAgent?: string | null
}

/**
 * Pure decision function for how "Reveal in Finder / Explorer / File Manager" behaves across
 * local Electron desktop, remote paired devices, web browsers, and mobile on `main` (v0.1.x).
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

  // Plain web browser on v0.1.x cleanly degrades to copy-path.
  if (input.targetDevice?.state === 'offline') {
    return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'offline' }
  }
  return { mode: 'copy-only', os, labelKey, canRevealNative: false, reason: 'remote_browser' }
}
