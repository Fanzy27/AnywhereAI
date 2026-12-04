/**
 * Hub connection settings (opt-in live mode). One storage key `aa.hub` = `{ url, token }`.
 * When `getHub()` is null, the app is in honest disconnected mode (zero mock data).
 * Offline demo data is ONLY loaded when explicitly opted in via `?aa-demo` (dev/demo build) or `VITE_AA_DEMO=force`.
 * The token is only ever sent as `Authorization: Bearer` by lib/api/client.ts; it is never logged and never put in a URL
 * (SSE uses the one-time stream ticket instead, lib/api/stream.ts).
 */
import { useSyncExternalStore } from 'react'
import { clearPersistedPrefix } from '../cache'

export interface HubConfig { url: string; token: string }
const KEY = 'aa.hub'
const EVT = 'aa:hub-changed'

/**
 * Token storage seam. The web app stores `aa.hub` in localStorage; a desktop shell can later inject a
 * keychain-backed store by setting `window.aaSecrets = { get, set, remove }` before the app loads.
 * When `window.aaSecrets` is present it wins for every key (including `aa.hub`), so the token never
 * touches localStorage on desktop. The Electron side is NOT implemented here — this is the seam only.
 */
export interface TokenStore {
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
}
const noopStore: TokenStore = { get: () => null, set: () => {}, remove: () => {} }
function resolveTokenStore(): TokenStore {
  if (typeof window !== 'undefined') {
    const w = window as unknown as { aaSecrets?: TokenStore }
    if (w.aaSecrets && typeof w.aaSecrets.get === 'function') return w.aaSecrets
  }
  if (typeof localStorage !== 'undefined') {
    return {
      get: (k) => { try { return localStorage.getItem(k) } catch { return null } },
      set: (k, v) => { try { localStorage.setItem(k, v) } catch { /* storage full/unavailable */ } },
      remove: (k) => { try { localStorage.removeItem(k) } catch { /* ignore */ } },
    }
  }
  return noopStore
}
let tokenStore: TokenStore = resolveTokenStore()

/** `http(s)://host:port` or `/` (same origin, e.g. behind the dev proxy). Returns '' for "same origin", null when invalid. */
export function normalizeHubUrl(input: string): string | null {
  const s = input.trim()
  if (s === '/' ) return ''
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null   // credentials in URLs are refused: they leak into history and logs
    return (u.origin + u.pathname).replace(/\/+$/, '')
  } catch { return null }
}

let cache: { raw: string | null; value: HubConfig | null } = { raw: undefined as unknown as null, value: null }
export function getHub(): HubConfig | null {
  let raw: string | null = null
  try { raw = tokenStore.get(KEY) } catch { /* storage unavailable: stay in demo mode */ }
  if (cache.raw === raw) return cache.value
  let value: HubConfig | null = null
  try {
    const v = raw ? JSON.parse(raw) as Partial<HubConfig> : null
    if (v && typeof v.url === 'string' && typeof v.token === 'string' && v.token) value = { url: v.url, token: v.token }
  } catch { value = null }
  cache = { raw, value }
  return value
}
export function setHub(cfg: HubConfig): void {
  const prev = getHub()
  const next = { url: cfg.url, token: cfg.token }
  if (prev && (prev.token !== next.token || stableHubKey(prev) !== stableHubKey(next))) {
    clearPersistedPrefix('live:')
  }
  tokenStore.set(KEY, JSON.stringify(next))
  window.dispatchEvent(new Event(EVT))
}
export function clearHub(): void {
  clearPersistedPrefix('live:')
  try { tokenStore.remove(KEY) } catch { /* ignore */ }
  window.dispatchEvent(new Event(EVT))
}
function subscribe(cb: () => void): () => void {
  const on = (e: Event) => { if (e.type === EVT || (e as StorageEvent).key === KEY) cb() }
  window.addEventListener(EVT, on); window.addEventListener('storage', on)
  return () => { window.removeEventListener(EVT, on); window.removeEventListener('storage', on) }
}
/** Reactive hub config; null = disconnected (or explicit demo mode). */
export const useHub = (): HubConfig | null => useSyncExternalStore(subscribe, getHub, () => null)
/** Subscribe to hub config changes outside React (the singleton SSE mux rebuilds on credentials change). */
export const onHubChange = (cb: () => void): (() => void) => subscribe(cb)
export const useLiveMode = (): boolean => useHub() !== null
/**
 * Explicit opt-in demo flag (`?aa-demo` in dev/demo builds or `VITE_AA_DEMO=force` in simulator builds).
 * A normal disconnected user (`getHub() === null` without this flag) MUST NEVER see mock data.
 */
export function isDemoOptIn(): boolean {
  try {
    const env = (import.meta as unknown as { env?: { DEV?: boolean; VITE_AA_DEMO?: string } }).env
    if (env?.VITE_AA_DEMO === 'force') return true
    if ((env?.DEV || env?.VITE_AA_DEMO === '1') && typeof location !== 'undefined' && typeof location.search === 'string') {
      return new URLSearchParams(location.search).has('aa-demo')
    }
  } catch { /* non-browser environment */ }
  return false
}
export function isDemoMode(): boolean {
  return getHub() === null && isDemoOptIn()
}
/** Reactive explicit-demo flag: true ONLY when disconnected AND demo mode was explicitly opted in. */
export const useDemoMode = (): boolean => !useLiveMode() && isDemoOptIn()
const connectionKeys = new WeakMap<HubConfig, string>()
/**
 * Stable, token-free namespace for ON-DISK caches (IndexedDB): survives reloads, unlike `hubKey` (a per-connection random id
 * used for in-memory isolation when credentials switch). Two tokens for the same hub share it, which is safe because the
 * cache is keyed by session id as well.
 */
export function stableHubKey(h: HubConfig | null): string {
  if (!h) return 'demo'
  try {
    const u = new URL(h.url)
    // The desktop shell serves the UI from a random loopback port (new port every launch), so a loopback origin is NOT a
    // stable identity: treat it as one local app space. Remote hubs keep their real origin.
    const host = u.hostname
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') return 'local-app'
    return u.origin + u.pathname.replace(/\/$/, '')
  } catch { return h.url }
}
/** Token-free, in-memory namespace. Changing credentials discards the previous connection's cached view. */
export function hubKey(h: HubConfig | null): string {
  if (!h) return 'demo'
  let key = connectionKeys.get(h)
  if (!key) { key = crypto.randomUUID(); connectionKeys.set(h, key) }
  return key
}
