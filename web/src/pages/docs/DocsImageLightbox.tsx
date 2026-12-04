/**
 * Fullscreen lightbox modal for inspecting embedded Markdown images in the Docs page.
 * Supports fit / zoom in / zoom out, click-to-toggle 100%, Ctrl/Cmd+wheel zoom, keyboard shortcuts, and download.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react'
import { X } from '../../ui/icons'
import { useT } from '../../lib/i18n'

const MIN_ZOOM = 0.25
const MAX_ZOOM = 6
const ZOOM_STEP = 1.25

export interface LightboxImage {
  src: string
  alt: string
  title?: string
  path?: string
}

export function DocsImageLightbox({ image, onClose }: { image: LightboxImage; onClose: () => void }) {
  const t = useT()
  const [zoom, setZoom] = useState<'fit' | number>('fit')
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    setZoom('fit')
    const el = imgRef.current
    if (el && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
      setDims({ w: el.naturalWidth, h: el.naturalHeight })
    } else {
      setDims(null)
    }
  }, [image.src])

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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomIn() }
      else if (e.key === '-') { e.preventDefault(); zoomOut() }
      else if (e.key === '0') { e.preventDefault(); setZoom('fit') }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, zoomIn, zoomOut])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      if (e.deltaY < 0) zoomIn()
      else zoomOut()
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [zoomIn, zoomOut])

  const filename = (image.path && image.path.includes('/') ? image.path.slice(image.path.lastIndexOf('/') + 1) : image.path) || image.alt || 'image.png'

  const download = () => {
    const a = document.createElement('a')
    a.href = image.src
    a.download = filename
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  const imgStyle = zoom === 'fit'
    ? undefined
    : {
        width: dims ? `${Math.round(dims.w * zoom)}px` : `${Math.round(zoom * 100)}%`,
        maxWidth: 'none',
        maxHeight: 'none',
      }

  return createPortal((
    <div
      className="docs-lb-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={image.alt || filename}
      onClick={onClose}
    >
      <div className="docs-lb-shell" onClick={(e) => e.stopPropagation()}>
        <header className="docs-lb-bar">
          <div className="docs-lb-title clamp-1" title={image.path ?? image.alt}>
            <span>{image.title || image.alt || filename}</span>
            {image.path && image.path !== (image.title || image.alt) && <code className="docs-lb-path">{image.path}</code>}
          </div>
          <div className="docs-lb-ctrls">
            <button type="button" className="docs-lb-btn" onClick={zoomOut} disabled={typeof zoom === 'number' && zoom <= MIN_ZOOM} title={t('docs.img.zoomOut')} aria-label={t('docs.img.zoomOut')}>
              <ZoomOut size={15} aria-hidden />
            </button>
            <button type="button" className="docs-lb-btn" onClick={() => setZoom('fit')} disabled={zoom === 'fit'} title={t('docs.img.fit')} aria-label={t('docs.img.fit')}>
              <RotateCcw size={14} aria-hidden />
            </button>
            <button type="button" className="docs-lb-btn" onClick={zoomIn} disabled={typeof zoom === 'number' && zoom >= MAX_ZOOM} title={t('docs.img.zoomIn')} aria-label={t('docs.img.zoomIn')}>
              <ZoomIn size={15} aria-hidden />
            </button>
            <span className="docs-lb-stat">{zoom === 'fit' ? t('docs.img.fit') : `${Math.round(zoom * 100)}%`}</span>
            {dims && <span className="docs-lb-stat">{dims.w} × {dims.h}</span>}
            <button type="button" className="docs-lb-btn" onClick={download} title={t('docs.img.download')} aria-label={t('docs.img.download')}>
              <Download size={15} aria-hidden />
            </button>
            <button type="button" className="docs-lb-btn" onClick={onClose} title={t('common.close')} aria-label={t('common.close')}>
              <X size={16} aria-hidden />
            </button>
          </div>
        </header>
        <div ref={stageRef} className="docs-lb-stage" onClick={onClose}>
          <img
            ref={imgRef}
            src={image.src}
            alt={image.alt || filename}
            className={zoom === 'fit' ? 'docs-lb-img is-fit' : 'docs-lb-img'}
            style={imgStyle}
            onClick={(e) => { e.stopPropagation(); setZoom((z) => (z === 'fit' ? 1 : 'fit')) }}
            onLoad={(e) => {
              const el = e.currentTarget
              if (el.naturalWidth > 0 && el.naturalHeight > 0) setDims({ w: el.naturalWidth, h: el.naturalHeight })
            }}
          />
        </div>
      </div>
    </div>
  ), document.body)
}
