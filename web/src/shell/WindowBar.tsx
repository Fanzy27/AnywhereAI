// Shared window chrome slots. Page controls keep their own state and handlers through React portals;
// keep-alive pages publish nothing while hidden, so controls never leak into another page.
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useActivePage } from '../lib/active'

type Slot = 'navigation' | 'title' | 'tools' | 'primary' | 'panel' | 'panelTabs' | 'panelTools'
type Targets = Record<Slot, HTMLDivElement | null>
const EMPTY: Targets = { navigation: null, title: null, tools: null, primary: null, panel: null, panelTabs: null, panelTools: null }
type Panel = { owner: symbol; width: number }
const WindowBarContext = createContext({ targets: EMPTY, reportPanel: (_owner: symbol, _width: number | null) => {} })
export const WindowBarProvider = WindowBarContext.Provider

export function useWindowBarHost() {
  const [targets, setTargets] = useState<Targets>(EMPTY)
  const [panel, setPanel] = useState<Panel | null>(null)
  const reportPanel = useCallback((owner: symbol, width: number | null) => {
    setPanel((current) => width === null ? (current?.owner === owner ? null : current)
      : current?.owner === owner && current.width === width ? current : { owner, width })
  }, [])
  const value = useMemo(() => ({ targets, reportPanel }), [targets, reportPanel])
  const refs = useMemo(() => {
    const bind = (slot: Slot) => (node: HTMLDivElement | null) => {
      setTargets((current) => current[slot] === node ? current : { ...current, [slot]: node })
    }
    return { navigation: bind('navigation'), title: bind('title'), tools: bind('tools'), primary: bind('primary'), panel: bind('panel'), panelTabs: bind('panelTabs'), panelTools: bind('panelTools') }
  }, [])
  return { value, refs, panelWidth: panel?.width ?? 0 }
}

export function WindowBarContent({ slot, children }: { slot: Slot; children: ReactNode }) {
  const active = useActivePage()
  const target = useContext(WindowBarContext).targets[slot]
  return active && target ? createPortal(children, target) : null
}

/** Align the window-bar divider to the actual panel, including user resizing and window geometry. */
export function useWindowBarPanel(ref: RefObject<HTMLElement | null>) {
  const active = useActivePage()
  const { reportPanel } = useContext(WindowBarContext)
  const owner = useRef(Symbol('window-panel'))
  useLayoutEffect(() => {
    const element = ref.current
    if (!active || !element) return
    const id = owner.current
    const update = () => {
      const rect = element.getBoundingClientRect()
      reportPanel(id, rect.width > 0 ? Math.max(0, window.innerWidth - rect.left) : null)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    window.addEventListener('resize', update)
    return () => { observer.disconnect(); window.removeEventListener('resize', update); reportPanel(id, null) }
  }, [active, ref, reportPanel])
}
