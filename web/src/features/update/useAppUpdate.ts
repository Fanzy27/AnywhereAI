/**
 * Shared singleton update store across the entire UI (TopBarUpdateBadge, Settings > About,
 * Settings > Devices, Settings > Server).
 *
 * - On Electron: backed by `window.aaUpdater` (real in-app download/verify/atomic-swap/restart on
 *   macOS & Linux AppImage; paced reminders on Linux .deb / Windows unsigned / read-only macOS DMG).
 * - On Mobile (Capacitor iOS/Android) & Web/PWA: checks `update-manifest.json` (with mirror +
 *   GitHub Releases API fallback) on a calm periodic cadence with persistent snooze/skip state.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { getAppVersion, subscribeAppVersion } from '../../lib/appVersion'
import { kind, nativePlatform, onNativeAppState, openExternal } from '../../lib/native'
import { hubClient } from '../../lib/api'
import {
  DEFAULT_GH_API_URL,
  DEFAULT_MANIFEST_URL,
  DEFAULT_MIRROR_FALLBACKS,
  DEFAULT_RELEASES_PAGE_URL,
  evaluateReminderCadence,
  isNewerVersion,
  nextSnoozePrefs,
  normalizeClientRelease,
  type ReminderPrefs,
  type UpdaterState,
} from './updateModel'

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
    inAppUnavailableReason: plat === 'ios' ? 'ios' : plat === 'android' ? 'android' : plat === 'web' ? 'web' : null,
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
  }
}

let state: UpdaterState = makeInitialState()
let initialized = false
let waitForIdle = false
let bannerDismissedThisSession = false
let lastMobileCheckAt = 0
let mobileCheckInFlight: Promise<UpdaterState> | null = null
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
      setState({
        ...state,
        currentVersion: nextVer,
        phase: state.latestVersion ? (stillNewer ? 'available' : 'up-to-date') : state.phase,
        reminder: evaluateReminderCadence(prefs, state.latestVersion, nextVer),
      })
    }
  })

  if (window.aaUpdater) {
    void window.aaUpdater.getState().then((res) => {
      if (res.ok && res.value) setState(res.value)
    }).catch(() => undefined)
    window.aaUpdater.onState((next) => {
      if (next) setState(next)
    })
    return
  }

  // Mobile (Capacitor) & Web/PWA periodic silent update check
  const initTimer = window.setTimeout(() => {
    void checkForUpdates({ silent: true })
  }, MOBILE_INITIAL_DELAY_MS)
  const intervalTimer = window.setInterval(() => {
    void checkForUpdates({ silent: true })
  }, MOBILE_CHECK_INTERVAL_MS)
  onNativeAppState((active) => {
    if (active && Date.now() - lastMobileCheckAt >= RESUME_MIN_GAP_MS) {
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
  const prevPhase = state.phase
  if (!silent) {
    setState({ ...state, phase: 'checking', error: null })
  }
  const platformKey = resolveWebPlatformKey()
  const currentVersion = getAppVersion()

  mobileCheckInFlight = (async () => {
    try {
      const candidates = [
        DEFAULT_MANIFEST_URL,
        ...DEFAULT_MIRROR_FALLBACKS.map((m) => `${m}${DEFAULT_MANIFEST_URL}`),
        DEFAULT_GH_API_URL,
      ]
      let release = null
      let lastErr: unknown = null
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
      if (!release) throw lastErr ?? new Error('Unable to load update manifest')

      lastMobileCheckAt = Date.now()
      const prefs = readLocalReminderPrefs()
      const newer = isNewerVersion(release.version, currentVersion)
      const next: UpdaterState = {
        ...state,
        currentVersion,
        platformKey,
        mode: 'remind',
        canInstallInApp: false,
        inAppUnavailableReason:
          nativePlatform() === 'ios' ? 'ios' : nativePlatform() === 'android' ? 'android' : 'web',
        phase: newer ? 'available' : 'up-to-date',
        latestVersion: release.version,
        tag: release.tag,
        publishedAt: release.publishedAt,
        releaseNotes: release.releaseNotes,
        releaseUrl: release.releaseUrl,
        downloadUrl: release.downloadUrl,
        downloadFilename: release.downloadFilename,
        downloadSize: release.downloadSize,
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
  }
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
  const target = (preferReleasePage ? state.releaseUrl : state.downloadUrl) || state.releaseUrl || DEFAULT_RELEASES_PAGE_URL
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
