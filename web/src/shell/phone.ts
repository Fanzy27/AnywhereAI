// Phone (iOS-first) chrome rules shared by the shell (top bar) and the page slots (large titles).
import { useSyncExternalStore } from 'react'
import type { PageId } from '../lib/router'
import type { MobileLayoutStyle } from '../kernel/prefs'

const SETTINGS_SECTIONS = new Set(['server', 'notifications', 'widgets', 'voice', 'autonomy', 'daily', 'devices', 'agents', 'mcp', 'plugins', 'console', 'tokens', 'sources', 'home', 'appearance', 'data', 'about'])

/* Reactive signal for Scheme A (direct layout): true only when the user explicitly drills down into
 * a non-keeper detail/CLI terminal from direct chat, so the shell can switch to full-screen pushed chrome. */
let directPushed = false
const directPushedSubs = new Set<() => void>()
export function setPhoneDirectPushed(next: boolean): void {
  if (directPushed === next) return
  directPushed = next
  directPushedSubs.forEach((fn) => fn())
}
export function usePhoneDirectPushed(): boolean {
  return useSyncExternalStore(
    (cb) => { directPushedSubs.add(cb); return () => { directPushedSubs.delete(cb) } },
    () => directPushed,
    () => false,
  )
}

/** True for chat route params that always open a pushed secondary view (project detail or new CLI draft). */
export function isDirectSecondaryChatParam(param?: string): boolean {
  if (!param) return false
  return param.startsWith('new~') || param.startsWith('prj~') || param.startsWith('project:')
}

/**
 * i18n key of the iOS large title the page slot renders above the page, or null when the page draws its own header
 * (today's greeting, the chat list, a calendar grid, an open document or conversation).
 */
export function phoneLargeTitle(page: PageId, param?: string): string | null {
  if (page === 'sources') return 'nav.sources'
  if (page === 'plugins') return param ? null : 'nav.plugins'
  if (page === 'docs') return param ? null : 'nav.docs'
  if (page === 'settings') {
    if (!param) return 'nav.more'
    if (param === 'plugins-overview') return 'settings.installedPlugins.overview'
    if (param.startsWith('plugin:')) return null
    return SETTINGS_SECTIONS.has(param) ? `settings.sec.${param}` : null
  }
  return null
}

/** The page shows a big title (its own or the slot's): the small centred top-bar title fades in only after scrolling. */
export function phoneHasLargeTitle(page: PageId, param?: string): boolean {
  if (page === 'today' || page === 'inbox') return true
  if (page === 'chat') return !param
  return phoneLargeTitle(page, param) !== null
}

/** Full-screen pushed pages: no tab bar and no shared top bar (the page draws its own navigation bar). */
export function phoneImmersive(
  page: PageId,
  param?: string,
  opts?: { layout?: MobileLayoutStyle; directPushed?: boolean },
): boolean {
  if (page !== 'chat') return false
  if (opts?.layout === 'direct') {
    return Boolean(opts.directPushed || isDirectSecondaryChatParam(param))
  }
  return !!param
}

/** Pages that draw their own navigation bar (keep the tab bar): an open document has the docs toolbar;
 *  chat in direct mode draws its own keeper-switcher header; roster chat, Home, Inbox, and More draw their own titles. */
export function phoneOwnBar(
  page: PageId,
  param?: string,
  opts?: { layout?: MobileLayoutStyle },
): boolean {
  if (page === 'p') return true
  if (page === 'docs') return Boolean(param)
  if (page === 'chat') return opts?.layout === 'direct' ? true : !param
  return page === 'today' || page === 'inbox' || (page === 'settings' && !param)
}

export interface PhoneTabVisibility {
  hasToday?: boolean
  inboxEnabled?: boolean
}

/** Bottom primary tabs (the last tab "More" always follows in Shell):
 *  - 'roster' (Scheme C, default): Today · Inbox · Keepers · More (clean roster)
 *  - 'direct' (Scheme A): Keepers · Inbox · Today · More (chat-first)
 *  Adaptively collapses disabled plugin surfaces (`today`, `inbox`) while always keeping core `'chat'`. */
