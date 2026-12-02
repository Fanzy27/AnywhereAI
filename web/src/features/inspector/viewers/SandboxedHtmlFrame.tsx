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
 * - Falls back seamlessly to `srcDoc` if `/html-sandbox.html` is unavailable (e.g. legacy mock hosts).
 * - Applies zoom changes instantaneously via `postMessage` with zero iframe reload.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '../../../lib/clipboard'

let nextSandboxSeq = 0

function runnerUrlFor(sid: string): string {
  const base = typeof import.meta !== 'undefined' && typeof import.meta.env?.BASE_URL === 'string'
    ? import.meta.env.BASE_URL
    : './'
  const prefix = base.endsWith('/') ? base : `${base}/`
  return `${prefix}html-sandbox.html?sid=${encodeURIComponent(sid)}`
}

export const SandboxedHtmlFrame = memo(function SandboxedHtmlFrame({
  docKey,
  html,
  title,
  allowScripts,
  zoom = 1,
  className,
}: {
  /** Logical document identity (e.g. file path). Changing `docKey` or `html` creates a fresh clean execution context. */
  docKey: string
  /** Already hardened HTML document string (from `hardenHtmlForSandbox`). */
  html: string
  title: string
  allowScripts: boolean
  zoom?: number
  className?: string
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState(false)
  const renderedRef = useRef(false)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  // Allocate a fresh unique handshake ID whenever the rendered HTML content or script mode changes.
  const sid = useMemo(() => {
    nextSandboxSeq += 1
    return `sb_${nextSandboxSeq}_${Date.now().toString(36)}`
  }, [docKey, html, allowScripts]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setFallbackSrcDoc(false)
    renderedRef.current = false
  }, [sid])

  // Handshake with `/html-sandbox.html` when interactive scripts are enabled.
  useEffect(() => {
    if (!allowScripts || fallbackSrcDoc) return
    let settled = false
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow
      if (!win || ev.source !== win) return
      const data = ev.data as { type?: string; sid?: string; text?: string } | null
      if (!data || typeof data !== 'object' || data.sid !== sid) return
      if (data.type === 'aa-html-sandbox:ready' && !settled) {
        settled = true
        win.postMessage({ type: 'aa-html-sandbox:render', sid, html, zoom: zoomRef.current }, '*')
      } else if (data.type === 'aa-html-sandbox:rendered') {
        renderedRef.current = true
      } else if (data.type === 'aa-html-sandbox:copy' && typeof data.text === 'string' && data.text.length > 0) {
        void copyText(data.text)
      }
    }
    window.addEventListener('message', onMessage)
    const fallbackTimer = window.setTimeout(() => {
      if (!settled) setFallbackSrcDoc(true)
    }, 650)
    return () => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(fallbackTimer)
    }
  }, [allowScripts, fallbackSrcDoc, sid, html])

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

  const sandboxPolicy = allowScripts
    ? 'allow-scripts allow-popups allow-popups-to-escape-sandbox'
    : 'allow-popups allow-popups-to-escape-sandbox'

  if (!allowScripts || fallbackSrcDoc) {
    // In static mode (or fallback srcDoc), apply CSS zoom wrapper on the iframe cleanly without reloading.
    const staticStyle = zoom !== 1
      ? {
          width: `${(100 / zoom).toFixed(4)}%`,
          height: `${(100 / zoom).toFixed(4)}%`,
          transform: `scale(${zoom})`,
          transformOrigin: '0 0',
        }
      : undefined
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
    />
  )
})
