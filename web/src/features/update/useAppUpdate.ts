/**
 * Shared singleton update store across the entire UI (TopBarUpdateBadge, Settings > About,
 * Settings > Devices, Settings > Server).
 *
 * - On Electron: backed by `window.aaUpdater` (real in-app download/verify/atomic-swap/restart on
 *   macOS & Linux AppImage; SHA-256 verified NSIS installer handoff on Windows; lightweight Web UI
 *   hot-updates with automatic rollback; paced reminders on Linux .deb or read-only macOS DMG).
 * - On Mobile (Capacitor iOS/Android) & Web/PWA: checks Hub `/api/v1/update/manifest` proxy (with
 *   direct GitHub & mirror fallback) plus native Android in-app APK download/verify/installer handoff.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { getAppVersion, subscribeAppVersion } from '../../lib/appVersion'
import { kind, nativePlatform, onNativeAppState, openExternal } from '../../lib/native'
import { getHub, hubClient } from '../../lib/api'
import {
  DEFAULT_GH_API_URL,
  DEFAULT_MANIFEST_URL,
  DEFAULT_MIRROR_FALLBACKS,
  DEFAULT_RELEASES_PAGE_URL,
  evaluateReminderCadence,
  isNewerVersion,
  isSafeHttpsUrl,
  nextSnoozePrefs,
  normalizeClientRelease,
  type ReminderPrefs,
  type UpdateError,
  type UpdaterState,
} from './updateModel'

interface AndroidUpdaterPluginBridge {
  getCapabilities(): Promise<{
    supported?: boolean
    canRequestPackageInstalls?: boolean
    hasStagedApk?: boolean
    stagedVersion?: string
    versionName?: string
    versionCode?: number
  }>
  openInstallPermissionSettings(): Promise<{ opened?: boolean; alreadyGranted?: boolean }>
  downloadAndInstall(opts: {
    url?: string
    urls?: string[]
    sha256: string
    version?: string
    filename?: string
    mirrorPrefix?: string
  }): Promise<{ ok?: boolean; canceled?: boolean; launchedInstaller?: boolean; needsInstallPermission?: boolean }>
  installDownloaded(): Promise<{ ok?: boolean; launchedInstaller?: boolean; needsInstallPermission?: boolean }>
  cancelDownload(): Promise<{ canceled?: boolean }>
  addListener?(
    eventName: 'downloadProgress',
    cb: (ev: {
      phase?: string
      percent?: number
      receivedBytes?: number
      totalBytes?: number
      bytesPerSecond?: number
      source?: string
    }) => void,
  ): Promise<{ remove: () => void }> | { remove: () => void }
}

function getAndroidUpdaterPlugin(): AndroidUpdaterPluginBridge | null {
  if (typeof window === 'undefined') return null
  if (nativePlatform() !== 'android') return null
  const plugin = window.Capacitor?.Plugins?.AnywhereUpdater as AndroidUpdaterPluginBridge | undefined
  if (!plugin || typeof plugin.downloadAndInstall !== 'function') return null
  return plugin
}

const REMINDER_STORAGE_KEY = 'aa.update.reminder.v1'
const MOBILE_INITIAL_DELAY_MS = 8_000
const MOBILE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6h
const RESUME_MIN_GAP_MS = 30 * 60 * 1000 // 30m

function readLocalReminderPrefs(): ReminderPrefs {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(REMINDER_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as ReminderPrefs
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeLocalReminderPrefs(next: ReminderPrefs): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(REMINDER_STORAGE_KEY, JSON.stringify(next))
  } catch { /* ignore storage quota errors */ }
}

function resolveWebPlatformKey(): string {
  const plat = nativePlatform()
  if (plat === 'ios') return 'ios'
  if (plat === 'android') return 'android'
  if (plat === 'windows') return 'win32-x64'
  if (plat === 'linux') return 'linux-x64-deb'
  if (plat === 'macos') return 'darwin-arm64'
  return 'web'
}

function makeInitialState(): UpdaterState {
  const ver = getAppVersion()
  const plat = nativePlatform()
  const platformKey = resolveWebPlatformKey()
  const prefs = readLocalReminderPrefs()
  return {
    phase: 'idle',
    currentVersion: ver,
    platform: plat,
    arch: 'unknown',
    platformKey,
    mode: 'remind',
    canInstallInApp: false,
    installKind: null,
    inAppUnavailableReason: plat === 'ios' ? 'ios' : plat === 'android' ? 'android' : plat === 'web' ? 'web' : null,
    needsInstallPermission: false,
    mirrorPrefix: '',
    latestVersion: null,
    tag: null,
    publishedAt: null,
    releaseNotes: '',
    releaseUrl: DEFAULT_RELEASES_PAGE_URL,
    downloadUrl: null,
    downloadFilename: null,
    downloadSize: 0,
    downloadSha256: null,
    checkedAt: null,
    progress: null,
    error: null,
    justUpdated: null,
    reminder: evaluateReminderCadence(prefs, null, ver),
    serverManifest: null,
    webHotUpdate: null,
  }
}

