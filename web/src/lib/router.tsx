import { useEffect, useState, useCallback } from 'react'

export type PageId = 'today' | 'inbox' | 'chat' | 'calendar' | 'docs' | 'console' | 'settings'
export const PAGES: PageId[] = ['today', 'inbox', 'chat', 'calendar', 'docs', 'console', 'settings']
export interface Route { page: PageId; param?: string }

const parse = (hash: string): Route => {
  const [, page, ...rest] = hash.replace(/^#/, '').split('/')
  const p = (PAGES as string[]).includes(page) ? (page as PageId) : 'today'
  return { page: p, param: rest.length ? decodeURIComponent(rest.join('/')) : undefined }
}

/** Tiny hash router: #/inbox/in_2, #/docs/projects/paper-a */
export function useRoute(): [Route, (page: PageId, param?: string) => void] {
  const [route, setRoute] = useState<Route>(() => parse(window.location.hash))
  useEffect(() => {
    const on = () => setRoute(parse(window.location.hash))
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const go = useCallback((page: PageId, param?: string) => {
    window.location.hash = `#/${page}${param ? '/' + encodeURIComponent(param).replace(/%2F/g, '/') : ''}`
  }, [])
  return [route, go]
}

export const useMedia = (query: string) => {
  const [m, setM] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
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
