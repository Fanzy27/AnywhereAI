/**
 * Sandboxed HTML file preview for Inspector sidebar, Inbox Acceptance Cards (desktop & mobile), and Vault doc modals.
 * - Defaults to interactive scripts ON inside a strictly isolated sandbox (`allow-scripts allow-popups allow-popups-to-escape-sandbox`,
 *   NEVER `allow-same-origin`) backed by `/html-sandbox.html` + strict CSP (`connect-src 'none'`, `img-src data: blob:`,
 *   `frame-src 'none'`, `object-src 'none'`, `form-action 'none'`), so scripts & controls work immediately while external network,
 *   parent DOM, credentials, and arbitrary local file reads are blocked.
 * - Uses in-place CSS viewport fullscreen (NO `createPortal` reparenting) so toggling fullscreen never unmounts or reloads the iframe.
 * - Caches resolved local image `data:` URLs across tab switches so reopening an HTML file renders in 0ms without re-fetching.
 * - Supports instant zero-reload zoom (`50%`–`200%`) via `postMessage`.
 */
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Loader2, Maximize2, Minimize2, ShieldCheck, ShieldOff, ZoomIn, ZoomOut } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { cx } from '../../../ui'
import { baseName } from '../model'
import {
  extractHtmlTitle,
  findHtmlLocalImgRefs,
  hardenHtmlForSandbox,
  htmlHasScripts,
} from '../../../pages/docs/docMedia'
import { SandboxedHtmlFrame } from './SandboxedHtmlFrame'

const MAX_INLINE_IMGS = 20
const MAX_IMG_CACHE = 80
const ZOOM_STEPS = [0.5, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2] as const

const resolvedImgCache = new Map<string, string>()

function cacheImgGet(filePath: string, rawSrc: string): string | undefined {
  const k = `${filePath}\u0000${rawSrc}`
  const v = resolvedImgCache.get(k)
  if (v !== undefined) {
    resolvedImgCache.delete(k)
    resolvedImgCache.set(k, v)
  }
  return v
}

function cacheImgSet(filePath: string, rawSrc: string, dataUrl: string): void {
  const k = `${filePath}\u0000${rawSrc}`
  resolvedImgCache.delete(k)
  resolvedImgCache.set(k, dataUrl)
  if (resolvedImgCache.size > MAX_IMG_CACHE) {
    const oldest = resolvedImgCache.keys().next().value
    if (oldest !== undefined) resolvedImgCache.delete(oldest)
  }
}

function readCachedImgs(filePath: string, refs: readonly string[]): { map: Map<string, string>; allCached: boolean } {
  const map = new Map<string, string>()
  let allCached = true
  for (const raw of refs) {
    const hit = cacheImgGet(filePath, raw)
    if (hit) map.set(raw, hit)
    else allCached = false
  }
  return { map, allCached }
}

function stepZoom(cur: number, dir: -1 | 1): number {
  if (dir > 0) {
    for (const s of ZOOM_STEPS) if (s > cur + 0.001) return s
    return ZOOM_STEPS[ZOOM_STEPS.length - 1]!
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (ZOOM_STEPS[i]! < cur - 0.001) return ZOOM_STEPS[i]!
  }
  return ZOOM_STEPS[0]!
}

