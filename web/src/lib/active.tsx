// Which page is actually on screen?
//
// The shell keeps visited pages mounted (keep-alive, see App.tsx) so switching back is instant. A hidden page is still
// alive: its effects, its window/document listeners and its timers all keep running. A page that owns global keys
// (inbox J/K/A/X, console Esc, docs capture, calendar arrows) must therefore know whether it is visible, or a hidden
// page would react to a key meant for the visible one — and two pages would act at once.
//
// Usage in a page:
//
//   const active = useActivePage()
//   useEffect(() => {
//     if (!active) return                    // no listener while hidden
//     const on = (e: KeyboardEvent) => { ... }
//     window.addEventListener('keydown', on)
//     return () => window.removeEventListener('keydown', on)
//   }, [active, ...])
//
// `active` is the *page's own* visibility, so a page nested in the visible page always sees true.
// `useAppActive()` is different: it also goes false when the whole window is hidden/minimised or in full-screen
// transitions, for work that should pause entirely (polling, animations, streaming).
import { createContext, useContext, useEffect, useState } from 'react'

const PageActiveCtx = createContext(true)
export const PageActiveProvider = PageActiveCtx.Provider

/** Is the page this component belongs to the one currently shown? */
export const useActivePage = () => useContext(PageActiveCtx)

/** Is the whole app on screen (window visible, focused tab, not minimised)? */
export function useAppActive(): boolean {
  const [on, setOn] = useState(() => !document.hidden)
  useEffect(() => {
    const sync = () => setOn(!document.hidden)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
    }
  }, [])
  return on
}

/** Both: only true when this page is visible AND the window is. Use for polling/streaming. */
export function usePageLive(): boolean {
  const active = useActivePage()
  const appActive = useAppActive()
  return active && appActive
}
