/**
 * Sandboxed HTML file preview for Inspector, Acceptance Cards (desktop & mobile), and Vault doc modals.
 * - Defaults to `sandbox="allow-popups allow-popups-to-escape-sandbox"` (scripts disabled, NEVER `allow-same-origin`).
 * - When `<script>` is present, shows an explicit opt-in toggle (`allow-scripts allow-popups allow-popups-to-escape-sandbox`).
 * - Preserves internal `#anchor` links while opening external HTTP(S) links in a new tab.
 * - Optionally inlines local relative / Vault / attachment `<img src>` references as `data:` URIs.
 * - Supports true viewport fullscreen via portal (works cleanly inside mobile bottom sheets and narrow sidebars).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Maximize2, Minimize2, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { cx } from '../../../ui'
import { baseName } from '../model'
import {
  extractHtmlTitle,
  findHtmlLocalImgRefs,
  htmlHasScripts,
  inlineHtmlImgDataUrls,
  rewriteHtmlExternalLinks,
} from '../../../pages/docs/docMedia'

const MAX_INLINE_IMGS = 20

export function HtmlViewer({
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
  const [allowScripts, setAllowScripts] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [resolvedImgs, setResolvedImgs] = useState<ReadonlyMap<string, string>>(() => new Map())

  const localRefs = useMemo(
    () => (resolveLocalImage ? findHtmlLocalImgRefs(text, filePath).slice(0, MAX_INLINE_IMGS) : []),
    [text, filePath, resolveLocalImage],
  )
  const localRefKey = localRefs.join('\u0000')
  const [imgsReady, setImgsReady] = useState<boolean>(() => localRefs.length === 0)

  // Reset script opt-in when switching to a different HTML file.
  useEffect(() => {
    setAllowScripts(false)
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
    let cancelled = false
    setImgsReady(false)
    void Promise.all(
      localRefs.map(async (raw) => [raw, await resolveLocalImage(raw).catch(() => null)] as const),
    ).then((pairs) => {
      if (cancelled) return
      const map = new Map<string, string>()
      for (const [raw, dataUrl] of pairs) {
        if (dataUrl) map.set(raw, dataUrl)
      }
      setResolvedImgs(map)
      setImgsReady(true)
    })
    return () => { cancelled = true }
  }, [localRefKey, filePath, resolveLocalImage]) // eslint-disable-line react-hooks/exhaustive-deps

  const hasScripts = useMemo(() => htmlHasScripts(text), [text])
  const title = useMemo(() => extractHtmlTitle(text, filePath) || baseName(filePath), [text, filePath])
  const srcDoc = useMemo(() => {
    const withLinks = rewriteHtmlExternalLinks(text)
    return inlineHtmlImgDataUrls(withLinks, resolvedImgs)
  }, [text, resolvedImgs])

  const sandboxPolicy = allowScripts
    ? 'allow-scripts allow-popups allow-popups-to-escape-sandbox'
    : 'allow-popups allow-popups-to-escape-sandbox'

  const content = (
    <div
      className={cx('orca-html-shell', fullscreen && 'is-fullscreen')}
      data-preview="html"
      data-testid={fullscreen ? 'orca-html-fullscreen' : 'orca-html-preview'}
    >
      <div className="orca-html-bar">
        {fullscreen && <span className="orca-html-title clamp-1">{title}</span>}
        {hasScripts && (
          <button
            type="button"
            className={cx('orca-html-script-btn', allowScripts && 'is-on')}
            aria-pressed={allowScripts}
            onClick={() => setAllowScripts((v) => !v)}
            title={t(allowScripts ? 'docs.html.scriptsOnHint' : 'docs.html.scriptsOffHint')}
          >
            {allowScripts ? <ShieldAlert size={13} aria-hidden /> : <ShieldCheck size={13} aria-hidden />}
            <span>{t(allowScripts ? 'docs.html.scriptsOn' : 'docs.html.scriptsOff')}</span>
          </button>
        )}
        <span className="grow" />
        {extraActions}
        <button
          type="button"
          className="orca-icon-btn"
          onClick={() => setFullscreen((v) => !v)}
          title={t(fullscreen ? 'docs.html.exitFullscreen' : 'docs.html.fullscreen')}
          aria-label={t(fullscreen ? 'docs.html.exitFullscreen' : 'docs.html.fullscreen')}
        >
          {fullscreen ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
        </button>
      </div>
      <div className="orca-html-stage">
        {imgsReady ? (
          <iframe
            key={`${filePath}:${allowScripts ? 'js' : 'safe'}`}
            className="orca-html-frame"
            sandbox={sandboxPolicy}
            title={title}
            srcDoc={srcDoc}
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

  return fullscreen && typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
