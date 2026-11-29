// Phone (iOS-first) chrome rules shared by the shell (top bar) and the page slots (large titles).
import type { PageId } from '../lib/router'

const SETTINGS_SECTIONS = new Set(['server', 'notifications', 'autonomy', 'daily', 'devices', 'agents', 'mcp', 'console', 'sources', 'home', 'appearance', 'data', 'about'])

/**
 * i18n key of the iOS large title the page slot renders above the page, or null when the page draws its own header
 * (today's greeting, the chat list, a calendar grid, an open document or conversation).
 */
export function phoneLargeTitle(page: PageId, param?: string): string | null {
  if (page === 'inbox') return 'nav.inbox'
  if (page === 'sources') return 'nav.sources'
  if (page === 'docs') return param ? null : 'nav.docs'
  if (page === 'settings') return !param ? 'nav.more' : SETTINGS_SECTIONS.has(param) ? `settings.sec.${param}` : null
  return null
}

/** The page shows a big title (its own or the slot's): the small centred top-bar title fades in only after scrolling. */
export function phoneHasLargeTitle(page: PageId, param?: string): boolean {
  if (page === 'today') return true
  if (page === 'chat') return !param
  return phoneLargeTitle(page, param) !== null
}

/** Full-screen pushed pages: no tab bar and no shared top bar (the page draws its own navigation bar). */
export function phoneImmersive(page: PageId, param?: string): boolean {
  return page === 'chat' && !!param
}

/** Pages that draw their own navigation bar (keep the tab bar): an open document or folder has the docs toolbar; the
 *  chat list puts its "new" button on its large-title row, and Home's greeting is its own title: neither needs an empty
 *  bar above the title (Home's bar only ever held a scroll-in title). Same for the Inbox, Docs and More roots, whose
 *  large title is drawn by the page slot; their pushed pages (a settings section, Calendar…) keep the bar with "‹ Back". */
export function phoneOwnBar(page: PageId, param?: string): boolean {
  // Tab roots with a large title (Inbox, Docs, More) never put anything in the bar either: the title row is the header.
  return page === 'docs' || (page === 'chat' && !param) || page === 'today' || page === 'inbox' || (page === 'settings' && !param)
}

/** Which tab is lit: the 5th tab ("More") owns every page that is not one of the first four. */
export const PHONE_TABS: PageId[] = ['today', 'inbox', 'chat', 'docs']
export function phoneTabOf(page: PageId): PageId | 'more' {
  return (PHONE_TABS as string[]).includes(page) ? page : 'more'
}

/** A back target for pushed pages inside the "More" tab. */
export function phoneBackOf(page: PageId, param?: string): { page: PageId; param?: string; label: string } | null {
  if (page === 'settings' && param && param !== 'onboarding') return { page: 'settings', label: 'nav.more' }
  if (page === 'calendar' || page === 'sources' || page === 'console') return { page: 'settings', label: 'nav.more' }
  return null
}
