/**
 * Isolated, high-performance HTML sandbox iframe shared by `HtmlViewer` (Inspector sidebar & Inbox Acceptance cards)
 * and `HtmlDocView` (Vault Docs page).
 *
 * Security & compatibility model:
 * - NEVER combines `allow-same-origin` with `allow-scripts`: the iframe always runs in an opaque `null` origin
 *   (parent DOM, cookies, localStorage, indexedDB, and app credentials are inaccessible).
 * - When `allowScripts` is true (default), loads our dedicated `/html-sandbox.html` runner page which Desktop Electron
 *   serves with `HTML_SANDBOX_CSP` (`script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; connect-src 'none';
 *   img-src data: blob:; ...`) instead of inheriting the main UI's strict `script-src 'self'` CSP.
 * - Also injects `<meta http-equiv="Content-Security-Policy">` via `hardenHtmlForSandbox` so Web, Vite dev, and Capacitor
 *   Mobile enforce the exact same offline/no-exfiltration boundary.
 * - Resilient handshake: listens for `ready` AND actively pings `/html-sandbox.html` on `onLoad` so a fast/cached load
 *   never races past React's effect listener; only falls back after 2.5s if `/html-sandbox.html` is genuinely unavailable.
 * - Reports concise CSP-blocked and JS runtime error diagnostics back to the viewer so issues never present as a silent blank frame.
 * - Applies zoom changes instantaneously via `postMessage` with zero iframe reload.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '../../../lib/clipboard'

let nextSandboxSeq = 0

function runnerUrlFor(sid: string): string {
  const base = typeof import.meta !== 'undefined' && typeof import.meta.env?.BASE_URL === 'string'
    ? import.meta.env.BASE_URL
    : './'
  const prefix = base.endsWith('/') ? base : `${base}/`
  return `${prefix}html-sandbox.html?sid=${encodeURIComponent(sid)}`
}

export interface HtmlScrollHeadingTarget {
  id?: string
  index: number
  nonce: number
}

export interface HtmlSandboxDiagnostic {
  errors: string[]
  cspBlocked: Array<{ directive: string; uri: string }>
  emptyBody: boolean
  runnerFallback?: boolean
}

export const SandboxedHtmlFrame = memo(function SandboxedHtmlFrame({
  docKey,
  html,
  title,
  allowScripts,
  zoom = 1,
  scrollHeading = null,
  onDiagnostic,
  className,
}: {
  /** Logical document identity (e.g. file path). Changing `docKey` or `html` creates a fresh clean execution context. */
  docKey: string
  /** Already hardened HTML document string (from `hardenHtmlForSandbox`). */
  html: string
  title: string
  allowScripts: boolean
  zoom?: number
  /** Controlled TOC scroll request: uses `postMessage` in runner mode and script-free `blob:#id` navigation in static mode. */
  scrollHeading?: HtmlScrollHeadingTarget | null
  /** Optional diagnostic callback receiving runtime errors / CSP blocks / empty-body signals from the sandbox. */
  onDiagnostic?: (diag: HtmlSandboxDiagnostic) => void
  className?: string
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState(false)
  const settledRef = useRef(false)
  const renderedRef = useRef(false)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const pendingScrollRef = useRef<HtmlScrollHeadingTarget | null>(null)
  const onDiagnosticRef = useRef(onDiagnostic)
  onDiagnosticRef.current = onDiagnostic

  // Allocate a fresh unique handshake ID whenever the rendered HTML content or script mode changes.
  const sid = useMemo(() => {
    nextSandboxSeq += 1
    return `sb_${nextSandboxSeq}_${Date.now().toString(36)}`
  }, [docKey, html, allowScripts]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setFallbackSrcDoc(false)
    settledRef.current = false
    renderedRef.current = false
  }, [sid])

  const pingRunner = useCallback(() => {
    if (settledRef.current) return
    const win = iframeRef.current?.contentWindow
    if (!win) return
    try {
      win.postMessage({ type: 'aa-html-sandbox:ping', sid }, '*')
    } catch { /* ignore */ }
  }, [sid])

  // Handshake with `/html-sandbox.html` when interactive scripts are enabled.
  useEffect(() => {
    if (!allowScripts || fallbackSrcDoc) return
    settledRef.current = false
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow
      if (!win || ev.source !== win) return
      const data = ev.data as {
        type?: string
        sid?: string
        text?: string
        errors?: unknown
        cspBlocked?: unknown
        emptyBody?: unknown
      } | null
      if (!data || typeof data !== 'object' || data.sid !== sid) return
      if (data.type === 'aa-html-sandbox:ready' && !settledRef.current) {
        settledRef.current = true
        win.postMessage({ type: 'aa-html-sandbox:render', sid, html, zoom: zoomRef.current }, '*')
      } else if (data.type === 'aa-html-sandbox:rendered') {
        settledRef.current = true
        renderedRef.current = true
        const queued = pendingScrollRef.current
        if (queued) {
          pendingScrollRef.current = null
          try {
            win.postMessage({ type: 'aa-html-sandbox:scroll-heading', sid, id: queued.id, index: queued.index }, '*')
          } catch { /* ignore */ }
        }
      } else if (data.type === 'aa-html-sandbox:diagnostic') {
        const errors = Array.isArray(data.errors)
          ? data.errors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
          : []
        const cspBlocked = Array.isArray(data.cspBlocked)
          ? data.cspBlocked
              .filter((x): x is { directive: string; uri: string } => Boolean(x && typeof x === 'object' && typeof (x as { directive?: unknown }).directive === 'string'))
              .map((x) => ({ directive: String(x.directive), uri: typeof x.uri === 'string' ? x.uri : '' }))
              .slice(0, 12)
          : []
        onDiagnosticRef.current?.({
          errors,
          cspBlocked,
          emptyBody: data.emptyBody === true,
        })
      } else if (data.type === 'aa-html-sandbox:copy' && typeof data.text === 'string' && data.text.length > 0) {
        void copyText(data.text)
      }
    }
    window.addEventListener('message', onMessage)
    // Actively ping in case `/html-sandbox.html` already posted `ready` before React committed this effect.
    pingRunner()
    const retryPingTimer = window.setTimeout(() => {
      if (!settledRef.current) pingRunner()
    }, 250)
    const fallbackTimer = window.setTimeout(() => {
      if (!settledRef.current) {
        setFallbackSrcDoc(true)
        onDiagnosticRef.current?.({
          errors: [],
          cspBlocked: [],
          emptyBody: false,
          runnerFallback: true,
        })
      }
    }, 2500)
    return () => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(retryPingTimer)
      window.clearTimeout(fallbackTimer)
    }
  }, [allowScripts, fallbackSrcDoc, sid, html, pingRunner])

  // Smooth zero-reload zoom updates via postMessage.
  useEffect(() => {
    if (!allowScripts || fallbackSrcDoc) return
    const win = iframeRef.current?.contentWindow
    if (!win) return
    try {
      win.postMessage({ type: 'aa-html-sandbox:zoom', sid, zoom }, '*')
    } catch {
      // Ignore if iframe is still initializing; initial zoom is sent with `render`.
    }
  }, [allowScripts, fallbackSrcDoc, sid, zoom])

  // Controlled postMessage TOC scroll in script-enabled runner mode.
  useEffect(() => {
    if (!scrollHeading || !allowScripts || fallbackSrcDoc) return
    const win = iframeRef.current?.contentWindow
    if (!win || !renderedRef.current) {
      pendingScrollRef.current = scrollHeading
      return
    }
    try {
      win.postMessage({ type: 'aa-html-sandbox:scroll-heading', sid, id: scrollHeading.id, index: scrollHeading.index }, '*')
    } catch { /* ignore */ }
  }, [allowScripts, fallbackSrcDoc, sid, scrollHeading])

  // Script-free static HTML TOC scroll: mount once on a revocable blob URL and update its `#anchor` fragment after load
  // (Chromium performs same-document fragment scrolling in opaque sandboxed blob iframes on post-load hash updates,
  // with zero reload, zero `allow-scripts`, and zero `allow-same-origin`).
  const isStatic = !allowScripts || fallbackSrcDoc
  const staticLoadedRef = useRef(false)
  const pendingStaticAnchorRef = useRef<string | null>(null)
  const [staticBlobUrl, setStaticBlobUrl] = useState<string | null>(null)
  useEffect(() => {
    staticLoadedRef.current = false
    pendingStaticAnchorRef.current = null
    if (!isStatic || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setStaticBlobUrl(null)
      return
    }
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    setStaticBlobUrl(url)
    return () => { URL.revokeObjectURL(url) }
  }, [isStatic, html])

  useEffect(() => {
    if (!isStatic || !staticBlobUrl || !scrollHeading) return
    const anchor = encodeURIComponent(scrollHeading.id || `aa-heading-${scrollHeading.index}`)
    const frame = iframeRef.current
    if (!frame || !staticLoadedRef.current) {
      pendingStaticAnchorRef.current = anchor
      return
    }
    const targetSrc = `${staticBlobUrl}#${anchor}`
    if (frame.getAttribute('src') === targetSrc) {
      // Reset fragment first so clicking the same heading again after manual scrolling re-jumps to it.
      frame.src = `${staticBlobUrl}#`
      const raf = window.requestAnimationFrame(() => {
        if (iframeRef.current === frame) frame.src = targetSrc
      })
      return () => window.cancelAnimationFrame(raf)
    }
    frame.src = targetSrc
  }, [isStatic, staticBlobUrl, scrollHeading])

  const sandboxPolicy = allowScripts
    ? 'allow-scripts allow-popups allow-popups-to-escape-sandbox'
    : 'allow-popups allow-popups-to-escape-sandbox'

  if (isStatic) {
    // In static mode (or fallback srcDoc), apply CSS zoom wrapper on the iframe cleanly without reloading.
    const staticStyle = zoom !== 1
      ? {
          width: `${(100 / zoom).toFixed(4)}%`,
          height: `${(100 / zoom).toFixed(4)}%`,
          transform: `scale(${zoom})`,
          transformOrigin: '0 0',
        }
      : undefined
    if (staticBlobUrl) {
      return (
        <iframe
          ref={iframeRef}
          key={`${sid}:static`}
          className={className}
          sandbox={sandboxPolicy}
          title={title}
          src={staticBlobUrl}
          style={staticStyle}
          data-sandbox-mode={allowScripts ? 'srcdoc-fallback' : 'static'}
          onLoad={() => {
            staticLoadedRef.current = true
            const queued = pendingStaticAnchorRef.current
            if (queued && iframeRef.current) {
              pendingStaticAnchorRef.current = null
              iframeRef.current.src = `${staticBlobUrl}#${queued}`
            }
          }}
        />
      )
    }
    return (
      <iframe
        key={`${sid}:srcdoc`}
        className={className}
        sandbox={sandboxPolicy}
        title={title}
        srcDoc={html}
        style={staticStyle}
        data-sandbox-mode={allowScripts ? 'srcdoc-fallback' : 'static'}
      />
    )
  }

  return (
    <iframe
      ref={iframeRef}
      key={`${sid}:runner`}
      className={className}
      sandbox={sandboxPolicy}
      title={title}
      src={runnerUrlFor(sid)}
      data-sandbox-mode="runner"
      onLoad={pingRunner}
    />
  )
})