let state: UpdaterState = makeInitialState()
let initialized = false
let waitForIdle = false
let bannerDismissedThisSession = false
let lastMobileCheckAt = 0
let mobileCheckInFlight: Promise<UpdaterState> | null = null
let androidDownloadInFlight = false
let androidDownloadSeq = 0
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) {
    try { fn() } catch { /* ignore */ }
  }
}

function setState(next: UpdaterState) {
  state = next
  emit()
}

function initOnce() {
  if (initialized || typeof window === 'undefined') return
  initialized = true

  subscribeAppVersion(() => {
    const nextVer = getAppVersion()
    if (nextVer !== state.currentVersion && !window.aaUpdater) {
      const prefs = readLocalReminderPrefs()
      const stillNewer = isNewerVersion(state.latestVersion, nextVer)
      const preserveBusy =
        androidDownloadInFlight
        || state.phase === 'downloading'
        || state.phase === 'verifying'
        || state.phase === 'downloaded'
        || state.phase === 'installing'
      setState({
        ...state,
        currentVersion: nextVer,
        phase: preserveBusy ? state.phase : (state.latestVersion ? (stillNewer ? 'available' : 'up-to-date') : state.phase),
        reminder: evaluateReminderCadence(prefs, state.latestVersion, nextVer),
      })
    }
  })

  if (window.aaUpdater) {
    // Confirm clean UI mount so any freshly applied Web UI hot-update cancels its rollback watchdog.
    void window.aaUpdater.confirmWebBundle?.().catch(() => undefined)
    void window.aaUpdater.getState().then((res) => {
      if (res.ok && res.value) setState(res.value)
    }).catch(() => undefined)
    window.aaUpdater.onState((next) => {
      if (next) setState(next)
    })
    return
  }

  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    // Restore any verified APK staged before Android restarted our process on install-permission toggle.
    void androidUpdater.getCapabilities().then((caps) => {
      if (!caps?.hasStagedApk) return
      const curVer = getAppVersion()
      if (caps.stagedVersion && !isNewerVersion(caps.stagedVersion, curVer)) return
      if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing') return
      setState({
        ...state,
        phase: 'downloaded',
        mode: 'in-app',
        canInstallInApp: true,
        installKind: 'apk',
        inAppUnavailableReason: null,
        latestVersion: caps.stagedVersion || state.latestVersion,
        needsInstallPermission: !caps.canRequestPackageInstalls,
      })
    }).catch(() => undefined)
  }
  if (androidUpdater?.addListener) {
    void Promise.resolve(androidUpdater.addListener('downloadProgress', (ev) => {
      if (!ev || !androidDownloadInFlight) return
      setState({
        ...state,
        phase: ev.phase === 'verifying' ? 'verifying' : 'downloading',
        progress: {
          percent: Number(ev.percent) || 0,
          receivedBytes: Number(ev.receivedBytes) || 0,
          totalBytes: Number(ev.totalBytes) || state.downloadSize || 0,
          bytesPerSecond: Number(ev.bytesPerSecond) || 0,
          source: typeof ev.source === 'string' ? ev.source : '',
        },
      })
    })).catch(() => undefined)
  }

  // Mobile (Capacitor) & Web/PWA periodic silent update check
  const initTimer = window.setTimeout(() => {
    void checkForUpdates({ silent: true })
  }, MOBILE_INITIAL_DELAY_MS)
  const intervalTimer = window.setInterval(() => {
    void checkForUpdates({ silent: true })
  }, MOBILE_CHECK_INTERVAL_MS)
  onNativeAppState((active) => {
    if (!active) return
    // If Android user just returned from "Allow unknown sources" settings with a verified APK staged,
    // refresh permission state and immediately hand off to the installer.
    if (state.needsInstallPermission && androidUpdater) {
      void androidUpdater.getCapabilities().then((caps) => {
        if (caps?.canRequestPackageInstalls && caps?.hasStagedApk) {
          setState({ ...state, needsInstallPermission: false })
          void installAndRestartUpdate()
        }
      }).catch(() => undefined)
    }
    if (Date.now() - lastMobileCheckAt >= RESUME_MIN_GAP_MS) {
      void checkForUpdates({ silent: true })
    }
  })
  void initTimer
  void intervalTimer
}

