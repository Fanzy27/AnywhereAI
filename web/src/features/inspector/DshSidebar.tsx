/**
 * DSH's own right sidebar, hosted in the app's right pane. The Electron main process loads the authenticated
 * DSH web client and hides everything except `[data-rightbar-col]`; the sidebar tabs (files/browser/terminal/
 * subagents/document preview) are the real DSH client plugins, not reimplementations.
 */
import { useEffect, useRef, useState } from 'react'
import { useActivePage } from '../../lib/active'
import { useT } from '../../lib/i18n'

export function DshSidebar({ engineRef, visible }: { engineRef: string; visible: boolean }) {
  const t = useT()
  const pageActive = useActivePage()
  const host = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!pageActive) return
    const bridge = window.aaDshSidebar
    if (!bridge) { setError('E_DSH_UNAVAILABLE'); return }
    let cancelled = false
    let frame = 0
    const sync = () => {
      frame = 0
      const el = host.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const show = visible && pageActive && rect.width > 0 && rect.height > 0 && !document.hidden
      void bridge.layout({ visible: show, bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }).catch(() => undefined)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync) }
    const observer = new ResizeObserver(schedule)
    if (host.current) observer.observe(host.current)
    const mutation = new MutationObserver(schedule); mutation.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['class', 'style', 'aria-hidden'] })
    window.addEventListener('resize', schedule); window.addEventListener('scroll', schedule, true); document.addEventListener('visibilitychange', schedule)
    void bridge.open({ engineRef, bounds: (() => { const r = host.current?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : undefined })() })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : 'E_DSH_UNAVAILABLE') })
      .finally(schedule)
    return () => { cancelled = true; if (frame) cancelAnimationFrame(frame); observer.disconnect(); mutation.disconnect(); window.removeEventListener('resize', schedule); window.removeEventListener('scroll', schedule, true); document.removeEventListener('visibilitychange', schedule); void bridge.close().catch(() => undefined) }
  }, [engineRef, pageActive, visible])
  return <div className="dsh-sidebar-host" ref={host} data-testid="dsh-sidebar" data-engine-ref={engineRef}>
    {error !== null && <div className="cx-inspector-note" role="alert">{t('insp.dsh.failed', { code: error })}</div>}
  </div>
}

export default DshSidebar
