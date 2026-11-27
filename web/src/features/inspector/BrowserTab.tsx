// Native web-page presentation, own implementation following DSH ui-sidebar-browser's
// navigation/presentation separation. The Electron guest is independent of React DOM mounting.
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Loader2, RotateCw, Square } from 'lucide-react'
import { Globe } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useActivePage } from '../../lib/active'
import { browserAvailable, type BrowserFrameState } from '../../lib/browserNative'
import './browser-tab.css'

export interface BrowserTabProps {
  id: string
  active: boolean
  initialUrl?: string
  onTitle?: (title: string, url: string) => void
  onOpenRequested?: (url: string) => void
}
const emptyFrame = (id: string): BrowserFrameState => ({ id, url: '', title: '', loading: false, canBack: false, canForward: false, error: null })

export function BrowserTab({ id, active, initialUrl = '', onTitle, onOpenRequested }: BrowserTabProps) {
  const t = useT()
  const pageActive = useActivePage()
  const [everActive, setEverActive] = useState(active)
  const [state, setState] = useState<BrowserFrameState>(() => emptyFrame(id))
  const [address, setAddress] = useState(initialUrl)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const initial = useRef(initialUrl)
  const editing = useRef(false)
  const callbacks = useRef({ onTitle, onOpenRequested })
  callbacks.current = { onTitle, onOpenRequested }
  const accept = useCallback((value: BrowserFrameState) => {
    setState(value)
    if (value.url && !editing.current) setAddress(value.url)
    setError(value.error)
    if (value.url) callbacks.current.onTitle?.(value.title || new URL(value.url).hostname, value.url)
  }, [])
  useEffect(() => { if (active) setEverActive(true) }, [active])
  useEffect(() => {
    const bridge = window.aaBrowser
    if (!bridge || !everActive) return
    let cancelled = false
    setReady(false)
    const off = bridge.onEvent((event) => {
      if (event.id !== id || cancelled) return
      if (event.kind === 'state') accept(event.state)
      else if (callbacks.current.onOpenRequested) callbacks.current.onOpenRequested(event.url)
      else void bridge.navigate({ id, url: event.url }).then(result => { if (!cancelled && !result.ok) setError(result.error.code) })
    })
    void bridge.open({ id, url: initial.current }).then(result => {
      if (cancelled) return
      if (result.ok) { accept(result.value); setReady(true) } else setError(result.error.code)
    }).catch(() => { if (!cancelled) setError('E_BROWSER_UNAVAILABLE') })
    return () => { cancelled = true; off(); void bridge.close({ id }).catch(() => undefined) }
  }, [id, everActive, accept])

  // Native content is clipped to the placeholder, and detached when a page, tab, or modal covers it.
  useEffect(() => {
    const bridge = window.aaBrowser, element = viewport.current
    if (!bridge || !element || !ready) return
    let frame = 0
    const sync = () => {
      frame = 0
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      const modal = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].some(el => {
        const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().height > 0
      })
      const visible = active && pageActive && !!state.url && !error && !document.hidden && !modal
        && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
      void bridge.layout({ id, visible, bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }).catch(() => undefined)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync) }
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    const changes = new MutationObserver(schedule)
    changes.observe(document.body, { attributes: true, childList: true, subtree: true, attributeFilter: ['class', 'style', 'data-active', 'aria-hidden'] })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    document.addEventListener('visibilitychange', schedule)
    sync()
    return () => {
      if (frame) cancelAnimationFrame(frame)
      resize.disconnect(); changes.disconnect()
      window.removeEventListener('resize', schedule); window.removeEventListener('scroll', schedule, true)
      document.removeEventListener('visibilitychange', schedule)
      void bridge.layout({ id, visible: false }).catch(() => undefined)
    }
  }, [id, active, pageActive, ready, state.url, error])

  const navigate = () => {
    if (!address.trim() || !ready || !window.aaBrowser) return
    setError(null)
    editing.current = false
    void window.aaBrowser.navigate({ id, url: address }).then(result => { if (result.ok) accept(result.value); else setError(result.error.code) })
      .catch(() => setError('E_BROWSER_UNAVAILABLE'))
  }
  const action = (value: 'back' | 'forward' | 'reload' | 'stop') => {
    if (!ready || !window.aaBrowser) return
    void window.aaBrowser.action({ id, action: value }).then(result => { if (result.ok) accept(result.value); else setError(result.error.code) })
      .catch(() => setError('E_BROWSER_UNAVAILABLE'))
  }
  const failure = error === 'E_BROWSER_URL' ? t('browser.error.url') : error === 'E_BROWSER_CERTIFICATE'
    ? t('browser.error.certificate') : error === 'E_BROWSER_LIMIT' ? t('browser.error.limit') : t('browser.error.load')
  return <div className="aa-browser-tab" data-testid="browser-tab" data-browser-id={id}>
    <div className="aa-browser-toolbar">
      <button type="button" className="aa-browser-tool" disabled={!state.canBack} onClick={() => action('back')} aria-label={t('browser.back')} title={t('browser.back')}><ArrowLeft size={16} /></button>
      <button type="button" className="aa-browser-tool" disabled={!state.canForward} onClick={() => action('forward')} aria-label={t('browser.forward')} title={t('browser.forward')}><ArrowRight size={16} /></button>
      <button type="button" className="aa-browser-tool" disabled={!state.url} onClick={() => action(state.loading ? 'stop' : 'reload')} aria-label={t(state.loading ? 'browser.stop' : 'browser.reload')} title={t(state.loading ? 'browser.stop' : 'browser.reload')}>
        {state.loading ? <Square size={14} /> : <RotateCw size={15} />}
      </button>
      <form className="aa-browser-address-box" onSubmit={event => { event.preventDefault(); navigate() }}>
        <input className="aa-browser-address" value={address} aria-label={t('browser.address')} placeholder={t('browser.address.placeholder')}
          spellCheck={false} autoCapitalize="off" autoCorrect="off" disabled={!browserAvailable()}
          onFocus={() => { editing.current = true }} onBlur={() => { editing.current = false }} onChange={event => setAddress(event.target.value)} />
        <button type="submit" className="aa-browser-go" disabled={!ready || !address.trim()} aria-label={t('browser.go')} title={t('browser.go')}>
          {state.loading ? <Loader2 size={14} className="cx-spin" /> : <ArrowRight size={14} />}
        </button>
      </form>
    </div>
    <div ref={viewport} className="aa-browser-viewport" data-testid="browser-viewport">
      {!browserAvailable() ? <div className="aa-browser-empty" role="status"><Globe size={32} /><p>{t('browser.unavailable')}</p></div>
        : error ? <div className="aa-browser-empty" role="alert"><Globe size={32} /><p>{failure}</p><button type="button" onClick={navigate}>{t('browser.retry')}</button></div>
          : !state.url ? <div className="aa-browser-empty"><Globe size={42} strokeWidth={1.2} /><p>{t('browser.empty')}</p></div> : null}
    </div>
  </div>
}
export default BrowserTab
