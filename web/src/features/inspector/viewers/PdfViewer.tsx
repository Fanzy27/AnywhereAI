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
 * - Reliable prev/next/direct-input/keyboard page navigation + `pagesinit`-safe `revealTarget` jump (with rect scroll & visible flash)
 * - Zoom/scroll-native per-page `.orca-pdf-marks-layer` overlay for current draft comment & quote marks + pending selection highlight
 * - Deterministic content fingerprint reporting (`onDocumentLoaded`) so marks automatically invalidate on file updates
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronUp, Download, FileWarning, FolderOpen, Loader2, MessageSquare, RotateCcw, Search, X, ZoomIn, ZoomOut } from 'lucide-react'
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
import { createImeGuard, isImeEvent } from '../../../ui/ime'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'
import { fetchSessionFileRange } from './fileLoader'
import {
  bindRangeTransportRequests,
  probePdfRangeSource,
  type PdfRangeEndpointSource,
} from './pdfRangeTransport'
import {
  computePdfContentFingerprint,
  type PdfNormalizedRect,
  type PdfPageMark,
} from '../../chat/pdfAnnotationAnchors'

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
const PROGRAMMATIC_PAGE_LOCK_MS = 480

export interface PdfRangeSource {
  sessionId?: string
  deviceId?: string
  path: string
  size: number
}

export interface PdfRevealTarget {
  page?: number
  rect?: { x: number; y: number; width: number; height: number }
  rects?: readonly PdfNormalizedRect[]
  quote?: string
  seq?: number
}

export interface PdfViewerProps {
  filePath: string
  bytes?: Uint8Array
  rangeSource?: PdfRangeSource
  endpointRangeSource?: PdfRangeEndpointSource
  byteSize?: number
  /** Monotonic refresh counter so explicit Refresh reloads even HTTP-Range PDFs cleanly. */
  reloadVersion?: number
  /** Optional server `etag` or `mtimeMs` hint incorporated into the document content fingerprint. */
  fileVersionHint?: string
  revealTarget?: PdfRevealTarget | null
  /** Valid on-page comment/quote highlight marks (already validated against the current PDF fingerprint). */
  marks?: readonly PdfPageMark[]
  /** Live selection rects kept highlighted on the PDF page while the inline comment card is open. */
  pendingRects?: readonly PdfNormalizedRect[]
  onDocumentLoaded?: (info: { fingerprint: string; numPages: number }) => void
  onMarkClick?: (mark: PdfPageMark) => void
  onRevealConsumed?: (seq: number) => void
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

function resolvePageFromSelectionNode(container: HTMLElement, node: Node | null | undefined): number | undefined {
  if (!node) return undefined
  const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement
  const pageEl = el?.closest<HTMLElement>('[data-page-number]')
  if (!pageEl || !container.contains(pageEl)) return undefined
  const n = Number(pageEl.getAttribute('data-page-number'))
  return Number.isInteger(n) && n >= 1 ? n : undefined
}

export default function PdfViewer({
  filePath,
  bytes,
  rangeSource,
  endpointRangeSource,
  byteSize,
  reloadVersion = 0,
  fileVersionHint,
  revealTarget,
  marks,
  pendingRects,
  onDocumentLoaded,
  onMarkClick,
  onRevealConsumed,
  onSelectionChange,
  onSelectionClear,
  onDownload,
  onRevealInOs,
  revealLabel,
  revealHint,
  findTriggerTick = 0,
}: PdfViewerProps) {
  const t = useT()
  const tRef = useRef(t)
  tRef.current = t
  const rootRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerDivRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const eventBusRef = useRef<EventBus | null>(null)
  const pdfViewerRef = useRef<PdfJsViewer | null>(null)
  const scalePrefRef = useRef<'page-width' | number>('page-width')
  const pagesReadyRef = useRef(false)
  const pagesCountRef = useRef(0)
  const programmaticPageLockRef = useRef<{ page: number; until: number } | null>(null)
  const latestRevealRef = useRef<PdfRevealTarget | null | undefined>(revealTarget)
  latestRevealRef.current = revealTarget
  const lastAppliedRevealRef = useRef<{ seq: number; hasRects: boolean } | null>(null)
  const lastLoadedFilePathRef = useRef<string | null>(null)
  const onDocumentLoadedRef = useRef(onDocumentLoaded)
  onDocumentLoadedRef.current = onDocumentLoaded
  const onRevealConsumedRef = useRef(onRevealConsumed)
  onRevealConsumedRef.current = onRevealConsumed
  const activeFlashSeqRef = useRef<number | null>(null)
  const onSelectionChangeRef = useRef(onSelectionChange)
  onSelectionChangeRef.current = onSelectionChange
  const onSelectionClearRef = useRef(onSelectionClear)
  onSelectionClearRef.current = onSelectionClear
  const pageInputImeRef = useRef(createImeGuard())
  const skipBlurCommitRef = useRef(false)
  const navRafRef = useRef<number | null>(null)
  const flashTimerRef = useRef<number | null>(null)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [scale, setScale] = useState(1)
  const [pageNumber, setPageNumber] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [pagesCount, setPagesCount] = useState(0)
  const [pagesReady, setPagesReady] = useState(false)
  const [docFingerprint, setDocFingerprint] = useState('')
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findMatches, setFindMatches] = useState<{ current: number; total: number }>({ current: 0, total: 0 })
  const [pageLayerNodes, setPageLayerNodes] = useState<Map<number, HTMLDivElement>>(() => new Map())
  const [flashOverlay, setFlashOverlay] = useState<{
    page: number
    rects: readonly PdfNormalizedRect[]
    seq: number
  } | null>(null)