async function fetchJson(url: string, timeoutMs = 12_000): Promise<unknown> {
  const ctl = new AbortController()
  const t = window.setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    window.clearTimeout(t)
  }
}

async function checkMobileOrWeb(silent: boolean): Promise<UpdaterState> {
  if (mobileCheckInFlight) return mobileCheckInFlight
  if (
    androidDownloadInFlight
    || state.phase === 'downloading'
    || state.phase === 'verifying'
    || state.phase === 'downloaded'
    || state.phase === 'installing'
  ) {
    return state
  }
  const prevPhase = state.phase
  if (!silent) {
    setState({ ...state, phase: 'checking', error: null })
  }
  const platformKey = resolveWebPlatformKey()
  const currentVersion = getAppVersion()

  mobileCheckInFlight = (async () => {
    try {
      let release = null
      let lastErr: unknown = null

      // 1. Prefer the connected Hub's server-side cached manifest proxy (zero CORS, direct-GitHub first, no API rate limit).
      if (getHub()?.url) {
        try {
          const path = silent ? '/api/v1/update/manifest' : '/api/v1/update/manifest?refresh=1'
          const raw = await hubClient.get<unknown>(path, { retries: 0 })
          const parsed = normalizeClientRelease(raw, platformKey)
          if (parsed) release = parsed
        } catch (e) {
          lastErr = e
        }
      }

      // 2. Fallback to direct GitHub TLS endpoints FIRST, then CORS-friendly mirrors when Hub is unavailable.
      if (!release) {
        const candidates = [
          DEFAULT_MANIFEST_URL,
          DEFAULT_GH_API_URL,
          'https://gh-proxy.com/' + DEFAULT_MANIFEST_URL,
          ...DEFAULT_MIRROR_FALLBACKS.map((m) => `${m}${DEFAULT_MANIFEST_URL}`).filter((u) => !u.startsWith('https://gh-proxy.com/')),
        ]
        for (const url of candidates) {
          try {
            const raw = await fetchJson(url, 12_000)
            const parsed = normalizeClientRelease(raw, platformKey)
            if (parsed) {
              release = parsed
              break
            }
          } catch (e) {
            lastErr = e
          }
        }
      }
      if (!release) throw lastErr ?? new Error('Unable to load update manifest')

      // Do not clobber an active/staged download that started while this check was in flight.
      if (
        androidDownloadInFlight
        || state.phase === 'downloading'
        || state.phase === 'verifying'
        || state.phase === 'downloaded'
        || state.phase === 'installing'
      ) {
        return state
      }

      lastMobileCheckAt = Date.now()
      const prefs = readLocalReminderPrefs()
      const newer = isNewerVersion(release.version, currentVersion)
      const androidUpdater = getAndroidUpdaterPlugin()
      const androidCanInApp = Boolean(
        androidUpdater &&
        platformKey === 'android' &&
        release.downloadUrl &&
        release.downloadSha256 &&
        /^[0-9a-f]{64}$/i.test(release.downloadSha256),
      )

      const next: UpdaterState = {
        ...state,
        currentVersion,
        platformKey,
        mode: androidCanInApp ? 'in-app' : 'remind',
        canInstallInApp: androidCanInApp,
        installKind: androidCanInApp ? 'apk' : null,
        inAppUnavailableReason: androidCanInApp
          ? null
          : nativePlatform() === 'ios'
            ? 'ios'
            : nativePlatform() === 'android'
              ? (androidUpdater ? 'missing_checksum' : 'android')
              : 'web',
        phase: newer ? 'available' : 'up-to-date',
        latestVersion: release.version,
        tag: release.tag,
        publishedAt: release.publishedAt,
        releaseNotes: release.releaseNotes,
        releaseUrl: release.releaseUrl,
        downloadUrl: release.downloadUrl,
        downloadFilename: release.downloadFilename,
        downloadSize: release.downloadSize,
        downloadSha256: release.downloadSha256,
        checkedAt: lastMobileCheckAt,
        error: null,
        reminder: evaluateReminderCadence(prefs, release.version, currentVersion, lastMobileCheckAt),
      }
      setState(next)
      return next
    } catch (e) {
      const next: UpdaterState = {
        ...state,
        phase: silent && (prevPhase === 'idle' || prevPhase === 'up-to-date') ? prevPhase : 'error',
        error: silent && (prevPhase === 'idle' || prevPhase === 'up-to-date')
          ? null
          : { code: 'E_UPDATE_CHECK_FAILED', message: e instanceof Error ? e.message : 'Check failed' },
      }
      setState(next)
      return next
    } finally {
      mobileCheckInFlight = null
    }
  })()
  return mobileCheckInFlight
}

