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
 * - Resilient handshake:
 *   - Resolves `/html-sandbox.html` safely against app root (never mis-resolving under nested routes).
 *   - Tracks handshake settlement per `sid` (immune to React StrictMode double-effect re-runs).
 *   - Actively pings on mount, on `onLoad`, and across progressive backoff intervals; accepts `ready`, `ack`, or `rendered`.
 *   - Defers the fallback countdown while the iframe is hidden (`display: none` inside inactive Inspector tabs or backgrounded
 *     windows), avoiding false-positive static fallbacks on large (160–300KB) offline self-contained HTML files.
 * - Reports concise CSP-blocked and JS runtime error diagnostics back to the viewer so issues never present as a silent blank frame.
 * - Applies zoom changes instantaneously via `postMessage` with zero iframe reload.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { copyText } from '../../../lib/clipboard'
import { dispatchFullscreenEscape } from '../../../lib/fullscreen'
import { resolveHtmlSandboxRunnerUrl } from '../../../kernel/docMedia'

export { resolveHtmlSandboxRunnerUrl }

let nextSandboxSeq = 0

/** Progressive ping schedule (ms) while waiting for `/html-sandbox.html` handshake. */
const PING_RETRY_DELAYS_MS = [120, 350, 800, 1600, 3000] as const
/** Generous post-visible timeout before genuinely falling back to static mode (covers cold start + large offline HTML). */
const RUNNER_FALLBACK_TIMEOUT_MS = 6000

