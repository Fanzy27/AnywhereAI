/**
 * Orca Mermaid Diagram Viewer for the Right Sidebar (lazy-loaded).
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/diagrams/MermaidViewer.tsx`.
 */
import { useEffect, useId, useState } from 'react'
import { Loader2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react'
import mermaid from 'mermaid'
import { useT } from '../../../lib/i18n'

const MIN_ZOOM = 0.25
const MAX_ZOOM = 4

export default function MermaidViewer({ text }: { text: string }) {
  const t = useT()
  const rawId = useId()
  const safeId = `orca-mmd-${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`
  const [svgUrl, setSvgUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    let dead = false
    let createdUrl: string | null = null
    setSvgUrl(null)
    setLoading(true)
    setError(null)
    setZoom(1)

    const isDark = typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark'
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: isDark ? 'dark' : 'default',
    })

    void mermaid.render(`${safeId}-${Date.now()}`, text)
      .then(({ svg }) => {
        if (dead) return
        const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
        createdUrl = URL.createObjectURL(blob)
        setSvgUrl(createdUrl)
        setLoading(false)
      })
      .catch((err) => {
        if (dead) return
        setError(err instanceof Error ? err.message : t('wb.preview.mermaidError'))
        setLoading(false)
      })

    return () => {
      dead = true
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [text, safeId, t])

  return (
    <div className="orca-img-shell" data-preview="mermaid">
      <div className="orca-img-stage">
        {loading ? (
          <div className="orca-viewer-empty"><Loader2 size={16} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>
        ) : error || !svgUrl ? (
          <div className="orca-viewer-empty">
            <p>{t('wb.preview.mermaidError')}</p>
            {error && <pre className="orca-nb-pre is-error">{error}</pre>}
          </div>
        ) : (
          <img
            src={svgUrl}
            alt="Mermaid diagram"
            className="orca-img-el"
            style={{ transform: `scale(${zoom})`, transformOrigin: 'center center' }}
          />
        )}
      </div>

      <div className="orca-viewer-bar">
        <div className="orca-viewer-group">
          <button type="button" className="orca-icon-btn" onClick={() => setZoom((z) => Math.max(MIN_ZOOM, +(z / 1.25).toFixed(2)))} disabled={zoom <= MIN_ZOOM} title={t('wb.preview.zoomOut')} aria-label={t('wb.preview.zoomOut')}>
            <ZoomOut size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" onClick={() => setZoom(1)} disabled={zoom === 1} title={t('wb.preview.fitView')} aria-label={t('wb.preview.fitView')}>
            <RotateCcw size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" onClick={() => setZoom((z) => Math.min(MAX_ZOOM, +(z * 1.25).toFixed(2)))} disabled={zoom >= MAX_ZOOM} title={t('wb.preview.zoomIn')} aria-label={t('wb.preview.zoomIn')}>
            <ZoomIn size={13} aria-hidden />
          </button>
          <span className="orca-viewer-stat">{Math.round(zoom * 100)}%</span>
        </div>
        <div className="orca-viewer-spacer" />
        <span className="orca-viewer-stat">Mermaid</span>
      </div>
    </div>
  )
}