export async function checkForUpdates(opts?: { silent?: boolean }): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.check({ silent: opts?.silent })
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
    return state
  }
  return checkMobileOrWeb(Boolean(opts?.silent))
}

export async function downloadAppUpdate(): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.download()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
    return state
  }

  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater && state.canInstallInApp && state.downloadUrl && state.downloadSha256) {
    if (androidDownloadInFlight) return state
    androidDownloadInFlight = true
    const seq = ++androidDownloadSeq
    setState({
      ...state,
      phase: 'downloading',
      error: null,
      needsInstallPermission: false,
      progress: {
        percent: 0,
        receivedBytes: 0,
        totalBytes: state.downloadSize || 0,
        bytesPerSecond: 0,
        source: '',
      },
    })
    try {
      const res = await androidUpdater.downloadAndInstall({
        url: state.downloadUrl,
        sha256: state.downloadSha256,
        version: state.latestVersion || undefined,
        filename: state.downloadFilename || 'AnywhereAI-android.apk',
      })
      if (seq !== androidDownloadSeq) return state
      if (res?.canceled) {
        const next: UpdaterState = { ...state, phase: 'available', progress: null, error: null }
        setState(next)
        return next
      }
      const next: UpdaterState = {
        ...state,
        phase: 'downloaded',
        progress: null,
        error: null,
        needsInstallPermission: Boolean(res?.needsInstallPermission),
      }
      setState(next)
      return next
    } catch (err: unknown) {
      if (seq !== androidDownloadSeq) return state
      const e = err as { code?: string; message?: string }
      const code = typeof e?.code === 'string' && /^E_/.test(e.code) ? e.code : 'E_UPDATE_DOWNLOAD_FAILED'
      const next: UpdaterState = {
        ...state,
        phase: 'error',
        progress: null,
        error: { code, message: String(e?.message || 'APK download failed') },
      }
      setState(next)
      return next
    } finally {
      if (seq === androidDownloadSeq) {
        androidDownloadInFlight = false
      }
    }
  }
  return state
}

export async function cancelAppUpdateDownload(): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.cancelDownload()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
    return state
  }
  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    androidDownloadInFlight = false
    androidDownloadSeq++
    await androidUpdater.cancelDownload().catch(() => undefined)
    const next: UpdaterState = { ...state, phase: 'available', progress: null, error: null }
    setState(next)
    return next
  }
  return state
}

export async function installAndRestartUpdate(): Promise<void> {
  waitForIdle = false
  emit()
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.installAndRestart()
    if (res.ok && res.value) setState(res.value)
    else if (!res.ok) {
      setState({
        ...state,
        phase: 'error',
        error: { code: res.error.code, message: res.error.message, detail: res.error.detail },
      })
    }
    return
  }
  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    try {
      const res = await androidUpdater.installDownloaded()
      setState({
        ...state,
        needsInstallPermission: Boolean(res?.needsInstallPermission),
      })
    } catch (err: unknown) {
      const e = err as { code?: string; message?: string }
      setState({
        ...state,
        phase: 'error',
        error: {
          code: typeof e?.code === 'string' && /^E_/.test(e.code) ? e.code : 'E_UPDATE_DOWNLOAD_FAILED',
          message: String(e?.message || 'Failed to launch installer'),
        },
      })
    }
  }
}

export async function openAndroidInstallPermission(): Promise<void> {
  const androidUpdater = getAndroidUpdaterPlugin()
  if (!androidUpdater) return
  await androidUpdater.openInstallPermissionSettings().catch(() => undefined)
}

export async function setUpdateMirrorPrefix(
  mirrorPrefix: string,
): Promise<{ ok: boolean; state: UpdaterState; error?: UpdateError }> {
  if (typeof window !== 'undefined' && window.aaUpdater?.setMirrorPrefix) {
    const res = await window.aaUpdater.setMirrorPrefix(mirrorPrefix)
    if (res.ok && res.value) {
      setState(res.value)
      return { ok: true, state: res.value }
    }
    if (!res.ok) {
      return { ok: false, state, error: res.error }
    }
  }
  return { ok: false, state, error: { code: 'E_UPDATE_UNAVAILABLE', message: 'Updater bridge unavailable' } }
}