function runnerUrlFor(sid: string): string {
  const baseUrl = typeof import.meta !== 'undefined' && typeof import.meta.env?.BASE_URL === 'string'
    ? import.meta.env.BASE_URL
    : './'
  return resolveHtmlSandboxRunnerUrl(sid, { baseUrl })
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

function isFrameElementVisible(el: HTMLIFrameElement | null): boolean {
  if (!el) return false
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
  try {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  } catch {
    return true
  }
}

export const SandboxedHtmlFrame = memo(function SandboxedHtmlFrame({
  docKey,
  html,
  title,
  allowScripts,
  zoom = 1,
  retryNonce = 0,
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
  /** Incrementing this creates a brand-new runner session (used by the explicit Retry action). */
  retryNonce?: number
  /** Controlled TOC scroll request: uses `postMessage` in runner mode and script-free `blob:#id` navigation in static mode. */
  scrollHeading?: HtmlScrollHeadingTarget | null
  /** Optional diagnostic callback receiving runtime errors / CSP blocks / empty-body signals from the sandbox. */
  onDiagnostic?: (diag: HtmlSandboxDiagnostic) => void
  className?: string
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  // Bind fallback state strictly to `sid` so changing file/html/allowScripts/retryNonce clears fallback on the very first render.
  const [fallbackSid, setFallbackSid] = useState<string | null>(null)
  // Track settlement & render completion per `sid` so React StrictMode effect re-runs NEVER wipe an already-settled handshake.
  const settledSidRef = useRef<string | null>(null)
  const renderedSidRef = useRef<string | null>(null)
  const renderSentSidRef = useRef<string | null>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const pendingScrollRef = useRef<HtmlScrollHeadingTarget | null>(null)
  const onDiagnosticRef = useRef(onDiagnostic)
  onDiagnosticRef.current = onDiagnostic

  // Allocate a fresh unique handshake ID whenever the rendered HTML content, script mode, or retry nonce changes.
  const sid = useMemo(() => {
    nextSandboxSeq += 1
    return `sb_${nextSandboxSeq}_${Date.now().toString(36)}`
  }, [docKey, html, allowScripts, retryNonce]) // eslint-disable-line react-hooks/exhaustive-deps

  const fallbackSrcDoc = fallbackSid === sid

  const pingRunner = useCallback(() => {
    if (settledSidRef.current === sid) return
    const win = iframeRef.current?.contentWindow
    if (!win) return
    try {
      win.postMessage({ type: 'aa-html-sandbox:ping', sid }, '*')
    } catch { /* ignore */ }
  }, [sid])

  // Handshake with `/html-sandbox.html` when interactive scripts are enabled.
  useEffect(() => {
    if (!allowScripts || fallbackSrcDoc) return
    let fallbackTimer: number | null = null
    const retryTimers: number[] = []
    let resizeObs: ResizeObserver | null = null

    const clearFallbackTimer = () => {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
    }

    const clearRetryTimers = () => {
      while (retryTimers.length > 0) {
        const id = retryTimers.pop()
        if (id !== undefined) window.clearTimeout(id)
      }
    }

    const armFallbackIfVisible = () => {
      if (settledSidRef.current === sid) return
      if (!isFrameElementVisible(iframeRef.current)) return
      if (fallbackTimer !== null) return
      fallbackTimer = window.setTimeout(() => {
        fallbackTimer = null
        if (settledSidRef.current === sid) return
        if (!isFrameElementVisible(iframeRef.current)) return
        setFallbackSid(sid)
        onDiagnosticRef.current?.({
          errors: [],
          cspBlocked: [],
          emptyBody: false,
          runnerFallback: true,
        })
      }, RUNNER_FALLBACK_TIMEOUT_MS)
    }

    const schedulePings = () => {
      if (settledSidRef.current === sid) return
      pingRunner()
      clearRetryTimers()
      for (const delay of PING_RETRY_DELAYS_MS) {
        retryTimers.push(window.setTimeout(() => {
          if (settledSidRef.current !== sid) pingRunner()
        }, delay))
      }
    }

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
      if (data.type === 'aa-html-sandbox:ready') {
        settledSidRef.current = sid
        clearFallbackTimer()
        clearRetryTimers()
        if (renderSentSidRef.current !== sid) {
          renderSentSidRef.current = sid
          win.postMessage({ type: 'aa-html-sandbox:render', sid, html, zoom: zoomRef.current }, '*')
        }
      } else if (data.type === 'aa-html-sandbox:ack') {
        // Runner received the HTML payload and is executing synchronous `document.write()`; cancel fallback timer immediately.
        settledSidRef.current = sid
        clearFallbackTimer()
        clearRetryTimers()
      } else if (data.type === 'aa-html-sandbox:rendered') {
        settledSidRef.current = sid
        renderedSidRef.current = sid
        clearFallbackTimer()
        clearRetryTimers()
        const queued = pendingScrollRef.current
        if (queued) {
          pendingScrollRef.current = null
          try {
            win.postMessage({ type: 'aa-html-sandbox:scroll-heading', sid, id: queued.id, index: queued.index }, '*')
          } catch { /* ignore */ }
        }
      } else if (data.type === 'aa-html-sandbox:diagnostic') {
        settledSidRef.current = sid
        clearFallbackTimer()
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
          runnerFallback: false,
        })
      } else if (data.type === 'aa-html-sandbox:copy' && typeof data.text === 'string' && data.text.length > 0) {
        void copyText(data.text)
      } else if (data.type === 'aa-html-sandbox:escape') {
        const frame = iframeRef.current
        // Only honor Escape from the currently visible & focused sandboxed iframe so background or unfocused untrusted HTML cannot tamper with fullscreen state.
        if (frame && document.activeElement === frame && isFrameElementVisible(frame)) {
          dispatchFullscreenEscape(frame)
        }
      }
    }

    const onVisibilityChange = () => {
      if (settledSidRef.current === sid) return
      if (isFrameElementVisible(iframeRef.current)) {
        schedulePings()
        armFallbackIfVisible()
      } else {
        clearFallbackTimer()
      }
    }

    window.addEventListener('message', onMessage)
    document.addEventListener('visibilitychange', onVisibilityChange)
    if (typeof ResizeObserver !== 'undefined' && iframeRef.current) {
      resizeObs = new ResizeObserver(() => {
        if (settledSidRef.current === sid) return
        if (isFrameElementVisible(iframeRef.current)) {
          schedulePings()
          armFallbackIfVisible()
        } else {
          clearFallbackTimer()
        }
      })
      resizeObs.observe(iframeRef.current)
    }

    // Actively ping in case `/html-sandbox.html` already posted `ready` before React committed this effect.
    schedulePings()
    armFallbackIfVisible()

    return () => {
      window.removeEventListener('message', onMessage)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      resizeObs?.disconnect()
      clearRetryTimers()
      clearFallbackTimer()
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
    if (!win || renderedSidRef.current !== sid) {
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

  // Static mode (explicit scripts OFF or genuine runner fallback) strictly strips `allow-scripts` so the
  // rendered sandbox behavior always matches the displayed status honestly.
  const runnerSandboxPolicy = 'allow-scripts allow-popups allow-popups-to-escape-sandbox'
  const staticSandboxPolicy = 'allow-popups allow-popups-to-escape-sandbox'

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
          sandbox={staticSandboxPolicy}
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
        sandbox={staticSandboxPolicy}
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
      sandbox={runnerSandboxPolicy}
      title={title}
      src={runnerUrlFor(sid)}
      data-sandbox-mode="runner"
      onLoad={pingRunner}
    />
  )
})
