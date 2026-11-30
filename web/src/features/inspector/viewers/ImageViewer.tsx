/**
 * Orca Image & SVG Viewer for the Right Sidebar.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/document-images/ImageViewer.tsx`.
 * Supports raster images (PNG/JPG/GIF/WebP/AVIF/BMP/ICO) and SVG (rendered safely via `<img>` object URL so inline
 * scripts cannot execute), with fit/zoom controls, Ctrl+wheel zoom, and click-to-toggle 100% scale.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, Image as ImageIcon, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'

const MIN_ZOOM = 0.25
const MAX_ZOOM = 6
const ZOOM_STEP = 1.25

export function ImageViewer({
  filePath,
  blobUrl,
  svgSource,
  byteSize,
  onDownload,
}: {
  filePath: string
  blobUrl?: string
  svgSource?: string
  byteSize?: number
  onDownload?: () => void
}) {
  const t = useT()
  const [svgObjUrl, setSvgObjUrl] = useState<string | null>(null)
  const [zoom, setZoom] = useState<'fit' | number>('fit')
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setZoom('fit')
    setDims(null)
    setFailed(false)
  }, [filePath, blobUrl, svgSource])

  useEffect(() => {
    if (svgSource === undefined) {
      setSvgObjUrl(null)
      return
    }
    const blob = new Blob([svgSource], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    setSvgObjUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [svgSource])

  const src = svgSource !== undefined ? svgObjUrl : blobUrl
  const filename = useMemo(() => baseName(filePath), [filePath])
  const sizeText = useMemo(() => {
    if (byteSize !== undefined && byteSize > 0) return formatFileBytes(byteSize)
    if (svgSource !== undefined) return formatFileBytes(new Blob([svgSource]).size)
    return ''
  }, [byteSize, svgSource])

  const zoomOut = useCallback(() => {
    setZoom((z) => {
      const cur = z === 'fit' ? 1 : z
      return Math.max(MIN_ZOOM, +(cur / ZOOM_STEP).toFixed(2))
    })
  }, [])

  const zoomIn = useCallback(() => {
    setZoom((z) => {
      const cur = z === 'fit' ? 1 : z
      return Math.min(MAX_ZOOM, +(cur * ZOOM_STEP).toFixed(2))
    })
  }, [])

  const onWheel = useCallback((e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    if (e.deltaY < 0) zoomIn()
    else zoomOut()
  }, [zoomIn, zoomOut])

  const imgStyle = zoom === 'fit'
    ? undefined
    : {
        width: dims ? `${Math.round(dims.w * zoom)}px` : `${Math.round(zoom * 100)}%`,
        maxWidth: 'none',
        maxHeight: 'none',
      }

  return (
    <div className="orca-img-shell" data-preview={svgSource !== undefined ? 'svg' : 'image'}>
      <div className="orca-img-stage" onWheel={onWheel}>
        {failed || !src ? (
          <div className="orca-viewer-empty">
            <ImageIcon size={28} strokeWidth={1.5} aria-hidden />
            <p>{failed ? t('wb.preview.imageError') : t('insp.files.loading')}</p>
            <span className="orca-viewer-sub">{filename}</span>
          </div>
        ) : (
          <img
            src={src}
            alt={filename}
            className={zoom === 'fit' ? 'orca-img-el is-fit' : 'orca-img-el'}
            style={imgStyle}
            onClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
            onLoad={(e) => {
              const el = e.currentTarget
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                setDims({ w: el.naturalWidth, h: el.naturalHeight })
              }
              setFailed(false)
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>

      <div className="orca-viewer-bar">
        <div className="orca-viewer-group">
          <button type="button" className="orca-icon-btn" onClick={zoomOut} disabled={typeof zoom === 'number' && zoom <= MIN_ZOOM} title={t('wb.preview.zoomOut')} aria-label={t('wb.preview.zoomOut')}>
            <ZoomOut size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" onClick={() => setZoom('fit')} disabled={zoom === 'fit'} title={t('wb.preview.fitView')} aria-label={t('wb.preview.fitView')}>
            <RotateCcw size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" onClick={zoomIn} disabled={typeof zoom === 'number' && zoom >= MAX_ZOOM} title={t('wb.preview.zoomIn')} aria-label={t('wb.preview.zoomIn')}>
            <ZoomIn size={13} aria-hidden />
          </button>
          <span className="orca-viewer-stat">{zoom === 'fit' ? t('wb.preview.fitLabel') : `${Math.round(zoom * 100)}%`}</span>
        </div>

        <div className="orca-viewer-spacer" />

        {dims && <span className="orca-viewer-stat">{dims.w} × {dims.h}</span>}
        {sizeText && <span className="orca-viewer-stat">{sizeText}</span>}
        {onDownload && (
          <button type="button" className="orca-icon-btn" onClick={onDownload} title={t('wb.preview.download')} aria-label={t('wb.preview.download')}>
            <Download size={13} aria-hidden />
          </button>
        )}
      </div>
    </div>
  )
}