export async function applyWebHotUpdate(): Promise<{ ok: boolean; state: UpdaterState; error?: UpdateError }> {
  if (typeof window !== 'undefined' && window.aaUpdater?.applyWebHotUpdate) {
    const res = await window.aaUpdater.applyWebHotUpdate()
    if (res.ok && res.value) {
      setState(res.value)
      return { ok: true, state: res.value }
    }
    if (!res.ok) {
      if (state.webHotUpdate) {
        setState({
          ...state,
          webHotUpdate: { ...state.webHotUpdate, phase: 'error', progress: null, error: res.error },
        })
      }
      return { ok: false, state, error: res.error }
    }
  }
  return { ok: false, state }
}

export async function cancelWebHotUpdate(): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater?.cancelWebHotUpdate) {
    const res = await window.aaUpdater.cancelWebHotUpdate()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
  }
  return state
}

export async function rollbackWebHotUpdate(): Promise<{ ok: boolean; state: UpdaterState; error?: UpdateError }> {
  if (typeof window !== 'undefined' && window.aaUpdater?.rollbackWebHotUpdate) {
    const res = await window.aaUpdater.rollbackWebHotUpdate()
    if (res.ok && res.value) {
      setState(res.value)
      return { ok: true, state: res.value }
    }
    if (!res.ok) {
      return { ok: false, state, error: res.error }
    }
  }
  return { ok: false, state }
}

export function setInstallWhenIdle(enabled: boolean): void {
  waitForIdle = enabled
  emit()
}

export async function dismissUpdateReminder(action: 'later' | 'skip' = 'later'): Promise<void> {
  bannerDismissedThisSession = true
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.dismissReminder({ action })
    if (res.ok && res.value) setState(res.value)
    return
  }
  const prev = readLocalReminderPrefs()
  const nextPrefs = nextSnoozePrefs(prev, action, state.latestVersion)
  writeLocalReminderPrefs(nextPrefs)
  setState({
    ...state,
    reminder: evaluateReminderCadence(nextPrefs, state.latestVersion, state.currentVersion),
  })
}

export function dismissBannerForSession(): void {
  bannerDismissedThisSession = true
  emit()
}

export function openUpdateDownload(preferReleasePage = false): void {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    void window.aaUpdater.openDownload({ preferReleasePage })
    return
  }
  const raw = (preferReleasePage ? state.releaseUrl : state.downloadUrl) || state.releaseUrl || DEFAULT_RELEASES_PAGE_URL
  const target = isSafeHttpsUrl(raw) ? raw.trim() : DEFAULT_RELEASES_PAGE_URL
  openExternal(target)
}

export async function clearJustUpdatedNotice(): Promise<void> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.clearJustUpdated()
    if (res.ok && res.value) setState(res.value)
    return
  }
  if (state.justUpdated) {
    setState({ ...state, justUpdated: null })
  }
}

/** Query live count of running hub sessions (best-effort; falls back to 0 when offline). */
export async function fetchRunningSessionsCount(live: boolean): Promise<number> {
  if (!live) return 0
  try {
    const res = await hubClient.get<{ sessions?: Array<{ id?: string; state?: string }> }>(
      '/api/v1/sessions?state=running&limit=50',
      { retries: 0 },
    )
    return Array.isArray(res?.sessions) ? res.sessions.length : 0
  } catch {
    return 0
  }
}

export interface AppUpdateSnapshot {
  state: UpdaterState
  waitForIdle: boolean
  bannerDismissedThisSession: boolean
  isElectron: boolean
}

let cachedSnap: AppUpdateSnapshot = {
  state,
  waitForIdle,
  bannerDismissedThisSession,
  isElectron: false,
}

function getSnapshot(): AppUpdateSnapshot {
  const isElectron = typeof window !== 'undefined' && (Boolean(window.aaUpdater) || kind() === 'electron')
  if (
    cachedSnap.state === state
    && cachedSnap.waitForIdle === waitForIdle
    && cachedSnap.bannerDismissedThisSession === bannerDismissedThisSession
    && cachedSnap.isElectron === isElectron
  ) {
    return cachedSnap
  }
  cachedSnap = { state, waitForIdle, bannerDismissedThisSession, isElectron }
  return cachedSnap
}

function subscribe(cb: () => void): () => void {
  initOnce()
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function useAppUpdate(): AppUpdateSnapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    initOnce()
  }, [])
  return snap
}
