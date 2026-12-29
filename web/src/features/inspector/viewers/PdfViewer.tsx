/**
 * Orca PDF Viewer for the Right Sidebar (lazy-loaded).
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/pdf/PdfViewer.tsx`, `pdf-document-loader.ts`,
 * `pdf-viewer-session.ts`, `pdf-orca-media-range-transport.ts`, and `PdfFind.tsx`.
 *
 * Features:
 * - Multi-page continuous rendering via `pdfjs-dist` with local bundled worker + offline CMap/standard fonts (CJK/LaTeX)
 * - Direct byte loading for small PDFs (<= 2 MiB) and authenticated HTTP Range transport for large PDFs (up to 50 MiB)
 * - Auto fit-to-width on open and on sidebar resize (`ResizeObserver`), Ctrl/Cmd+Wheel pinch zoom, zoom controls
 * - Page indicator + prev/next page navigation, Find-in-PDF bar (`Cmd/Ctrl+F` inside viewer), Download button
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Download, FileWarning, FolderOpen, Loader2, RotateCcw, Search, X, ZoomIn, ZoomOut } from 'lucide-react'
import * as pdfjsLib from 'pdfjs-dist'
import {
  EventBus,
  PDFFindController,
  PDFLinkService,
  PDFViewer as PdfJsViewer,
} from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import { useT } from '../../../lib/i18n'
import { hasOpenFloatingMenu } from '../../../lib/fullscreen'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'
import { fetchSessionFileRange } from './fileLoader'
import {
  bindRangeTransportRequests,
  probePdfRangeSource,
  type PdfRangeEndpointSource,
} from './pdfRangeTransport'

function resolvePdfAssetBase(): string {
  if (typeof document !== 'undefined' && document.baseURI) return document.baseURI
  if (typeof window !== 'undefined' && window.location?.href) return window.location.href
  return 'http://localhost/'
}

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', resolvePdfAssetBase()).href

const MIN_SCALE = 0.25
const MAX_SCALE = 5
const SCALE_STEP = 1.25
const RANGE_CHUNK_BYTES = 393_216
const PAGE_WIDTH_REFIT_SETTLE_MS = 140

export interface PdfRangeSource {
  sessionId?: string
  deviceId?: string
  path: string
  size: number
}

export interface PdfRevealTarget {
  page?: number
  rect?: { x: number; y: number; width: number; height: number }
  seq?: number
}

export interface PdfViewerProps {
  filePath: string
  bytes?: Uint8Array
  rangeSource?: PdfRangeSource
  endpointRangeSource?: PdfRangeEndpointSource
  byteSize?: number
  revealTarget?: PdfRevealTarget | null
  onSelectionChange?: (selection: { page: number; text: string }) => void
  onSelectionClear?: () => void
  onDownload?: () => void
  onRevealInOs?: () => void
  revealLabel?: string
  revealHint?: string
  /** Incrementing external signal (e.g. from preview `⋮` menu "Search") to open & focus Find-in-PDF. */
  findTriggerTick?: number
}

function createEndpointRangeTransport(
  source: PdfRangeEndpointSource,
  totalLength: number,
  onFailure: (error: unknown) => void,
): pdfjsLib.PDFDataRangeTransport {
  let bound: { requestDataRange(begin: number, end: number): void; abort(): void } | null = null
  class EndpointRangeTransport extends pdfjsLib.PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number): void {
      bound?.requestDataRange(begin, end)
    }
    override abort(): void {
      bound?.abort()
    }
  }
  const transport = new EndpointRangeTransport(totalLength, null)
  bound = bindRangeTransportRequests(transport, source, { onError: onFailure })
  return transport
}

function createHubRangeTransport(
  source: PdfRangeSource,
  onFailure: (error: unknown) => void,
): pdfjsLib.PDFDataRangeTransport {
  let aborted = false
  const abortController = new AbortController()
  const target = source.deviceId
    ? { kind: 'device' as const, deviceId: source.deviceId }
    : (source.sessionId ?? '')
  class HubRangeTransport extends pdfjsLib.PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number): void {
      void fetchSessionFileRange(target, source.path, begin, end, abortController.signal)
        .then((chunk) => {
          if (!aborted) this.onDataRange(begin, chunk)
        })
        .catch((err) => {
          if (!aborted) onFailure(err)
        })
    }
    override abort(): void {
      aborted = true
      abortController.abort()
    }
  }
  return new HubRangeTransport(source.size, null)
}

