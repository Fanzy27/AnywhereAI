import { useEffect, useState, useCallback } from 'react'

export type PageId = 'today' | 'inbox' | 'chat' | 'calendar' | 'docs' | 'console' | 'sources' | 'plugins' | 'settings' | 'p'
export const PAGES: PageId[] = ['chat', 'inbox', 'today', 'docs', 'calendar', 'sources', 'console', 'plugins', 'settings', 'p']
export interface Route { page: PageId; param?: string; query?: string }
export interface GoOptions { replace?: boolean; query?: Record<string, string | number | undefined> | string }

const safeDecodeParam = (raw: string): string => {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function serializeQuery(query?: GoOptions['query']): string {
  if (!query) return ''
  if (typeof query === 'string') return query.replace(/^\?/, '')
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === '') continue
    sp.set(k, String(v))
  }
  return sp.toString()
}

export function parseRouteQuery(query?: string): URLSearchParams {
  if (!query) return new URLSearchParams()
  return new URLSearchParams(query.replace(/^\?/, ''))
}

export const parseHashRoute = (hash: string): Route => {
  const raw = (hash || '').replace(/^#/, '')
  const qIdx = raw.indexOf('?')
  const pathOnly = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const query = qIdx >= 0 && qIdx + 1 < raw.length ? raw.slice(qIdx + 1) : undefined
  const [, page, ...rest] = pathOnly.split('/')
  const p = (PAGES as string[]).includes(page) ? (page as PageId) : 'chat'
  const param = rest.length ? safeDecodeParam(rest.join('/')) : undefined
  return query ? { page: p, param, query } : { page: p, param }
}
const parse = parseHashRoute
const href = (page: PageId, param?: string, query?: GoOptions['query']) => {
  const qs = serializeQuery(query)
  return `#/${page}${param ? '/' + encodeURIComponent(param).replace(/%2F/g, '/') : ''}${qs ? '?' + qs : ''}`
}
/** Same route? (keeps the in-app history from stacking duplicates) */
const same = (a: Route, b: Route) => a.page === b.page && a.param === b.param && (a.query ?? '') === (b.query ?? '')

/** Tiny hash router: #/inbox/in_2, #/docs/projects/paper-a?line=42 */
export function useRoute(): [Route, (page: PageId, param?: string, opts?: GoOptions) => void] {
  install()
  const [route, setRoute] = useState<Route>(() => parse(window.location.hash))
  useEffect(() => {
    const on = () => setRoute(parse(window.location.hash))
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const go = useCallback((page: PageId, param?: string, opts?: GoOptions) => {
    const target = href(page, param, opts?.query)
    if (opts?.replace) {
      replacing = true
      window.location.replace(target)
      return
    }
    window.location.hash = target
  }, [])
  return [route, go]
}

/* ---------------- history (+1/-1) ----------------
 * The hash router above stays the source of truth; this only observes it and keeps a stack of the routes we have been
 * to, so the shell can offer back/forward buttons with a correct disabled state.
 * Telling a push from a traversal matters (A→B→A must not read as "back"): a hash assignment fires `hashchange` only,
 * while browser back/forward fire `popstate` first. Deliberately in-memory and bounded — a reload starts a fresh stack,
 * the browser still holds the real history.
 */
const hstack: Route[] = []
let hpos = -1
let traversing = false
let replacing = false
let installed = false
const listeners = new Set<() => void>()
const emit = () => { for (const l of listeners) l() }

function seed(route: Route) {
  if (hpos >= 0) return
  hstack.push(route); hpos = 0
}
function onHash() {
  const next = parse(window.location.hash)
  if (hpos >= 0 && same(hstack[hpos], next)) { traversing = false; replacing = false; return }   // re-announce
  if (replacing) {
    replacing = false
    traversing = false
    if (hpos >= 0) hstack[hpos] = next
    else { hstack.push(next); hpos = 0 }
  } else if (traversing) {
    traversing = false
    // Move the pointer to whichever neighbouring entry matches; otherwise append (the app navigated before we saw it).
    if (hpos > 0 && same(hstack[hpos - 1], next)) hpos--
    else if (hpos + 1 < hstack.length && same(hstack[hpos + 1], next)) hpos++
    else { hstack.length = hpos + 1; hstack.push(next); hpos = hstack.length - 1 }
  } else {
    hstack.length = hpos + 1            // new navigation: drop the forward branch
    hstack.push(next)
    hpos = hstack.length - 1
    if (hstack.length > 50) { hstack.shift(); hpos-- }
  }
  emit()
}
function install() {
  if (installed || typeof window === 'undefined') return
  installed = true
  seed(parse(window.location.hash))
  let lastSeenHash = window.location.hash
  window.addEventListener('popstate', () => {
    // SHELL-04: Ignore same-hash synthetic popstate events (e.g. mobileBackStack layer unwinds) so `traversing` is not polluted.
    if (window.location.hash === lastSeenHash) return
    traversing = true
  })
  window.addEventListener('hashchange', () => {
    lastSeenHash = window.location.hash
    onHash()
  })
}

/** Immediate prior route in the in-app history stack (used by phone back buttons to pop cleanly when matching). */
export function previousRoute(): Route | undefined {
  return hpos > 0 ? hstack[hpos - 1] : undefined
}

export interface HistoryNav { canBack: boolean; canForward: boolean; back: () => void; forward: () => void }

export function useHistoryNav(): HistoryNav {
  install()
  const [, force] = useState(0)
  useEffect(() => { const l = () => force((n) => n + 1); listeners.add(l); return () => { listeners.delete(l) } }, [])
  const back = useCallback(() => { if (hpos > 0) window.history.back() }, [])
  const forward = useCallback(() => { if (hpos + 1 < hstack.length) window.history.forward() }, [])
  return { canBack: hpos > 0, canForward: hpos >= 0 && hpos + 1 < hstack.length, back, forward }
}

export { parse as parseRoute, href as routeHref, same as sameRoute }

export const useMedia = (query: string) => {
  const [m, setM] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(query)
    const on = () => setM(mq.matches)
    mq.addEventListener('change', on)
    on()
    return () => mq.removeEventListener('change', on)
  }, [query])
  return m
}
/** 'phone' < 720, 'tablet' 720–1099, 'desktop' ≥ 1100 */
export function useBreakpoint(): 'phone' | 'tablet' | 'desktop' {
  const desktop = useMedia('(min-width: 1100px)')
  const tablet = useMedia('(min-width: 720px)')
  return desktop ? 'desktop' : tablet ? 'tablet' : 'phone'
}
