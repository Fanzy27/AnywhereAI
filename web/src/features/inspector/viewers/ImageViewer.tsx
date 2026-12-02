/**
 * Orca Image & SVG Viewer for the Right Sidebar & Mobile Preview.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/document-images/ImageViewer.tsx`.
 * Supports raster images (PNG/JPG/GIF/WebP/AVIF/BMP/ICO) and SVG (rendered safely via `<img>` object URL so inline
 * scripts cannot execute), with:
 *  - Single click / single tap: intentional no-op (never toggles zoom or accidentally closes the viewer).
 *  - Desktop: wheel / trackpad pinch zoom toward cursor, click-drag pan when zoomed, double-click fit <-> zoom toggle.
 *  - Mobile: two-finger pinch zoom + two-finger pan, single-finger pan when zoomed (isolated from parent sheet/swipe),
 *    double-tap fit <-> zoom toggle.
 *  - Strict viewport edge clamping on pan, zoom, and container resize so edges never clip or fly off-screen.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, Image as ImageIcon, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'

export const MIN_IMAGE_ZOOM = 0.5
export const MAX_IMAGE_ZOOM = 8
const ZOOM_BUTTON_STEP = 1.25
const STAGE_PADDING = 32
const DEFAULT_DOUBLE_ZOOM = 2.25

export interface ImageTransform {
  scale: number
  tx: number
  ty: number
}

const FIT_TRANSFORM: ImageTransform = { scale: 1, tx: 0, ty: 0 }

export function computeFittedSize(
  natW: number,
  natH: number,
  stageW: number,
  stageH: number,
  padding = STAGE_PADDING,
): { w: number; h: number } {
  if (natW <= 0 || natH <= 0) return { w: Math.max(0, stageW - padding), h: Math.max(0, stageH - padding) }
  if (stageW <= 0 || stageH <= 0) return { w: natW, h: natH }
  const availW = Math.max(1, stageW - padding)
  const availH = Math.max(1, stageH - padding)
  const ratio = Math.min(availW / natW, availH / natH, 1)
  return { w: natW * ratio, h: natH * ratio }
}

export function clampImagePan(
  tx: number,
  ty: number,
  scale: number,
  fitW: number,
  fitH: number,
  stageW: number,
  stageH: number,
): { tx: number; ty: number; maxTx: number; maxTy: number } {
  const curW = fitW * scale
  const curH = fitH * scale
  const maxTx = Math.max(0, (curW - stageW) / 2)
  const maxTy = Math.max(0, (curH - stageH) / 2)
  const clampedTx = maxTx > 0 ? Math.max(-maxTx, Math.min(maxTx, tx)) : 0
  const clampedTy = maxTy > 0 ? Math.max(-maxTy, Math.min(maxTy, ty)) : 0
  return {
    tx: Math.abs(clampedTx) < 0.01 ? 0 : clampedTx,
    ty: Math.abs(clampedTy) < 0.01 ? 0 : clampedTy,
    maxTx,
    maxTy,
  }
}

export function zoomImageAtPoint(args: {
  prevScale: number
  nextScale: number
  prevTx: number
  prevTy: number
  offsetX: number
  offsetY: number
  fitW: number
  fitH: number
  stageW: number
  stageH: number
}): ImageTransform {
  const clampedScale = Math.max(MIN_IMAGE_ZOOM, Math.min(MAX_IMAGE_ZOOM, args.nextScale))
  const safePrev = args.prevScale > 0 ? args.prevScale : 1
  const r = clampedScale / safePrev
  const rawTx = args.offsetX - (args.offsetX - args.prevTx) * r
  const rawTy = args.offsetY - (args.offsetY - args.prevTy) * r
  const { tx, ty } = clampImagePan(rawTx, rawTy, clampedScale, args.fitW, args.fitH, args.stageW, args.stageH)
  return { scale: clampedScale, tx, ty }
}

interface ActivePointer {
  x: number
  y: number
  type: string
}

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
  const stageRef = useRef<HTMLDivElement>(null)
  const [svgObjUrl, setSvgObjUrl] = useState<string | null>(null)
  const [view, setView] = useState<ImageTransform>(FIT_TRANSFORM)
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [dragging, setDragging] = useState(false)
  const [animating, setAnimating] = useState(false)
  const [failed, setFailed] = useState(false)

  const viewRef = useRef<ImageTransform>(view)
  viewRef.current = view
  const dimsRef = useRef(dims)
  dimsRef.current = dims
  const stageSizeRef = useRef(stageSize)
  stageSizeRef.current = stageSize

  const pointersRef = useRef<Map<number, ActivePointer>>(new Map())
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startTx: number
    startTy: number
    moved: boolean
    wasPinch: boolean
  } | null>(null)
  const pinchRef = useRef<{
    startDist: number
    startMidX: number
    startMidY: number
    startScale: number
    startTx: number
    startTy: number
  } | null>(null)
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null)
  const lastTouchToggleAtRef = useRef(0)

  const fitSize = useMemo(
    () => (dims ? computeFittedSize(dims.w, dims.h, stageSize.w, stageSize.h) : { w: 0, h: 0 }),
    [dims, stageSize.w, stageSize.h],
  )
  const fitSizeRef = useRef(fitSize)
  fitSizeRef.current = fitSize

  const measureStage = useCallback(() => {
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      setStageSize((prev) =>
        Math.abs(prev.w - rect.width) < 0.5 && Math.abs(prev.h - rect.height) < 0.5
          ? prev
          : { w: rect.width, h: rect.height },
      )
    }
  }, [])

  useEffect(() => {
    measureStage()
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measureStage())
    ro.observe(el)
    return () => ro.disconnect()
  }, [measureStage])

  // Re-clamp pan whenever the stage resizes (e.g. sidebar drag or fullscreen toggle) so edges never clip.
  useEffect(() => {
    if (!dims || stageSize.w <= 0 || stageSize.h <= 0) return
    setView((prev) => {
      const clamped = clampImagePan(prev.tx, prev.ty, prev.scale, fitSize.w, fitSize.h, stageSize.w, stageSize.h)
      if (clamped.tx === prev.tx && clamped.ty === prev.ty) return prev
      return { ...prev, tx: clamped.tx, ty: clamped.ty }
    })
  }, [dims, fitSize.w, fitSize.h, stageSize.w, stageSize.h])

  useEffect(() => {
    setView(FIT_TRANSFORM)
    setDims(null)
    setFailed(false)
    setDragging(false)
    setAnimating(false)
    pointersRef.current.clear()
    dragRef.current = null
    pinchRef.current = null
    lastTapRef.current = null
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

  const commitView = useCallback((next: ImageTransform, animate = false) => {
    setAnimating(animate)
    viewRef.current = next
    setView(next)
  }, [])

  const applyZoom = useCallback((nextScale: number, clientX?: number, clientY?: number, animate = false) => {
    const el = stageRef.current
    const cur = viewRef.current
    const f = fitSizeRef.current
    const s = stageSizeRef.current
    const stageW = s.w || el?.clientWidth || 0
    const stageH = s.h || el?.clientHeight || 0
    let offsetX = 0
    let offsetY = 0
    if (el && clientX !== undefined && clientY !== undefined) {
      const rect = el.getBoundingClientRect()
      offsetX = clientX - (rect.left + rect.width / 2)
      offsetY = clientY - (rect.top + rect.height / 2)
    }
    const next = zoomImageAtPoint({
      prevScale: cur.scale,
      nextScale,
      prevTx: cur.tx,
      prevTy: cur.ty,
      offsetX,
      offsetY,
      fitW: f.w,
      fitH: f.h,
      stageW,
      stageH,
    })
    commitView(next, animate)
  }, [commitView])

  const resetToFit = useCallback((animate = true) => {
    commitView(FIT_TRANSFORM, animate)
  }, [commitView])

  const toggleDoubleZoomAt = useCallback((clientX: number, clientY: number) => {
    const cur = viewRef.current
    const isAtFit = Math.abs(cur.scale - 1) < 0.02 && Math.abs(cur.tx) < 1 && Math.abs(cur.ty) < 1
    if (!isAtFit) {
      resetToFit(true)
      return
    }
    const d = dimsRef.current
    const f = fitSizeRef.current
    // Zoom to 2.25x fit (or up to 3x for very large high-res images so detail becomes legible on first double-tap).
    const smartTarget = d && f.w > 0 ? Math.min(3, Math.max(DEFAULT_DOUBLE_ZOOM, (d.w / f.w) * 0.65)) : DEFAULT_DOUBLE_ZOOM
    applyZoom(smartTarget, clientX, clientY, true)
  }, [applyZoom, resetToFit])

  const zoomOut = useCallback(() => {
    const next = +(viewRef.current.scale / ZOOM_BUTTON_STEP).toFixed(3)
    applyZoom(Math.abs(next - 1) < 0.06 ? 1 : Math.max(MIN_IMAGE_ZOOM, next), undefined, undefined, true)
  }, [applyZoom])

  const zoomIn = useCallback(() => {
    const next = +(viewRef.current.scale * ZOOM_BUTTON_STEP).toFixed(3)
    applyZoom(Math.min(MAX_IMAGE_ZOOM, next), undefined, undefined, true)
  }, [applyZoom])

  // Non-passive wheel listener: desktop mouse wheel & trackpad pinch smoothly zoom toward cursor without page scroll.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!src || failed) return
      e.preventDefault()
      e.stopPropagation()
      const sensitivity = e.ctrlKey || e.metaKey ? 0.01 : 0.0025
      const clampedDelta = Math.max(-180, Math.min(180, e.deltaY))
      const factor = Math.exp(-clampedDelta * sensitivity)
      const next = viewRef.current.scale * factor
      applyZoom(next, e.clientX, e.clientY, false)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [applyZoom, failed, src])

  const panBounds = useMemo(
    () => clampImagePan(view.tx, view.ty, view.scale, fitSize.w, fitSize.h, stageSize.w, stageSize.h),
    [view.tx, view.ty, view.scale, fitSize.w, fitSize.h, stageSize.w, stageSize.h],
  )
  const canPan = panBounds.maxTx > 0.5 || panBounds.maxTy > 0.5
  const isFit = Math.abs(view.scale - 1) < 0.02 && Math.abs(view.tx) < 1 && Math.abs(view.ty) < 1

  const beginPinch = useCallback(() => {
    const pts = [...pointersRef.current.values()]
    if (pts.length < 2) return
    const [a, b] = [pts[0]!, pts[1]!]
    const dist = Math.hypot(b.x - a.x, b.y - a.y)
    if (dist < 4) return
    pinchRef.current = {
      startDist: dist,
      startMidX: (a.x + b.x) / 2,
      startMidY: (a.y + b.y) / 2,
      startScale: viewRef.current.scale,
      startTx: viewRef.current.tx,
      startTy: viewRef.current.ty,
    }
    if (dragRef.current) dragRef.current.wasPinch = true
    lastTapRef.current = null
    setDragging(true)
    setAnimating(false)
  }, [])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!src || failed) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    e.stopPropagation()
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic or detached */ }

    if (pointersRef.current.size >= 2) {
      beginPinch()
      return
    }
    pinchRef.current = null
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startTx: viewRef.current.tx,
      startTy: viewRef.current.ty,
      moved: false,
      wasPinch: false,
    }
    const f = fitSizeRef.current
    const s = stageSizeRef.current
    const bounds = clampImagePan(viewRef.current.tx, viewRef.current.ty, viewRef.current.scale, f.w, f.h, s.w, s.h)
    if (e.pointerType === 'mouse' && (bounds.maxTx > 0.5 || bounds.maxTy > 0.5)) {
      setDragging(true)
      setAnimating(false)
    }
  }, [beginPinch, failed, src])

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return
    e.stopPropagation()
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })

    if (pointersRef.current.size >= 2) {
      if (!pinchRef.current) {
        beginPinch()
        return
      }
      const pts = [...pointersRef.current.values()]
      const [a, b] = [pts[0]!, pts[1]!]
      const dist = Math.hypot(b.x - a.x, b.y - a.y)
      if (dist < 4) return
      const midX = (a.x + b.x) / 2
      const midY = (a.y + b.y) / 2
      const p = pinchRef.current
      const el = stageRef.current
      const rect = el?.getBoundingClientRect()
      const stageW = rect?.width ?? stageSizeRef.current.w
      const stageH = rect?.height ?? stageSizeRef.current.h
      const f = fitSizeRef.current
      const nextScale = Math.max(MIN_IMAGE_ZOOM, Math.min(MAX_IMAGE_ZOOM, p.startScale * (dist / p.startDist)))
      const offsetX = rect ? p.startMidX - (rect.left + rect.width / 2) : 0
      const offsetY = rect ? p.startMidY - (rect.top + rect.height / 2) : 0
      const ratio = nextScale / (p.startScale > 0 ? p.startScale : 1)
      const rawTx = offsetX - (offsetX - p.startTx) * ratio + (midX - p.startMidX)
      const rawTy = offsetY - (offsetY - p.startTy) * ratio + (midY - p.startMidY)
      const clamped = clampImagePan(rawTx, rawTy, nextScale, f.w, f.h, stageW, stageH)
      commitView({ scale: nextScale, tx: clamped.tx, ty: clamped.ty }, false)
      return
    }

    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) > 4) {
      d.moved = true
    }
    const el = stageRef.current
    const stageW = stageSizeRef.current.w || el?.clientWidth || 0
    const stageH = stageSizeRef.current.h || el?.clientHeight || 0
    const f = fitSizeRef.current
    const cur = viewRef.current
    const bounds = clampImagePan(d.startTx + dx, d.startTy + dy, cur.scale, f.w, f.h, stageW, stageH)
    if (bounds.maxTx > 0.5 || bounds.maxTy > 0.5) {
      if (!dragging) setDragging(true)
      commitView({ scale: cur.scale, tx: bounds.tx, ty: bounds.ty }, false)
    }
  }, [beginPinch, commitView, dragging])

  const finishPointer = useCallback((e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (!pointersRef.current.has(e.pointerId)) return
    e.stopPropagation()
    try { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    pointersRef.current.delete(e.pointerId)

    // Transitioning from 2-finger pinch down to 1 remaining finger: seamlessly re-anchor pan without a jump.
    if (pointersRef.current.size === 1) {
      pinchRef.current = null
      const [remId, remPt] = [...pointersRef.current.entries()][0]!
      dragRef.current = {
        pointerId: remId,
        startX: remPt.x,
        startY: remPt.y,
        startTx: viewRef.current.tx,
        startTy: viewRef.current.ty,
        moved: true,
        wasPinch: true,
      }
      return
    }

    const d = dragRef.current
    pinchRef.current = null
    dragRef.current = null
    setDragging(false)

    // Snap back cleanly to fit if user pinched below 1.04x.
    if (d?.wasPinch && viewRef.current.scale > 0.94 && viewRef.current.scale < 1.04) {
      resetToFit(true)
      return
    }

    // Mobile double-tap detection (single tap does nothing; double tap toggles fit <-> zoom at tap point).
    if (!cancelled && e.pointerType === 'touch' && d && !d.moved && !d.wasPinch) {
      const now = Date.now()
      const prev = lastTapRef.current
      if (prev && now - prev.at < 300 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 32) {
        lastTapRef.current = null
        lastTouchToggleAtRef.current = now
        toggleDoubleZoomAt(e.clientX, e.clientY)
      } else {
        lastTapRef.current = { at: now, x: e.clientX, y: e.clientY }
      }
    }
  }, [resetToFit, toggleDoubleZoomAt])

  const onDoubleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!src || failed) return
    e.preventDefault()
    e.stopPropagation()
    // Avoid double-firing if a touch double-tap just handled it.
    if (Date.now() - lastTouchToggleAtRef.current < 450) return
    toggleDoubleZoomAt(e.clientX, e.clientY)
  }, [failed, src, toggleDoubleZoomAt])

  const imgStyle: React.CSSProperties | undefined = dims && fitSize.w > 0 && fitSize.h > 0
    ? {
        width: `${fitSize.w}px`,
        height: `${fitSize.h}px`,
        transform: `translate3d(${view.tx}px, ${view.ty}px, 0) scale(${view.scale})`,
        transformOrigin: 'center center',
      }
    : undefined

  return (
    <div className="orca-img-shell" data-preview={svgSource !== undefined ? 'svg' : 'image'}>
      <div
        ref={stageRef}
        className={[
          'orca-img-stage',
          'is-interactive',
          canPan ? 'is-pannable' : '',
          dragging ? 'is-dragging' : '',
        ].filter(Boolean).join(' ')}
        data-testid="image-viewer-stage"
        data-zoom={view.scale.toFixed(2)}
        data-pan-x={String(Math.round(view.tx))}
        data-pan-y={String(Math.round(view.ty))}
        data-dragging={dragging ? 'true' : 'false'}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishPointer(e, false)}
        onPointerCancel={(e) => finishPointer(e, true)}
        onDoubleClick={onDoubleClick}
        onTouchStart={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
        onTouchEnd={(e) => e.stopPropagation()}
      >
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
            draggable={false}
            data-testid="image-viewer-img"
            className={[
              'orca-img-el',
              'is-transform',
              !dims ? 'is-fit' : '',
              animating ? 'is-animating' : '',
            ].filter(Boolean).join(' ')}
            style={imgStyle}
            onLoad={(e) => {
              const el = e.currentTarget
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                setDims({ w: el.naturalWidth, h: el.naturalHeight })
              }
              measureStage()
              setFailed(false)
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>

      <div className="orca-viewer-bar">
        <div className="orca-viewer-group">
          <button type="button" className="orca-icon-btn" data-testid="image-zoom-out" onClick={zoomOut} disabled={view.scale <= MIN_IMAGE_ZOOM + 0.01} title={t('wb.preview.zoomOut')} aria-label={t('wb.preview.zoomOut')}>
            <ZoomOut size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" data-testid="image-zoom-reset" onClick={() => resetToFit(true)} disabled={isFit} title={t('wb.preview.fitView')} aria-label={t('wb.preview.fitView')}>
            <RotateCcw size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" data-testid="image-zoom-in" onClick={zoomIn} disabled={view.scale >= MAX_IMAGE_ZOOM - 0.01} title={t('wb.preview.zoomIn')} aria-label={t('wb.preview.zoomIn')}>
            <ZoomIn size={13} aria-hidden />
          </button>
          <span className="orca-viewer-stat" data-testid="image-zoom-stat">{isFit ? t('wb.preview.fitLabel') : `${Math.round(view.scale * 100)}%`}</span>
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