function buildDocumentOptions(
  source: { data: Uint8Array } | { range: pdfjsLib.PDFDataRangeTransport },
) {
  const base = typeof document !== 'undefined' ? document.baseURI : window.location.href
  return {
    ...source,
    ...('range' in source ? { rangeChunkSize: RANGE_CHUNK_BYTES } : {}),
    cMapUrl: new URL('pdfjs/cmaps/', base).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('pdfjs/standard_fonts/', base).href,
    wasmUrl: new URL('pdfjs/wasm/', base).href,
  }
}

export default function PdfViewer({
  filePath,
  bytes,
  rangeSource,
  endpointRangeSource,
  byteSize,
  revealTarget,
  onSelectionChange,
  onSelectionClear,
  onDownload,
  onRevealInOs,
  revealLabel,
  revealHint,
  findTriggerTick = 0,
}: PdfViewerProps) {
  const t = useT()
  const rootRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerDivRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const eventBusRef = useRef<EventBus | null>(null)
  const pdfViewerRef = useRef<PdfJsViewer | null>(null)
  const scalePrefRef = useRef<'page-width' | number>('page-width')

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [scale, setScale] = useState(1)
  const [pageNumber, setPageNumber] = useState(1)
  const [pagesCount, setPagesCount] = useState(0)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findMatches, setFindMatches] = useState<{ current: number; total: number }>({ current: 0, total: 0 })

  const filename = useMemo(() => baseName(filePath), [filePath])
  const sizeText = useMemo(() => (byteSize !== undefined && byteSize > 0 ? formatFileBytes(byteSize) : ''), [byteSize])

  const applyScale = useCallback((pref: 'page-width' | number) => {
    const viewer = pdfViewerRef.current
    if (!viewer) return
    scalePrefRef.current = pref
    if (pref === 'page-width') {
      viewer.currentScaleValue = 'page-width'
    } else {
      viewer.currentScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pref))
    }
  }, [])

  useEffect(() => {
    const container = containerRef.current
    const viewerDiv = viewerDivRef.current
    if (!container || !viewerDiv) return
    if (!bytes && !rangeSource && !endpointRangeSource) {
      setLoading(false)
      setError(t('wb.preview.pdfError'))
      return
    }

    let disposed = false
    setLoading(true)
    setError(null)
    setPageNumber(1)
    setPagesCount(0)
    setFindOpen(false)
    setFindQuery('')
    setFindMatches({ current: 0, total: 0 })
    scalePrefRef.current = 'page-width'

    const eventBus = new EventBus()
    const linkService = new PDFLinkService({ eventBus })
    const findController = new PDFFindController({ linkService, eventBus })
    const abortController = new AbortController()

    const viewer = new PdfJsViewer({
      container,
      viewer: viewerDiv,
      eventBus,
      linkService,
      findController,
      textLayerMode: 1,
      removePageBorders: true,
    })
    linkService.setViewer(viewer)

    eventBusRef.current = eventBus
    pdfViewerRef.current = viewer

    const onScaleChanging = (evt: { scale: number }) => {
      if (!disposed) setScale(evt.scale)
    }
    const onPageChanging = (evt: { pageNumber: number }) => {
      if (!disposed) setPageNumber(evt.pageNumber)
    }
    const onPagesInit = () => {
      if (disposed) return
      if (scalePrefRef.current === 'page-width') {
        viewer.currentScaleValue = 'page-width'
      } else {
        viewer.currentScale = scalePrefRef.current
      }
      setPagesCount(viewer.pagesCount)
      setPageNumber(viewer.currentPageNumber || 1)
    }
    const onFindCount = (evt: { matchesCount?: { current: number; total: number } }) => {
      if (!disposed && evt.matchesCount) {
        setFindMatches({ current: evt.matchesCount.current, total: evt.matchesCount.total })
      }
    }

    eventBus.on('scalechanging', onScaleChanging)
    eventBus.on('pagechanging', onPageChanging)
    eventBus.on('pagesinit', onPagesInit)
    eventBus.on('updatefindmatchescount', onFindCount)
    eventBus.on('updatefindcontrolstate', onFindCount)

    // Pinch / Ctrl+Wheel zoom (adapted from Orca pdf-viewer-session.ts).
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, viewer.currentScale * factor))
      scalePrefRef.current = next
      viewer.currentScale = next
    }
    container.addEventListener('wheel', onWheel, { passive: false, signal: abortController.signal })

    // Refit page-width on sidebar resize / expand.
    let refitTimer: ReturnType<typeof setTimeout> | null = null
    const ro = new ResizeObserver(() => {
      if (refitTimer !== null) clearTimeout(refitTimer)
      refitTimer = setTimeout(() => {
        refitTimer = null
        if (!disposed && container.clientWidth > 0 && viewer.pagesCount > 0 && scalePrefRef.current === 'page-width') {
          viewer.currentScaleValue = 'page-width'
        }
      }, PAGE_WIDTH_REFIT_SETTLE_MS)
    })
    ro.observe(container, { box: 'border-box' })

    const fail = (err: unknown) => {
      if (disposed) return
      setLoading(false)
      const isPassword = err instanceof Error && err.name === 'PasswordException'
      setError(isPassword ? t('wb.preview.pdfPassword') : t('wb.preview.pdfError'))
    }

    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null
    let activeTransport: pdfjsLib.PDFDataRangeTransport | null = null

    const startLoad = async () => {
      try {
        let docSource: { data: Uint8Array } | { range: pdfjsLib.PDFDataRangeTransport }
        if (bytes) {
          docSource = { data: bytes.slice() }
        } else if (endpointRangeSource) {
          let totalBytes = endpointRangeSource.size
          if (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes <= 0) {
            const probed = await probePdfRangeSource(endpointRangeSource, { signal: abortController.signal })
            if (disposed) return
            totalBytes = probed.totalBytes
          }
          if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
            throw new Error('Unable to determine PDF byte length for range streaming')
          }
          activeTransport = createEndpointRangeTransport(endpointRangeSource, totalBytes, fail)
          docSource = { range: activeTransport }
        } else {
          activeTransport = createHubRangeTransport(rangeSource!, fail)
          docSource = { range: activeTransport }
        }
        if (disposed) {
          try { activeTransport?.abort() } catch { /* ignore */ }
          return
        }
        loadingTask = pdfjsLib.getDocument(buildDocumentOptions(docSource))
        const doc = await loadingTask.promise
        if (disposed) return
        viewer.setDocument(doc)
        linkService.setDocument(doc, null)
        setPagesCount(doc.numPages)
        setPageNumber(1)
        setLoading(false)
        setError(null)
      } catch (err) {
        fail(err)
      }
    }
    void startLoad()

    return () => {
      disposed = true
      abortController.abort()
      ro.disconnect()
      if (refitTimer !== null) clearTimeout(refitTimer)
      eventBus.off('scalechanging', onScaleChanging)
      eventBus.off('pagechanging', onPageChanging)
      eventBus.off('pagesinit', onPagesInit)
      eventBus.off('updatefindmatchescount', onFindCount)
      eventBus.off('updatefindcontrolstate', onFindCount)
      eventBusRef.current = null
      pdfViewerRef.current = null
      try { activeTransport?.abort() } catch { /* ignore */ }
      try { viewer.cleanup() } catch { /* ignore */ }
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {})
      }
      viewerDiv.replaceChildren()
    }
  }, [bytes, rangeSource, endpointRangeSource, filePath, t])

  // Apply Selection <-> Reveal jump to target page when `revealTarget` changes.
  useEffect(() => {
    if (!revealTarget?.page || pagesCount <= 0) return
    const viewer = pdfViewerRef.current
    if (!viewer) return
    const clamped = Math.min(pagesCount, Math.max(1, Math.floor(revealTarget.page)))
    viewer.currentPageNumber = clamped
  }, [revealTarget?.page, revealTarget?.seq, pagesCount])

  // Emit text selection events from the PDF text layer to the `Selection <-> Reveal` bus.
  useEffect(() => {
    if (!onSelectionChange && !onSelectionClear) return
    const container = containerRef.current
    if (!container) return
    const onMouseUp = () => {
      const sel = typeof window !== 'undefined' ? window.getSelection() : null
      const text = sel?.toString().trim() ?? ''
      if (!text) {
        onSelectionClear?.()
        return
      }
      const anchor = sel?.anchorNode
      if (anchor && !container.contains(anchor)) return
      onSelectionChange?.({ page: pdfViewerRef.current?.currentPageNumber || pageNumber || 1, text })
    }
    container.addEventListener('mouseup', onMouseUp)
    return () => container.removeEventListener('mouseup', onMouseUp)
  }, [onSelectionChange, onSelectionClear, pageNumber])

  // Dispatch search query changes to pdf.js findController.
  useEffect(() => {
    const eventBus = eventBusRef.current
    if (!eventBus || !findOpen) return
    const q = findQuery.trim()
    if (!q) {
      eventBus.dispatch('findbarclose', { source: null })
      setFindMatches({ current: 0, total: 0 })
      return
    }
    eventBus.dispatch('find', {
      source: null,
      type: '',
      query: q,
      highlightAll: true,
      caseSensitive: false,
      entireWord: false,
      findPrevious: false,
    })
  }, [findOpen, findQuery])

  const closeFind = useCallback(() => {
    eventBusRef.current?.dispatch('findbarclose', { source: null })
    setFindOpen(false)
    setFindMatches({ current: 0, total: 0 })
  }, [])

  const stepFind = useCallback((previous: boolean) => {
    const q = findQuery.trim()
    if (!q || !eventBusRef.current) return
    eventBusRef.current.dispatch('find', {
      source: null,
      type: 'again',
      query: q,
      highlightAll: true,
      caseSensitive: false,
      entireWord: false,
      findPrevious: previous,
    })
  }, [findQuery])

  const openFind = useCallback(() => {
    setFindOpen(true)
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [])

  const lastFindTriggerRef = useRef(findTriggerTick)
  useEffect(() => {
    if (findTriggerTick > lastFindTriggerRef.current) {
      lastFindTriggerRef.current = findTriggerTick
      openFind()
    }
  }, [findTriggerTick, openFind])

  // Capture-phase Escape dismissal for Find-in-PDF so Escape closes the find bar cleanly without
  // leaking through to fullscreen exit or an outer <Overlay> (e.g. PhoneFilesDrawer), while still
  // yielding when a floating popover menu (like `⋮`) is open on top.
  useEffect(() => {
    if (!findOpen) return
    const onEscape = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return
      if (hasOpenFloatingMenu()) return
      ev.preventDefault()
      ev.stopPropagation()
      ev.stopImmediatePropagation()
      closeFind()
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [findOpen, closeFind])

  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      e.stopPropagation()
      openFind()
    }
  }, [openFind])

  const zoomOut = useCallback(() => {
    const cur = pdfViewerRef.current?.currentScale ?? scale
    applyScale(Math.max(MIN_SCALE, cur / SCALE_STEP))
  }, [scale, applyScale])

  const zoomIn = useCallback(() => {
    const cur = pdfViewerRef.current?.currentScale ?? scale
    applyScale(Math.min(MAX_SCALE, cur * SCALE_STEP))
  }, [scale, applyScale])

  const zoomReset = useCallback(() => applyScale('page-width'), [applyScale])

  const goPage = useCallback((next: number) => {
    const viewer = pdfViewerRef.current
    if (!viewer || pagesCount <= 0) return
    const clamped = Math.min(pagesCount, Math.max(1, next))
    viewer.currentPageNumber = clamped
  }, [pagesCount])

  return (
    <div ref={rootRef} className="orca-pdf-shell" data-preview="pdf" onKeyDown={onKeyDown}>
      <div className="orca-pdf-stage">
        {findOpen && (
          <div className="orca-pdf-find" role="search">
            <input
              ref={findInputRef}
              type="text"
              className="orca-pdf-find-input"
              value={findQuery}
              placeholder={t('wb.preview.pdfFindPlaceholder')}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  e.stopPropagation()
                  stepFind(e.shiftKey)
                }
              }}
            />
            {findQuery.trim() && (
              <span className="orca-pdf-find-count">
                {findMatches.total > 0 ? `${findMatches.current}/${findMatches.total}` : '0'}
              </span>
            )}
            <button type="button" className="orca-icon-btn" title={t('wb.preview.pdfFindPrev')} aria-label={t('wb.preview.pdfFindPrev')} onClick={() => stepFind(true)}>
              <ChevronUp size={13} aria-hidden />
            </button>
            <button type="button" className="orca-icon-btn" title={t('wb.preview.pdfFindNext')} aria-label={t('wb.preview.pdfFindNext')} onClick={() => stepFind(false)}>
              <ChevronDown size={13} aria-hidden />
            </button>
            <button type="button" className="orca-icon-btn" title={t('wb.preview.close')} aria-label={t('wb.preview.close')} onClick={closeFind}>
              <X size={13} aria-hidden />
            </button>
          </div>
        )}

        {/* Isolate pdf.js viewer DOM styling while filling stage */}
        <div className="orca-pdf-scroller" ref={containerRef} tabIndex={0}>
          <div ref={viewerDivRef} className="pdfViewer" />
        </div>

        {loading && !error && (
          <div className="orca-pdf-overlay">
            <Loader2 size={18} className="cx-spin" aria-hidden />
            <span>{t('insp.files.loading')}</span>
          </div>
        )}

        {error && (
          <div className="orca-pdf-overlay is-error" role="alert">
            <FileWarning size={24} strokeWidth={1.6} aria-hidden />
            <p>{error}</p>
            <span className="orca-viewer-sub">{filename}</span>
            {onDownload && (
              <button type="button" className="orca-viewer-btn" onClick={onDownload}>
                <Download size={13} aria-hidden />
                <span>{t('wb.preview.download')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <div className="orca-viewer-bar">
        <div className="orca-viewer-group">
          <button type="button" className="orca-icon-btn" onClick={zoomOut} disabled={scale <= MIN_SCALE} title={t('wb.preview.zoomOut')} aria-label={t('wb.preview.zoomOut')}>
            <ZoomOut size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" onClick={zoomReset} title={t('wb.preview.fitWidth')} aria-label={t('wb.preview.fitWidth')}>
            <RotateCcw size={13} aria-hidden />
          </button>
          <button type="button" className="orca-icon-btn" onClick={zoomIn} disabled={scale >= MAX_SCALE} title={t('wb.preview.zoomIn')} aria-label={t('wb.preview.zoomIn')}>
            <ZoomIn size={13} aria-hidden />
          </button>
          <span className="orca-viewer-stat">{Math.round(scale * 100)}%</span>
        </div>

        {pagesCount > 0 && (
          <div className="orca-viewer-group">
            <button type="button" className="orca-icon-btn" onClick={() => goPage(pageNumber - 1)} disabled={pageNumber <= 1} title={t('wb.preview.prevPage')} aria-label={t('wb.preview.prevPage')}>
              <ChevronUp size={13} aria-hidden />
            </button>
            <span className="orca-viewer-stat">{pageNumber} / {pagesCount}</span>
            <button type="button" className="orca-icon-btn" onClick={() => goPage(pageNumber + 1)} disabled={pageNumber >= pagesCount} title={t('wb.preview.nextPage')} aria-label={t('wb.preview.nextPage')}>
              <ChevronDown size={13} aria-hidden />
            </button>
          </div>
        )}

        <div className="orca-viewer-spacer" />

        {sizeText && <span className="orca-viewer-stat">{sizeText}</span>}
        <button type="button" className="orca-icon-btn" onClick={openFind} title={t('wb.preview.pdfFind')} aria-label={t('wb.preview.pdfFind')}>
          <Search size={13} aria-hidden />
        </button>
        {onRevealInOs && (
          <button
            type="button"
            className="orca-icon-btn"
            data-testid="pdf-reveal-btn"
            onClick={onRevealInOs}
            title={revealHint || revealLabel || t('wb.reveal.macos')}
            aria-label={revealLabel || t('wb.reveal.macos')}
          >
            <FolderOpen size={13} aria-hidden />
          </button>
        )}
        {onDownload && (
          <button type="button" className="orca-icon-btn" onClick={onDownload} title={t('wb.preview.download')} aria-label={t('wb.preview.download')}>
            <Download size={13} aria-hidden />
          </button>
        )}
      </div>
    </div>
  )
}
