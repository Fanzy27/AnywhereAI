/**
 * Background Web Push client helpers (Service Worker + PushManager + Hub REST).
 * Disabled inside Electron (`window.aaNative`) and Capacitor native shells (`window.Capacitor.isNativePlatform()`).
 */
import { getHub, hubClient } from './api'

export type PushEventKind = 'waiting_user' | 'task_review' | 'proposal' | 'reminder_due' | 'notice'

export interface PushSubscriptionView {
  id: string
  endpointOrigin: string
  endpointHash: string
  label: string | null
  enabled: boolean
  kinds: Record<string, boolean>
  quietOverride: { enabled?: boolean; quietStart?: string; quietEnd?: string } | null
  lastPushedAt: number | null
  lastError: string | null
  failureCount: number
  createdAt: number
}

export interface PushTestResult {
  sent: number
  failed: number
  results: { id: string; ok: boolean; status?: number; error?: string }[]
}

function isNativePushShell(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as {
    aaNative?: unknown
    aaDevice?: unknown
    aaShell?: unknown
    Capacitor?: { isNativePlatform?: () => boolean }
  }
  return Boolean(w.aaNative || w.aaDevice || w.aaShell || w.Capacitor?.isNativePlatform?.())
}

function getNotificationApi(): typeof Notification | undefined {
  if (typeof Notification !== 'undefined') return Notification
  if (typeof window !== 'undefined') {
    const winNotif = (window as unknown as { Notification?: typeof Notification }).Notification
    if (typeof winNotif !== 'undefined') return winNotif
  }
  return undefined
}

export function isWebPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (isNativePushShell()) return false
  return 'serviceWorker' in navigator
    && typeof (window as unknown as { PushManager?: unknown }).PushManager !== 'undefined'
    && typeof getNotificationApi() !== 'undefined'
}

export function isIosSafariInstallRequired(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (isNativePushShell()) return false
  const ua = navigator.userAgent
  const ios = /iPhone|iPad|iPod/i.test(ua)
  const standalone = (window.navigator as unknown as { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches === true
  return ios && !standalone
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const buf = new ArrayBuffer(raw.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

export function arrayBufferToBase64Url(buf: ArrayBuffer | ArrayBufferView | null | undefined): string {
  if (!buf) return ''
  const bytes = ArrayBuffer.isView(buf)
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function sha256Hex(value: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return ''
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return ''
  }
}

function defaultBrowserLabel(): string {
  if (typeof navigator === 'undefined') return 'Browser'
  const ua = navigator.userAgent
  const os = /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
    : /Android/i.test(ua) ? 'Android'
      : /Mac/i.test(ua) ? 'Mac'
        : /Windows/i.test(ua) ? 'Windows'
          : /Linux/i.test(ua) ? 'Linux'
            : 'Browser'
  const browser = /Edg\//i.test(ua) ? 'Edge'
    : /Chrome\//i.test(ua) ? 'Chrome'
      : /Firefox\//i.test(ua) ? 'Firefox'
        : /Safari\//i.test(ua) ? 'Safari'
          : 'Web'
  return `${os} · ${browser}`
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isWebPushSupported()) return null
  return navigator.serviceWorker.register('./sw.js', { scope: './' })
}

export async function getCurrentBrowserSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null
  const reg = (await navigator.serviceWorker.getRegistration('./')) ?? (await navigator.serviceWorker.getRegistration())
  if (!reg?.pushManager) return null
  return reg.pushManager.getSubscription()
}

export async function syncExistingWebPushSubscription(): Promise<void> {
  if (!isWebPushSupported() || !getHub()) return
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const reg = await registerServiceWorker()
  if (!reg?.pushManager) return
  const sub = await reg.pushManager.getSubscription()
  if (!sub) return
  const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'))
  const auth = arrayBufferToBase64Url(sub.getKey('auth'))
  if (!p256dh || !auth) return
  await hubClient.post('/api/v1/push/subscriptions', {
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
    label: defaultBrowserLabel(),
  })
}

export async function subscribeWebPush(opts: { label?: string; kinds?: Record<string, boolean> } = {}): Promise<{ subscription: PushSubscriptionView; endpointHash: string }> {
  if (!isWebPushSupported()) throw new Error('E_PUSH_UNSUPPORTED')
  const notifApi = getNotificationApi()
  if (!notifApi) throw new Error('E_PUSH_UNSUPPORTED')
  const perm = notifApi.permission === 'granted' ? 'granted' : await notifApi.requestPermission()
  if (perm !== 'granted') throw new Error('E_PUSH_DENIED')

  const reg = await registerServiceWorker()
  if (!reg) throw new Error('E_PUSH_UNSUPPORTED')
  await navigator.serviceWorker.ready.catch(() => reg)

  const { publicKey } = await hubClient.get<{ publicKey: string }>('/api/v1/push/vapid-public-key')
  const expectedKey = publicKey.trim().replace(/=+$/, '')
  const appServerKey = urlBase64ToUint8Array(expectedKey)
  let sub = await reg.pushManager.getSubscription()
  if (sub) {
    const existingKey = arrayBufferToBase64Url(sub.options?.applicationServerKey ?? null)
    if (existingKey !== expectedKey) {
      try { await sub.unsubscribe() } catch { /* best-effort before resubscribing with rotated VAPID key */ }
      sub = null
    }
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appServerKey,
    })
  }
  const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'))
  const auth = arrayBufferToBase64Url(sub.getKey('auth'))
  if (!p256dh || !auth) throw new Error('E_PUSH_KEYS')

  const r = await hubClient.post<{ subscription: PushSubscriptionView }>('/api/v1/push/subscriptions', {
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
    label: opts.label ?? defaultBrowserLabel(),
    ...(opts.kinds ? { kinds: opts.kinds } : {}),
  })
  return { subscription: r.subscription, endpointHash: r.subscription.endpointHash }
}

export async function unsubscribeWebPush(): Promise<boolean> {
  const sub = await getCurrentBrowserSubscription()
  if (!sub) return false
  try {
    await hubClient.post('/api/v1/push/unsubscribe', { endpoint: sub.endpoint })
  } catch {
    // best-effort server cleanup even if already removed
  }
  return sub.unsubscribe()
}

export async function testWebPush(subscriptionId?: string): Promise<PushTestResult> {
  return hubClient.post<PushTestResult>('/api/v1/push/test', subscriptionId ? { subscriptionId } : {})
}

export async function listPushSubscriptions(): Promise<PushSubscriptionView[]> {
  const r = await hubClient.get<{ subscriptions: PushSubscriptionView[] }>('/api/v1/push/subscriptions')
  return Array.isArray(r?.subscriptions) ? r.subscriptions : []
}

export async function updatePushSubscription(
  id: string,
  patch: {
    enabled?: boolean
    label?: string | null
    kinds?: Record<string, boolean>
    quietOverride?: { enabled?: boolean; quietStart?: string; quietEnd?: string } | null
  },
): Promise<PushSubscriptionView> {
  const r = await hubClient.patch<{ subscription: PushSubscriptionView }>(`/api/v1/push/subscriptions/${encodeURIComponent(id)}`, patch)
  return r.subscription
}

export async function deletePushSubscription(id: string): Promise<boolean> {
  const r = await hubClient.delete<{ removed: boolean }>(`/api/v1/push/subscriptions/${encodeURIComponent(id)}`)
  return Boolean(r?.removed)
}
