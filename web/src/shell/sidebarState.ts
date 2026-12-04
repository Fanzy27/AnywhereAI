import { useSyncExternalStore } from 'react'
import type { PageId } from '../lib/router'

export type SidebarScope = 'chat' | 'docs' | 'rail'

const STORAGE_KEYS: Record<SidebarScope, string> = {
  chat: 'aa.chat.sideCollapsed',
  docs: 'aa.docs.sideCollapsed',
  rail: 'aa.shell.railCollapsed',
}

function readStored(scope: SidebarScope): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(STORAGE_KEYS[scope]) === '1'
  } catch {
    return false
  }
}

const state: Record<SidebarScope, boolean> = {
  chat: readStored('chat'),
  docs: readStored('docs'),
  rail: readStored('rail'),
}

const listeners = new Set<() => void>()
const emit = () => { for (const fn of listeners) fn() }
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }

export function getSidebarCollapsed(scope: SidebarScope): boolean {
  return state[scope]
}

export function setSidebarCollapsed(scope: SidebarScope, collapsed: boolean): void {
  if (state[scope] === collapsed) return
  state[scope] = collapsed
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS[scope], collapsed ? '1' : '0')
    }
  } catch { /* private mode / SSR */ }
  emit()
}

export function toggleSidebarCollapsed(scope: SidebarScope): void {
  setSidebarCollapsed(scope, !state[scope])
}

export function useSidebarCollapsed(scope: SidebarScope): boolean {
  return useSyncExternalStore(subscribe, () => state[scope], () => false)
}

/** Pick which sidebar the top-left window button toggles for the active desktop/tablet page. */
export function sidebarScopeForPage(page: PageId, desktop: boolean): SidebarScope {
  if (page === 'chat') return 'chat'
  if (page === 'docs' && desktop) return 'docs'
  return 'rail'
}

export interface ShellInboxBadge {
  n?: number
  tone?: 'alert' | 'plain'
}

const EMPTY_BADGE: ShellInboxBadge = {}
let inboxBadge: ShellInboxBadge = EMPTY_BADGE
const badgeListeners = new Set<() => void>()
const subscribeBadge = (fn: () => void) => { badgeListeners.add(fn); return () => { badgeListeners.delete(fn) } }

/** Mirror the shell's canonical Inbox badge count so Chat's merged 68px icon dock can surface it when the outer rail is tucked away. */
export function setShellInboxBadge(next: ShellInboxBadge): void {
  const n = next.n && next.n > 0 ? next.n : undefined
  const tone = n ? next.tone : undefined
  if (inboxBadge.n === n && inboxBadge.tone === tone) return
  inboxBadge = n ? { n, tone } : EMPTY_BADGE
  for (const fn of badgeListeners) fn()
}

export function useShellInboxBadge(): ShellInboxBadge {
  return useSyncExternalStore(subscribeBadge, () => inboxBadge, () => EMPTY_BADGE)
}
