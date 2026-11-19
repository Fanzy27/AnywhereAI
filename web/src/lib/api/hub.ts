/**
 * Hub connection settings (opt-in live mode). One localStorage key `aa.hub` = `{ url, token }`.
 * Nothing configured (the default) => `getHub()` is null and the whole app behaves as the offline demo.
 * The token is only ever sent as `Authorization: Bearer` by lib/api/client.ts; it is never logged and never put in a URL
 * (SSE uses the one-time stream ticket instead, lib/api/stream.ts).
 */
import { useSyncExternalStore } from 'react'

export interface HubConfig { url: string; token: string }
const KEY = 'aa.hub'
const EVT = 'aa:hub-changed'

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
  try { raw = localStorage.getItem(KEY) } catch { /* storage unavailable: stay in demo mode */ }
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
  try { localStorage.setItem(KEY, JSON.stringify({ url: cfg.url, token: cfg.token })) } catch { /* ignore */ }
  window.dispatchEvent(new Event(EVT))
}
export function clearHub(): void {
  try { localStorage.removeItem(KEY) } catch { /* ignore */ }
  window.dispatchEvent(new Event(EVT))
}
function subscribe(cb: () => void): () => void {
  const on = (e: Event) => { if (e.type === EVT || (e as StorageEvent).key === KEY) cb() }
  window.addEventListener(EVT, on); window.addEventListener('storage', on)
  return () => { window.removeEventListener(EVT, on); window.removeEventListener('storage', on) }
}
/** Reactive hub config; null = demo mode. */
export const useHub = (): HubConfig | null => useSyncExternalStore(subscribe, getHub, () => null)
export const useLiveMode = (): boolean => useHub() !== null
/** Stable, token-free identifier for cache keys. */
export const hubKey = (h: HubConfig | null): string => (h ? `h${Array.from(h.url).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}` : 'demo')