export const PHONE_TABS: PageId[] = ['today', 'inbox', 'chat']
export function phoneTabsFor(layout: MobileLayoutStyle = 'roster', visibility?: PhoneTabVisibility): PageId[] {
  const base: PageId[] = layout === 'roster' ? ['today', 'inbox', 'chat'] : ['chat', 'inbox', 'today']
  const hasToday = visibility?.hasToday !== false
  const inboxEnabled = visibility?.inboxEnabled !== false
  return base.filter((id) => {
    if (id === 'today' && !hasToday) return false
    if (id === 'inbox' && !inboxEnabled) return false
    return true
  })
}

/** Tab label i18n key tailored to the keeper-first mobile vocabulary. */
export function phoneTabLabelKey(id: PageId): string {
  if (id === 'chat') return 'nav.keepers'
  if (id === 'today') return 'nav.todayShort'
  return `nav.${id}`
}

/** Which tab is lit: the last tab ("More") owns every page that is not one of the primary tabs. */
export function phoneTabOf(
  page: PageId,
  layout: MobileLayoutStyle = 'roster',
  visibility?: PhoneTabVisibility,
): PageId | 'more' {
  return (phoneTabsFor(layout, visibility) as string[]).includes(page) ? page : 'more'
}

/** A back target for pushed pages inside the "More" tab. */
export function phoneBackOf(page: PageId, param?: string): { page: PageId; param?: string; label: string } | null {
  if (page === 'p') return { page: 'settings', label: 'nav.more' }
  if (page === 'settings' && param && param !== 'onboarding') return { page: 'settings', label: 'nav.more' }
  if (page === 'plugins' && param) return { page: 'plugins', label: 'nav.plugins' }
  if (page === 'plugins') return { page: 'settings', label: 'nav.more' }
  if (page === 'docs' && !param) return { page: 'settings', label: 'nav.more' }
  if (page === 'calendar' || page === 'sources' || page === 'console') return { page: 'settings', label: 'nav.more' }
  return null
}

export interface NativeKeyboardViewport {
  /** Shell viewport height in CSS px (`--ph-vvh`). */
  viewportHeight: number
  /** Remaining keyboard height NOT already absorbed by a native WebView resize (`--ph-kb-offset`). */
  extraInset: number
  /** Whether a soft keyboard is currently shown. */
  open: boolean
}

/**
 * Pure phone viewport calculation when Capacitor Keyboard reports `keyboardHeight` (CSS px).
 * - On iOS (`resize: "none"`), `window.innerHeight` stays full height while the keyboard opens (`nativeShrink === 0`),
 *   so we subtract `keyboardHeight` to lift the composer above the keyboard.
 * - On Android (`resizeOnFullScreen: true` / `adjustResize`), Android already shrinks the WebView (`window.innerHeight`
 *   drops by the keyboard height). Subtracting `keyboardHeight` again would double-shrink the shell and leave a huge
 *   blank band between the composer and the soft keyboard. Once `nativeShrink >= 80`, we trust `window.innerHeight`.
 */
export function computeNativeKeyboardViewport(opts: {
  innerHeight: number
  baseHeight: number
  keyboardHeight: number
}): NativeKeyboardViewport {
  const rawInner = Number.isFinite(opts.innerHeight) ? opts.innerHeight : 0
  const rawBase = Number.isFinite(opts.baseHeight) ? opts.baseHeight : rawInner
  const rawKb = Number.isFinite(opts.keyboardHeight) ? opts.keyboardHeight : 0
  const inner = Math.max(0, Math.round(rawInner))
  const base = Math.max(inner, Math.round(rawBase))
  const kb = Math.max(0, Math.round(rawKb))
  const nativeShrink = Math.max(0, base - inner)
  const rawExtra = kb > 0 ? (nativeShrink >= 80 ? 0 : Math.max(0, kb - nativeShrink)) : 0
  const maxExtra = Math.max(0, inner - 200)
  const extraInset = Math.min(rawExtra, maxExtra)
  const viewportHeight = Math.max(200, inner - extraInset)
  return { viewportHeight, extraInset, open: kb > 0 }
}
