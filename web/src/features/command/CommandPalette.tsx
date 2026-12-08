/**
 * Global Command Palette (`Cmd+K` / `Ctrl+K`) rendered inside Shell `<Overlays />`.
 * This wrapper stays mounted but renders nothing while closed; the palette body (item model, live hooks, styles) is a
 * lazy chunk, preloaded when the browser is idle so the first open is still instant.
 */
import { lazy, Suspense, useEffect } from 'react'
import type { GoOptions, PageId } from '../../lib/router'
import { useStore } from '../../lib/store'

const loadBody = () => import('./CommandPaletteBody')
const CommandPaletteBody = lazy(() => loadBody().then((m) => ({ default: m.CommandPaletteBody })))

export function CommandPalette({ go }: { go: (page: PageId, param?: string, opts?: GoOptions) => void }) {
  const { commandOpen, setCommandOpen } = useStore()
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
    const preload = () => { void loadBody().catch(() => { /* retried on open */ }) }
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(preload, { timeout: 4000 })
      return () => w.cancelIdleCallback?.(id)
    }
    const id = window.setTimeout(preload, 2000)
    return () => window.clearTimeout(id)
  }, [])
  // SHELL-04: Automatically dismiss CommandPalette whenever the route hash changes.
  useEffect(() => {
    if (!commandOpen) return
    const onHashChange = () => setCommandOpen(false)
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [commandOpen, setCommandOpen])
  if (!commandOpen) return null
  return <Suspense fallback={null}><CommandPaletteBody go={go} /></Suspense>
}