export const HtmlViewer = memo(function HtmlViewer({
  filePath,
  text,
  resolveLocalImage,
  extraActions,
}: {
  filePath: string
  text: string
  resolveLocalImage?: (rawSrc: string) => Promise<string | null>
  extraActions?: ReactNode
}) {
  const t = useT()
  // Interactive scripts are enabled by default inside our strictly locked-down CSP sandbox.
  const [allowScripts, setAllowScripts] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  const [zoom, setZoom] = useState(1)

  const localRefs = useMemo(
    () => (resolveLocalImage ? findHtmlLocalImgRefs(text, filePath).slice(0, MAX_INLINE_IMGS) : []),
    [text, filePath, resolveLocalImage],
  )
  const localRefKey = localRefs.join('\u0000')

  const initialCache = useMemo(
    () => (localRefs.length === 0 ? { map: new Map<string, string>(), allCached: true } : readCachedImgs(filePath, localRefs)),
    [filePath, localRefKey], // eslint-disable-line react-hooks/exhaustive-deps
  )

  const [resolvedImgs, setResolvedImgs] = useState<ReadonlyMap<string, string>>(() => initialCache.map)
  const [imgsReady, setImgsReady] = useState<boolean>(() => initialCache.allCached)

  // Reset per-file toggles cleanly when switching files (keep scripts ON by default, reset zoom to 100%).
  useEffect(() => {
    setAllowScripts(true)
    setZoom(1)
  }, [filePath])

  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [fullscreen])

  useEffect(() => {
    if (!resolveLocalImage || localRefs.length === 0) {
      setResolvedImgs((prev) => (prev.size === 0 ? prev : new Map()))
      setImgsReady(true)
      return
    }
    const { map: cached, allCached } = readCachedImgs(filePath, localRefs)
    if (allCached) {
      setResolvedImgs(cached)
      setImgsReady(true)
      return
    }
    let cancelled = false
    setImgsReady(false)
    const missing = localRefs.filter((r) => !cached.has(r))
    void Promise.all(
      missing.map(async (raw) => [raw, await resolveLocalImage(raw).catch(() => null)] as const),
    ).then((pairs) => {
      if (cancelled) return
      const next = new Map(cached)
      for (const [raw, dataUrl] of pairs) {
        if (dataUrl) {
          cacheImgSet(filePath, raw, dataUrl)
          next.set(raw, dataUrl)
        }
      }
      setResolvedImgs(next)
      setImgsReady(true)
    })
    return () => { cancelled = true }
  }, [localRefKey, filePath, resolveLocalImage]) // eslint-disable-line react-hooks/exhaustive-deps

  const hasScripts = useMemo(() => htmlHasScripts(text), [text])
  const title = useMemo(() => extractHtmlTitle(text, filePath) || baseName(filePath), [text, filePath])
  const hardenedHtml = useMemo(
    () => hardenHtmlForSandbox(text, resolvedImgs),
    [text, resolvedImgs],
  )

  return (
    <div
      className={cx('orca-html-shell', fullscreen && 'is-fullscreen')}
      data-preview="html"
      data-scripts={allowScripts ? 'on' : 'off'}
      data-zoom={zoom}
      data-testid={fullscreen ? 'orca-html-fullscreen' : 'orca-html-preview'}
    >
      <div className="orca-html-bar">
        {fullscreen && <span className="orca-html-title clamp-1">{title}</span>}
        {hasScripts && (
          <button
            type="button"
            className={cx('orca-html-script-btn', allowScripts && 'is-on')}
            aria-pressed={allowScripts}
            data-testid="html-scripts-toggle"
            onClick={() => setAllowScripts((v) => !v)}
            title={t(allowScripts ? 'docs.html.scriptsOnHint' : 'docs.html.scriptsOffHint')}
          >
            {allowScripts ? <ShieldCheck size={13} aria-hidden /> : <ShieldOff size={13} aria-hidden />}
            <span>{t(allowScripts ? 'docs.html.scriptsOn' : 'docs.html.scriptsOff')}</span>
          </button>
        )}
        <span className="grow" />
        <div className="orca-html-zoom" role="group" aria-label={t('wb.preview.zoomLabel')}>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={zoom <= ZOOM_STEPS[0]!}
            onClick={() => setZoom((z) => stepZoom(z, -1))}
            title={t('wb.preview.zoomOut')}
            aria-label={t('wb.preview.zoomOut')}
            data-testid="html-zoom-out"
          >
            <ZoomOut size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="orca-html-zoom-val"
            onClick={() => setZoom(1)}
            title={t('wb.preview.zoomReset')}
            aria-label={t('wb.preview.zoomReset')}
            data-testid="html-zoom-reset"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
            onClick={() => setZoom((z) => stepZoom(z, 1))}
            title={t('wb.preview.zoomIn')}
            aria-label={t('wb.preview.zoomIn')}
            data-testid="html-zoom-in"
          >
            <ZoomIn size={13} aria-hidden />
          </button>
        </div>
        {extraActions}
        <button
          type="button"
          className="orca-icon-btn"
          onClick={() => setFullscreen((v) => !v)}
          title={t(fullscreen ? 'docs.html.exitFullscreen' : 'docs.html.fullscreen')}
          aria-label={t(fullscreen ? 'docs.html.exitFullscreen' : 'docs.html.fullscreen')}
          data-testid="html-fullscreen-btn"
        >
          {fullscreen ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
        </button>
      </div>
      <div className="orca-html-stage">
        {imgsReady ? (
          <SandboxedHtmlFrame
            docKey={filePath}
            html={hardenedHtml}
            title={title}
            allowScripts={allowScripts}
            zoom={zoom}
            className="orca-html-frame"
          />
        ) : (
          <div className="orca-pane-empty" role="status">
            <Loader2 size={15} className="cx-spin" aria-hidden />
            <span>{t('docs.img.loading')}</span>
          </div>
        )}
      </div>
    </div>
  )
})
