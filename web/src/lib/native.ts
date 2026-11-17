// One bridge for the three runtimes: Electron desktop shell, Capacitor mobile shell, plain browser/PWA.
// Pages never check the platform themselves; they call these functions and get the best available behaviour.
// Contract with the shells:
//   Electron preload exposes   window.aaNative = { platform, version, notify, setBadge, onCapture, onNavigate, openExternal }
//   Capacitor injects          window.Capacitor + plugins (LocalNotifications, Badge via app plugin) — loaded lazily by name.

type Kind = 'electron' | 'capacitor' | 'web'
interface ElectronBridge {
  platform: 'darwin' | 'win32' | 'linux'
  version: string
  notify(title: string, body: string): Promise<boolean>
  setBadge(n: number): void
  onCapture(cb: () => void): () => void
  onNavigate(cb: (hash: string) => void): () => void
  openExternal(url: string): void
}
interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  getPlatform?: () => 'ios' | 'android' | 'web'
  Plugins?: Record<string, any>
}
declare global { interface Window { aaNative?: ElectronBridge; Capacitor?: CapacitorGlobal } }

export const kind = (): Kind => (window.aaNative ? 'electron' : window.Capacitor?.isNativePlatform?.() ? 'capacitor' : 'web')
export const isNativeApp = () => kind() !== 'web'
export const nativePlatform = (): 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web' => {
  if (window.aaNative) return ({ darwin: 'macos', win32: 'windows', linux: 'linux' } as const)[window.aaNative.platform]
  const p = window.Capacitor?.getPlatform?.()
  return p === 'ios' || p === 'android' ? p : 'web'
}

const cap = (name: string) => window.Capacitor?.Plugins?.[name]

/** Show a notification now. Returns false if nothing could be shown (permission denied etc.). */
export async function notifyNow(title: string, body: string): Promise<boolean> {
  try {
    if (window.aaNative) return await window.aaNative.notify(title, body)
    const ln = cap('LocalNotifications')
    if (ln) {
      const perm = await ln.requestPermissions()
      if (perm.display !== 'granted') return false
      await ln.schedule({ notifications: [{ id: Math.floor(Math.random() * 2 ** 30), title, body, schedule: { at: new Date(Date.now() + 800) } }] })
      return true
    }
    if ('Notification' in window) {
      if (Notification.permission === 'default') await Notification.requestPermission()
      if (Notification.permission === 'granted') { new Notification(title, { body, icon: '/icon.svg' }); return true }
    }
  } catch { /* fall through */ }
  return false
}

export function setBadge(n: number) {
  try {
    if (window.aaNative) window.aaNative.setBadge(n)
    else if ('setAppBadge' in navigator) (n > 0 ? (navigator as any).setAppBadge(n) : (navigator as any).clearAppBadge()).catch?.(() => {})
  } catch { /* badge is best-effort */ }
}

export interface Reminder { id: string; at: Date; title: string; body?: string }

/**
 * iOS/Android only: pre-schedule the next reminders as local notifications so time-based alerts
 * work with no push infrastructure (design v1.3 §3.4). iOS keeps at most 64 pending, so we send the soonest 60.
 * Idempotent: cancels what we scheduled before, then schedules the new list.
 */
export async function scheduleReminders(list: Reminder[]): Promise<number> {
  const ln = cap('LocalNotifications')
  if (!ln) return 0
  try {
    const perm = await ln.checkPermissions()
    if (perm.display !== 'granted') { const r = await ln.requestPermissions(); if (r.display !== 'granted') return 0 }
    const pending = await ln.getPending()
    if (pending?.notifications?.length) await ln.cancel({ notifications: pending.notifications })
    const now = Date.now()
    const next = list.filter((r) => r.at.getTime() > now + 5000).sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, 60)
    if (!next.length) return 0
    await ln.schedule({ notifications: next.map((r, i) => ({ id: 1000 + i, title: r.title, body: r.body ?? '', schedule: { at: r.at, allowWhileIdle: true } })) })
    return next.length
  } catch { return 0 }
}

/** Desktop: global shortcut in the shell → open Quick capture. Returns an unsubscribe. */
export const onNativeCapture = (cb: () => void) => window.aaNative?.onCapture(cb) ?? (() => {})
export const onNativeNavigate = (cb: (hash: string) => void) => window.aaNative?.onNavigate(cb) ?? (() => {})
export function openExternal(url: string) { if (window.aaNative) window.aaNative.openExternal(url); else window.open(url, '_blank', 'noopener') }

/** Mobile: status-bar text colour follows the theme (dark UI → light icons). */
export function setStatusBarDark(dark: boolean) {
  try { void cap('StatusBar')?.setStyle({ style: dark ? 'DARK' : 'LIGHT' }) } catch { /* best effort */ }
}

/**
 * Android hardware/gesture Back: close an open sheet/dialog first, then go back in history, and only then leave the app.
 * (Without this, Back would exit the app while a bottom sheet is open — breaks "user control and freedom".)
 */
export function installBackButton() {
  const app = cap('App')
  if (!app?.addListener) return
  void app.addListener('backButton', () => {
    if (document.querySelector('[role="dialog"]')) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return }
    if (window.location.hash && !/^#\/(today)?$/.test(window.location.hash) && window.history.length > 1) { window.history.back(); return }
    void app.minimizeApp?.()
  })
}