  const filename = useMemo(() => baseName(filePath), [filePath])
  const sizeText = useMemo(() => (byteSize !== undefined && byteSize > 0 ? formatFileBytes(byteSize) : ''), [byteSize])

  // Keep editable page input synchronized with active page number
  useEffect(() => {
    setPageInput(String(pageNumber))
  }, [pageNumber])

  const clearNavTimers = useCallback(() => {
    if (navRafRef.current !== null) {
      window.cancelAnimationFrame(navRafRef.current)
      navRafRef.current = null
    }
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current)
      flashTimerRef.current = null
    }
    if (activeFlashSeqRef.current !== null) {
      const consumedSeq = activeFlashSeqRef.current
      activeFlashSeqRef.current = null
      onRevealConsumedRef.current?.(consumedSeq)
    }
  }, [])

  useEffect(() => clearNavTimers, [clearNavTimers])

  // Ensure a stable `.orca-pdf-marks-layer` overlay host exists inside every rendered `.page[data-page-number]`
  const syncPageMarkLayers = useCallback(() => {
    const viewerDiv = viewerDivRef.current
    if (!viewerDiv) return
    const pageEls = viewerDiv.querySelectorAll<HTMLElement>('.page[data-page-number]')
    if (pageEls.length === 0) return
    const next = new Map<number, HTMLDivElement>()
    for (let i = 0; i < pageEls.length; i++) {
      const pageEl = pageEls[i]!
      const num = Number(pageEl.getAttribute('data-page-number'))
      if (!Number.isInteger(num) || num < 1) continue
      let layer = pageEl.querySelector<HTMLDivElement>(':scope > .orca-pdf-marks-layer')
      if (!layer) {
        layer = document.createElement('div')
        layer.className = 'orca-pdf-marks-layer'
        layer.setAttribute('data-pdf-marks-layer', String(num))
        pageEl.appendChild(layer)
      }
      next.set(num, layer)
    }
    setPageLayerNodes((prev) => {
      if (prev.size === next.size) {
        let same = true
        for (const [k, v] of next) {
          if (prev.get(k) !== v) { same = false; break }
        }
        if (same) return prev
      }
      return next
    })
  }, [])

  // Programmatic page navigation: immune to `pagesinit` race and last-page scroll-clamp snap-back.
  const navigateToPage = useCallback((
    targetPage: number,
    opts?: {
      rect?: { x: number; y: number; width: number; height: number }
      flashRects?: readonly PdfNormalizedRect[]
      flashPage?: boolean
      revealSeq?: number
    },
  ) => {
    const viewer = pdfViewerRef.current
    const container = containerRef.current
    const total = viewer?.pagesCount || pagesCountRef.current
    if (!viewer || !container || total <= 0 || !pagesReadyRef.current) return
    const clamped = Math.min(total, Math.max(1, Math.floor(targetPage)))

    programmaticPageLockRef.current = { page: clamped, until: Date.now() + PROGRAMMATIC_PAGE_LOCK_MS }
    setPageNumber(clamped)

    try {
      viewer.currentPageNumber = clamped
    } catch {
      /* fallback scroll below */
    }

    if (navRafRef.current !== null) window.cancelAnimationFrame(navRafRef.current)
    navRafRef.current = window.requestAnimationFrame(() => {
      navRafRef.current = null
      const pageEl = container.querySelector<HTMLElement>(`.page[data-page-number="${clamped}"]`)
      if (pageEl) {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
        if (opts?.rect && Number.isFinite(opts.rect.y) && pageEl.clientHeight > 0) {
          const desired = pageEl.offsetTop + Math.max(0, Math.min(1, opts.rect.y)) * pageEl.clientHeight - Math.max(36, container.clientHeight * 0.28)
          container.scrollTop = Math.max(0, Math.min(maxScroll, desired))
        } else {
          const desired = Math.max(0, Math.min(maxScroll, pageEl.offsetTop))
          if (Math.abs(container.scrollTop - desired) > 4) {
            container.scrollTop = desired
          }
        }
      }
      try { viewer.update() } catch { /* ignore */ }
      syncPageMarkLayers()
    })

    if ((opts?.flashRects && opts.flashRects.length > 0) || opts?.flashPage) {
      const nextFlashRects = (opts.flashRects ?? []).filter((r) => r.page === clamped)
      const seqForConsume = typeof opts.revealSeq === 'number' && opts.revealSeq > 0 ? opts.revealSeq : null
      activeFlashSeqRef.current = seqForConsume
      setFlashOverlay({ page: clamped, rects: nextFlashRects, seq: Date.now() })
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null
        setFlashOverlay(null)
        if (seqForConsume !== null && activeFlashSeqRef.current === seqForConsume) {
          activeFlashSeqRef.current = null
          onRevealConsumedRef.current?.(seqForConsume)
        }
      }, 1550)
    }
  }, [syncPageMarkLayers])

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

  // Only use `reloadVersion` directly for endpoint-range streams (where `bytes`/`rangeSource` reference does not change on refresh).
  // For Hub `bytes` and `rangeSource`, `useInspector.showFile` swaps `bytes`/`rangeSource` + `fileVersionHint` atomically once fetch/stat resolves,
  // avoiding a wasted mid-refresh reload of stale bytes.
  const endpointReloadKey = endpointRangeSource ? reloadVersion : 0

  useEffect(() => {
    const container = containerRef.current
    const viewerDiv = viewerDivRef.current
    if (!container || !viewerDiv) return
    if (!bytes && !rangeSource && !endpointRangeSource) {
      setLoading(false)
      setError(tRef.current('wb.preview.pdfError'))
      return
    }

    let disposed = false
    pagesReadyRef.current = false
    pagesCountRef.current = 0
    programmaticPageLockRef.current = null
    if (lastLoadedFilePathRef.current !== filePath) {
      lastAppliedRevealRef.current = null
      lastLoadedFilePathRef.current = filePath
    }
    setPagesReady(false)
    setDocFingerprint('')
    setPageLayerNodes(new Map())
    setFlashOverlay(null)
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

    // Genuine user scrolling immediately releases any programmatic page lock
    const releasePageLock = () => {
      programmaticPageLockRef.current = null
    }
    container.addEventListener('wheel', releasePageLock, { passive: true, signal: abortController.signal })
    container.addEventListener('pointerdown', releasePageLock, { passive: true, signal: abortController.signal })
    container.addEventListener('touchstart', releasePageLock, { passive: true, signal: abortController.signal })

    const onScaleChanging = (evt: { scale: number }) => {
      if (disposed) return
      setScale(evt.scale)
      // PDFPageView.reset() detaches custom children on every zoom/refit; re-attach mark portals immediately.
      syncPageMarkLayers()
    }
    const onPageChanging = (evt: { pageNumber: number }) => {
      if (disposed) return
      const lock = programmaticPageLockRef.current
      if (lock && Date.now() < lock.until && evt.pageNumber !== lock.page) {
        return
      }
      setPageNumber(evt.pageNumber)
    }
    const onPagesInit = () => {
      if (disposed) return
      if (scalePrefRef.current === 'page-width') {
        viewer.currentScaleValue = 'page-width'
      } else {
        viewer.currentScale = scalePrefRef.current
      }
      pagesReadyRef.current = true
      pagesCountRef.current = viewer.pagesCount
      setPagesReady(true)
      setPagesCount(viewer.pagesCount)
      syncPageMarkLayers()

      const pendingReveal = latestRevealRef.current
      const pendingSeq = pendingReveal?.seq ?? -1
      const hasRects = Boolean(pendingReveal?.rects?.length || pendingReveal?.rect)
      const prevApplied = lastAppliedRevealRef.current
      const alreadyApplied = prevApplied !== null && pendingSeq !== -1 && prevApplied.seq === pendingSeq && (!hasRects || prevApplied.hasRects)
      if (pendingReveal?.page && viewer.pagesCount > 0 && !alreadyApplied) {
        lastAppliedRevealRef.current = { seq: pendingSeq, hasRects }
        const firstRect = pendingReveal.rect ?? pendingReveal.rects?.[0]
        const shouldFlash = pendingSeq > 0
        navigateToPage(pendingReveal.page, {
          ...(firstRect ? { rect: firstRect } : {}),
          ...(shouldFlash && pendingReveal.rects?.length
            ? { flashRects: pendingReveal.rects, revealSeq: pendingSeq }
            : shouldFlash
              ? { flashPage: true, revealSeq: pendingSeq }
              : {}),
        })
      } else {
        setPageNumber(viewer.currentPageNumber || 1)
      }
    }
    const onPageRendered = () => {
      if (!disposed) syncPageMarkLayers()
    }
    const onFindCount = (evt: { matchesCount?: { current: number; total: number } }) => {
      if (!disposed && evt.matchesCount) {
        setFindMatches({ current: evt.matchesCount.current, total: evt.matchesCount.total })
      }
    }

    eventBus.on('scalechanging', onScaleChanging)
    eventBus.on('pagechanging', onPageChanging)
    eventBus.on('pagesinit', onPagesInit)
    eventBus.on('pagerender', onPageRendered)
    eventBus.on('pagerendered', onPageRendered)
    eventBus.on('textlayerrendered', onPageRendered)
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
      setError(isPassword ? tRef.current('wb.preview.pdfPassword') : tRef.current('wb.preview.pdfError'))
    }

    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null
    let activeTransport: pdfjsLib.PDFDataRangeTransport | null = null

    const startLoad = async () => {
      try {
        let docSource: { data: Uint8Array } | { range: pdfjsLib.PDFDataRangeTransport }
        let resolvedByteSize = byteSize
        if (bytes) {
          docSource = { data: bytes.slice() }
          resolvedByteSize = bytes.byteLength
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
          resolvedByteSize = totalBytes
          activeTransport = createEndpointRangeTransport(endpointRangeSource, totalBytes, fail)
          docSource = { range: activeTransport }
        } else {
          resolvedByteSize = rangeSource!.size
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
        const fingerprint = computePdfContentFingerprint({
          pdfjsFingerprints: (doc as { fingerprints?: readonly (string | null)[] }).fingerprints,
          numPages: doc.numPages,
          bytes,
          byteSize: resolvedByteSize,
          fileVersionHint,
        })
        pagesCountRef.current = doc.numPages
        setDocFingerprint(fingerprint)
        onDocumentLoadedRef.current?.({ fingerprint, numPages: doc.numPages })
        viewer.setDocument(doc)
        linkService.setDocument(doc, null)
        setPagesCount(doc.numPages)
        setLoading(false)
        setError(null)
      } catch (err) {
        fail(err)
      }
    }
    void startLoad()

    return () => {
      disposed = true
      pagesReadyRef.current = false
      abortController.abort()
      ro.disconnect()
      if (refitTimer !== null) clearTimeout(refitTimer)
      clearNavTimers()
      eventBus.off('scalechanging', onScaleChanging)
      eventBus.off('pagechanging', onPageChanging)
      eventBus.off('pagesinit', onPagesInit)
      eventBus.off('pagerender', onPageRendered)
      eventBus.off('pagerendered', onPageRendered)
      eventBus.off('textlayerrendered', onPageRendered)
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
  }, [bytes, rangeSource, endpointRangeSource, filePath, fileVersionHint, endpointReloadKey, syncPageMarkLayers, clearNavTimers, navigateToPage])

  // Apply Selection <-> Reveal jump strictly AFTER `pagesinit` (`pagesReady === true`) so page 1 never clobbers jumps.
  // Also allows a cold-open jump to upgrade from page-level scroll to exact-rect scroll once `onDocumentLoaded` resolves its fingerprint.
  useEffect(() => {
    if (!pagesReady || !revealTarget?.page || pagesCount <= 0) return
    const seq = revealTarget.seq ?? -1
    const hasRects = Boolean(revealTarget.rects?.length || revealTarget.rect)
    const prev = lastAppliedRevealRef.current
    if (prev && seq !== -1 && prev.seq === seq && (!hasRects || prev.hasRects)) return
    lastAppliedRevealRef.current = { seq, hasRects }
    const firstRect = revealTarget.rect ?? revealTarget.rects?.[0]
    const shouldFlash = seq > 0
    navigateToPage(revealTarget.page, {
      ...(firstRect ? { rect: firstRect } : {}),
      ...(shouldFlash && revealTarget.rects?.length
        ? { flashRects: revealTarget.rects, revealSeq: seq }
        : shouldFlash
          ? { flashPage: true, revealSeq: seq }
          : {}),
    })
  }, [pagesReady, revealTarget?.page, revealTarget?.seq, revealTarget?.rect, revealTarget?.rects, pagesCount, navigateToPage])

  // Re-sync mark portal hosts whenever marks or pending rects update
  useEffect(() => {
    if (!pagesReady) return
    if ((marks && marks.length > 0) || (pendingRects && pendingRects.length > 0) || flashOverlay) {
      syncPageMarkLayers()
    }
  }, [pagesReady, marks, pendingRects, flashOverlay, syncPageMarkLayers])

  // Emit text selection events from the PDF text layer with exact `[data-page-number]` attribution.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let pointerDownInContainer = false
    const onMouseDown = () => { pointerDownInContainer = true }
    const handleCapture = () => {
      if (!onSelectionChangeRef.current && !onSelectionClearRef.current) return
      const sel = typeof window !== 'undefined' ? window.getSelection() : null
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        onSelectionClearRef.current?.()
        return
      }
      const text = sel.toString().trim()
      if (!text) {
        onSelectionClearRef.current?.()
        return
      }
      const range = sel.getRangeAt(0)
      const common = range.commonAncestorContainer
      const commonEl = common.nodeType === 1 ? (common as HTMLElement) : common.parentElement
      if (!commonEl || !container.contains(commonEl)) return
      const exactPage = resolvePageFromSelectionNode(container, range.startContainer)
        ?? resolvePageFromSelectionNode(container, range.endContainer)
        ?? pdfViewerRef.current?.currentPageNumber
        ?? 1
      onSelectionChangeRef.current?.({ page: exactPage, text })
    }
    const onWindowMouseUp = () => {
      if (!pointerDownInContainer) return
      pointerDownInContainer = false
      handleCapture()
    }
    const onContainerMouseUp = () => {
      pointerDownInContainer = false
      handleCapture()
    }
    container.addEventListener('mousedown', onMouseDown)
    container.addEventListener('mouseup', onContainerMouseUp)
    window.addEventListener('mouseup', onWindowMouseUp)
    return () => {
      container.removeEventListener('mousedown', onMouseDown)
      container.removeEventListener('mouseup', onContainerMouseUp)
      window.removeEventListener('mouseup', onWindowMouseUp)
    }
  }, [])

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

  const goPage = useCallback((next: number) => {
    if (pagesCount <= 0) return
    navigateToPage(next)
  }, [pagesCount, navigateToPage])

  const commitPageInput = useCallback((rawOverride?: string) => {
    const raw = (rawOverride ?? pageInput).trim().replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    const digits = raw.replace(/[^\d]/g, '')
    const parsed = Number.parseInt(digits, 10)
    if (!Number.isFinite(parsed) || pagesCount <= 0 || !pagesReadyRef.current) {
      setPageInput(String(pageNumber))
      return
    }
    const clamped = Math.min(pagesCount, Math.max(1, parsed))
    setPageInput(String(clamped))
    goPage(clamped)
  }, [pageInput, pagesCount, pageNumber, goPage])

  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      e.stopPropagation()
      openFind()
      return
    }
    const target = e.target as HTMLElement | null
    const tag = target?.tagName?.toLowerCase()
    if (tag === 'input' || tag === 'textarea' || target?.isContentEditable) return
    if (e.metaKey || e.ctrlKey || e.altKey || pagesCount <= 1) return

    if (e.key === 'PageDown' || e.key === 'ArrowRight') {
      if (e.key === 'ArrowRight') {
        const scroller = containerRef.current
        if (scroller && scroller.scrollWidth > scroller.clientWidth + 4) return
      }
      e.preventDefault()
      goPage(pageNumber + 1)
    } else if (e.key === 'PageUp' || e.key === 'ArrowLeft') {
      if (e.key === 'ArrowLeft') {
        const scroller = containerRef.current
        if (scroller && scroller.scrollWidth > scroller.clientWidth + 4) return
      }
      e.preventDefault()
      goPage(pageNumber - 1)
    }
  }, [openFind, pagesCount, pageNumber, goPage])

  const zoomOut = useCallback(() => {
    const cur = pdfViewerRef.current?.currentScale ?? scale
    applyScale(Math.max(MIN_SCALE, cur / SCALE_STEP))
  }, [scale, applyScale])

  const zoomIn = useCallback(() => {
    const cur = pdfViewerRef.current?.currentScale ?? scale
    applyScale(Math.min(MAX_SCALE, cur * SCALE_STEP))
  }, [scale, applyScale])

  const zoomReset = useCallback(() => applyScale('page-width'), [applyScale])

  // Group staged draft marks & pending rects by 1-based page number for O(1) portal rendering
  const marksByPage = useMemo(() => {
    const map = new Map<number, PdfPageMark[]>()
    if (!marks?.length) return map
    for (const m of marks) {
      if (m.status !== 'staged') continue
      const pages = new Set<number>()
      for (const r of m.rects) pages.add(r.page)
      if (pages.size === 0) pages.add(m.page)
      for (const pg of pages) {
        const arr = map.get(pg)
        if (arr) arr.push(m)
        else map.set(pg, [m])
      }
    }
    return map
  }, [marks])

  const pendingByPage = useMemo(() => {
    const map = new Map<number, PdfNormalizedRect[]>()
    if (!pendingRects?.length) return map
    for (const r of pendingRects) {
      const arr = map.get(r.page)
      if (arr) arr.push(r)
      else map.set(r.page, [r])
    }
    return map
  }, [pendingRects])

  const activePortalPages = useMemo(() => {
    const pages = new Set<number>()
    for (const pg of marksByPage.keys()) pages.add(pg)
    for (const pg of pendingByPage.keys()) pages.add(pg)
    if (flashOverlay) pages.add(flashOverlay.page)
    return [...pages]
  }, [marksByPage, pendingByPage, flashOverlay])

  return (
    <div
      ref={rootRef}
      className="orca-pdf-shell"
      data-preview="pdf"
      data-pdf-fingerprint={docFingerprint || undefined}
      data-pdf-page={pageNumber}
      data-pdf-pages={pagesCount}
      onKeyDown={onKeyDown}
    >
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

        {/* Zoom- & scroll-native per-page portals for comment/quote marks, pending selection & jump flash */}
        {activePortalPages.map((pg) => {
          const hostEl = pageLayerNodes.get(pg)
          if (!hostEl || !hostEl.isConnected) return null
          const pageMarks = marksByPage.get(pg) ?? []
          const pagePending = pendingByPage.get(pg) ?? []
          const pageFlash = flashOverlay && flashOverlay.page === pg ? flashOverlay : null
          return createPortal(
            <>
              {pageMarks.map((mark) => {
                const rectsOnPage = mark.rects.filter((r) => r.page === pg)
                const firstRect = rectsOnPage[0]
                const showPill = mark.kind === 'comment' && mark.page === pg && firstRect
                return (
                  <div key={`${mark.status}-${mark.kind}-${mark.id}`} className="orca-pdf-mark-group">
                    {rectsOnPage.map((r, idx) => (
                      <div
                        key={idx}
                        className={`orca-pdf-mark-rect is-${mark.kind} is-${mark.status}`}
                        data-testid={`pdf-mark-rect-${mark.status}-${mark.kind}`}
                        style={{
                          left: `${r.x * 100}%`,
                          top: `${r.y * 100}%`,
                          width: `${r.width * 100}%`,
                          height: `${r.height * 100}%`,
                        }}
                      />
                    ))}
                    {showPill && firstRect && (
                      <button
                        type="button"
                        className="orca-pdf-mark-pill is-staged"
                        data-testid="inspector-staged-anchor-pill"
                        style={{ top: `${Math.max(0.5, Math.min(94, firstRect.y * 100))}%` }}
                        title={mark.tooltip}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation()
                          onMarkClick?.(mark)
                        }}
                      >
                        <MessageSquare size={10.5} strokeWidth={2} aria-hidden />
                        <span>{mark.count ?? 1}</span>
                      </button>
                    )}
                  </div>
                )
              })}

              {pagePending.map((r, idx) => (
                <div
                  key={`pending-${idx}`}
                  className="orca-pdf-pending-rect"
                  data-testid="pdf-pending-highlight-rect"
                  style={{
                    left: `${r.x * 100}%`,
                    top: `${r.y * 100}%`,
                    width: `${r.width * 100}%`,
                    height: `${r.height * 100}%`,
                  }}
                />
              ))}

              {pageFlash && (
                pageFlash.rects.length > 0 ? (
                  pageFlash.rects.map((r, idx) => (
                    <div
                      key={`flash-${pageFlash.seq}-${idx}`}
                      className="orca-pdf-jump-flash-rect"
                      data-testid="pdf-jump-flash-rect"
                      style={{
                        left: `${Math.max(0, r.x * 100 - 0.5)}%`,
                        top: `${Math.max(0, r.y * 100 - 0.3)}%`,
                        width: `${Math.min(100, r.width * 100 + 1)}%`,
                        height: `${Math.min(100, r.height * 100 + 0.6)}%`,
                      }}
                    />
                  ))
                ) : (
                  <div
                    key={`flash-page-${pageFlash.seq}`}
                    className="orca-pdf-jump-flash-page"
                    data-testid="pdf-jump-flash-page"
                  />
                )
              )}
            </>,
            hostEl,
            `pdf-marks-page-${pg}`,
          )
        })}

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
            <button
              type="button"
              className="orca-icon-btn"
              data-testid="pdf-prev-page"
              onClick={() => goPage(pageNumber - 1)}
              disabled={!pagesReady || pageNumber <= 1}
              title={t('wb.preview.prevPage')}
              aria-label={t('wb.preview.prevPage')}
            >
              <ChevronUp size={13} aria-hidden />
            </button>
            <span className="orca-pdf-page-jump">
              <input
                type="text"
                inputMode="numeric"
                className="orca-pdf-page-input"
                data-testid="pdf-page-input"
                aria-label={`${pageNumber} / ${pagesCount}`}
                disabled={!pagesReady}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value.slice(0, 8))}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => {
                  if (skipBlurCommitRef.current) {
                    skipBlurCommitRef.current = false
                    return
                  }
                  commitPageInput()
                }}
                onCompositionStart={(e) => pageInputImeRef.current.onCompositionStart(e.currentTarget)}
                onCompositionEnd={() => pageInputImeRef.current.onCompositionEnd()}
                onKeyDown={(e) => {
                  if (isImeEvent(e) || pageInputImeRef.current.shouldIgnore(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    skipBlurCommitRef.current = true
                    commitPageInput(e.currentTarget.value)
                    e.currentTarget.blur()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    skipBlurCommitRef.current = true
                    setPageInput(String(pageNumber))
                    e.currentTarget.blur()
                  }
                }}
              />
              <span className="orca-viewer-stat">/ {pagesCount}</span>
            </span>
            <button
              type="button"
              className="orca-icon-btn"
              data-testid="pdf-next-page"
              onClick={() => goPage(pageNumber + 1)}
              disabled={!pagesReady || pageNumber >= pagesCount}
              title={t('wb.preview.nextPage')}
              aria-label={t('wb.preview.nextPage')}
            >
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
