/**
 * AnywhereAI Literature Management Workbench (`community.literature` v2.0.0).
 *
 * Implements the user-approved Style 3 (`暖纸陶土`) lightweight Zotero workspace:
 *  - Left high-contrast folder tree (`全部文献`, `未读`, `收藏`, custom folders)
 *  - Center paper list (single-click inspects & enables right-sidebar chat; double-click opens PDF Reader;
 *    Zotero-style expandable child documents stored as first-class docs in `anywhere.docs`;
 *    hover multi-select checkboxes + floating batch compare/BibTeX bar)
 *  - Persistent Right Sidebar (`论文概览` / `文档与标注` / `会话`) with 42px floating circles
 *    (or switchable top-right segmented tabs)
 *  - 100% Vault-backed storage: raw paper items hidden in `literature/_items/<id>` (`audience: agent`),
 *    PDFs stored in `literature/_assets/<id>.pdf`, dedicated paper docs in `knowledge/papers/<slug>`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import {
  Bookmark,
  BookOpen,
  Folder,
  Library,
  Plus,
  Search,
  X,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { usePluginEnabled } from '../../kernel/uiRegistry'
import { getHub, isDemoMode, useHub } from '../../lib/api/hub'
import { deleteVaultDocAsset, uploadVaultPdfAsset } from '../../lib/api/docAssets'
import { copyText } from '../../lib/clipboard'
import { docSync } from '../live/docSync'
import {
  callPluginAiAssist,
  callPluginApi,
  fetchPlugins,
  onPluginMutated,
  updatePluginConfig,
} from '../../lib/api/plugins'
import { formatCitation, slugifyPaperId } from './bibtex'
import {
  allocateUniquePaperDocPath,
  buildBlankPaperDoc,
  buildGroundedLiteratureReply,
  buildInitialSeedDocs,
  buildLiteratureAssistPrompts,
  buildPaperDocTemplate,
  extractCitationsFromReply,
  LIT_FOLDERS_DOC_PATH,
  paperAssetVaultPath,
  paperItemVaultPath,
  readLiteratureVaultState,
  serializeFoldersDoc,
  serializePaperItemDoc,
} from './vaultStore'
import { LiteraturePdfPane } from './LiteraturePdfPane'
import { LiteratureRightSidebar } from './LiteratureRightSidebar'
import { LiteratureTreeTable } from './LiteratureTreeTable'
import {
  LiteratureImportModal,
  LiteratureNewDocModal,
  LiteratureNewFolderModal,
} from './LiteratureModals'
import {
  clampLeftSidebarWidth,
  clampRightSidebarWidth,
  computeLeftSidebarBounds,
  computeRightSidebarBounds,
  DEFAULT_LITERATURE_SORT,
  LIT_LEFT_DEFAULT_W,
  LIT_LEFT_MAX_W,
  LIT_LEFT_MIN_W,
  LIT_LEFT_STORAGE_KEY,
  LIT_RIGHT_DEFAULT_W,
  LIT_RIGHT_MAX_CAP_W,
  LIT_RIGHT_MIN_W,
  LIT_RIGHT_STORAGE_KEY,
  nextLiteratureSort,
  noteRowKey,
  paperRowKey,
  pdfRowKey,
  readPersistedWidth,
  shouldUseCompactFolderBar,
  sortLiteraturePapers,
  writePersistedWidth,
  type LiteratureSortKey,
  type LiteratureSortState,
} from './paneLayout'
import type {
  AnnotationColor,
  AnnotationKind,
  CitationStyle,
  DedicatedPaperDoc,
  LiteratureChatScope,
  LiteratureImportCandidate,
  LiteraturePaper,
  LiteratureSideMode,
  LiteratureSwitcherPosition,
  LiteratureViewMode,
  PaperAnnotation,
  PaperChatMessage,
} from './types'
import './literature.css'

const SWITCHER_STORAGE_KEY = 'aa.lit.switcherPos'

function readLocalSwitcherPos(): LiteratureSwitcherPosition {
  try {
    return localStorage.getItem(SWITCHER_STORAGE_KEY) === 'top' ? 'top' : 'circles'
  } catch {
    return 'circles'
  }
}

export interface LiteratureWorkbenchProps {
  go: PageProps['go']
  /** Optional deep-linked paper id from `#/p/lit/library/<paperId>` (e.g. Docs backlink bar or `paper://` link). */
  initialPaperId?: string
  /** Optional 1-indexed page number from `#/p/lit/library/<paperId>?page=<n>` (`paper://<id>#p=<n>`). */
  initialPage?: number
}

export function LiteratureWorkbench({ go, initialPaperId, initialPage }: LiteratureWorkbenchProps) {
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const isPhone = bp === 'phone'
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const hub = useHub()
  const docsHydrated = useSyncExternalStore(
    docSync.subscribe,
    () => docSync.state.hydrated,
    () => true,
  )
  const { documentBodies, putDocumentBody, toast } = useStore()

  // Derive papers, folders, and dedicated paper docs directly from the Vault `documentBodies`
  const vaultState = useMemo(() => readLiteratureVaultState(documentBodies), [documentBodies])

  // Only auto-seed starter demo papers in explicit offline `?aa-demo` mode.
  // Real Hub / production users always start with a clean empty library (never auto-populating fake papers or notes).
  const seededNamespaceRef = useRef<string | null>(null)
  const hubNamespace = hub ? `${hub.url}\0${hub.token}` : 'demo'
  useEffect(() => {
    if (!docsEnabled) return
    if (hub || !isDemoMode()) return
    if (vaultState.seeded) {
      seededNamespaceRef.current = hubNamespace
      return
    }
    if (seededNamespaceRef.current === hubNamespace) return
    seededNamespaceRef.current = hubNamespace
    const seedDocs = buildInitialSeedDocs(lang)
    for (const d of seedDocs) {
      putDocumentBody(d.path, d.body)
    }
  }, [docsEnabled, hub, hubNamespace, vaultState.seeded, lang, putDocumentBody])

  const { papers, folders, paperDocs } = vaultState
  const defaultFallbackFolder = lang === 'en' ? 'General' : '未分类'

  const [litView, setLitView] = useState<LiteratureViewMode>('library')
  const [phonePane, setPhonePane] = useState<'list' | 'sidebar' | 'reader'>('list')
  const [filter, setFilter] = useState<{ kind: 'all' | 'unread' | 'starred' | 'folder'; value: string }>({
    kind: 'all',
    value: '',
  })
  const [search, setSearch] = useState('')
  const [sortState, setSortState] = useState<LiteratureSortState>(DEFAULT_LITERATURE_SORT)
  const [selectedId, setSelectedId] = useState<string>(() => vaultState.papers[0]?.id ?? '')
  const [selectedRowKey, setSelectedRowKey] = useState<string>(() => (vaultState.papers[0] ? paperRowKey(vaultState.papers[0].id) : ''))
  const [expandedPapers, setExpandedPapers] = useState<Record<string, boolean>>(() => (
    vaultState.papers[0] ? { [vaultState.papers[0].id]: true } : {}
  ))
  const [checkedIds, setCheckedIds] = useState<string[]>([])
  const [activePaperDocPath, setActivePaperDocPath] = useState<string | null>(null)
  const [focusNoteEditorSeq, setFocusNoteEditorSeq] = useState(0)

  // Resizable Left Folder Tree & Right Sidebar widths (persisted to localStorage with safe bounds)
  const pageRef = useRef<HTMLDivElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280,
  )
  const [sheetWidth, setSheetWidth] = useState<number>(0)
  const [preferredRightW, setPreferredRightW] = useState<number>(() =>
    readPersistedWidth(LIT_RIGHT_STORAGE_KEY, LIT_RIGHT_DEFAULT_W, LIT_RIGHT_MIN_W, LIT_RIGHT_MAX_CAP_W),
  )
  const [preferredLeftW, setPreferredLeftW] = useState<number>(() =>
    readPersistedWidth(LIT_LEFT_STORAGE_KEY, LIT_LEFT_DEFAULT_W, LIT_LEFT_MIN_W, LIT_LEFT_MAX_W),
  )
  const [resizingPane, setResizingPane] = useState<'left' | 'right' | null>(null)

  const rightBounds = useMemo(
    () => computeRightSidebarBounds({ sheetWidth, viewportWidth }),
    [sheetWidth, viewportWidth],
  )
  const effectiveRightW = useMemo(
    () => clampRightSidebarWidth(preferredRightW, { sheetWidth, viewportWidth }),
    [preferredRightW, sheetWidth, viewportWidth],
  )
  const leftBounds = useMemo(
    () => computeLeftSidebarBounds(viewportWidth),
    [viewportWidth],
  )
  const effectiveLeftW = useMemo(
    () => clampLeftSidebarWidth(preferredLeftW, viewportWidth),
    [preferredLeftW, viewportWidth],
  )
  const useCompactFolders = shouldUseCompactFolderBar(viewportWidth, isPhone)

  const effectiveRightWRef = useRef(effectiveRightW)
  effectiveRightWRef.current = effectiveRightW
  const effectiveLeftWRef = useRef(effectiveLeftW)
  effectiveLeftWRef.current = effectiveLeftW

  // Track live `.lit-sheet` and viewport geometry so sidebar width clamps non-destructively on window resize
  useEffect(() => {
    if (typeof window === 'undefined') return
    const syncGeometry = () => {
      if (Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
        setViewportWidth(window.innerWidth)
      }
      const sw = sheetRef.current?.getBoundingClientRect().width ?? 0
      if (sw > 0) setSheetWidth(Math.round(sw))
    }
    syncGeometry()
    window.addEventListener('resize', syncGeometry)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && sheetRef.current) {
      ro = new ResizeObserver(syncGeometry)
      ro.observe(sheetRef.current)
    }
    return () => {
      window.removeEventListener('resize', syncGeometry)
      ro?.disconnect()
    }
  }, [isPhone, useCompactFolders])

  const startRightResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isPhone) return
    e.preventDefault()
    const handle = e.currentTarget
    const sheetEl = sheetRef.current
    const rightEl = sheetEl?.querySelector<HTMLElement>('.lit-right')
    const renderedW = rightEl?.getBoundingClientRect().width ?? 0
    const startX = e.clientX
    const baseW = renderedW > 0 ? Math.round(renderedW) : effectiveRightWRef.current
    let nextW = baseW
    let moved = false
    let frame = 0

    try { handle.setPointerCapture?.(e.pointerId) } catch { /* ignore synthetic/unsupported capture */ }
    handle.classList.add('is-dragging')
    document.body.classList.add('is-pane-resizing')
    setResizingPane('right')

    const apply = () => {
      frame = 0
      sheetEl?.style.setProperty('--lit-right-w', `${nextW}px`)
      effectiveRightWRef.current = nextW
    }

    const onMove = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) >= 1) moved = true
      const liveSheetW = sheetEl?.getBoundingClientRect().width ?? 0
      const liveVw = window.innerWidth || 1280
      nextW = clampRightSidebarWidth(baseW + (startX - ev.clientX), {
        sheetWidth: liveSheetW,
        viewportWidth: liveVw,
      })
      if (frame === 0) frame = requestAnimationFrame(apply)
    }

    const onEnd = () => {
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        apply()
      }
      try { handle.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
      handle.classList.remove('is-dragging')
      document.body.classList.remove('is-pane-resizing')
      setResizingPane(null)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
      if (moved) {
        setPreferredRightW(nextW)
        writePersistedWidth(LIT_RIGHT_STORAGE_KEY, nextW)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
  }, [isPhone])

  const resetRightWidth = useCallback(() => {
    const liveSheetW = sheetRef.current?.getBoundingClientRect().width ?? sheetWidth
    const liveVw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : viewportWidth
    const clamped = clampRightSidebarWidth(LIT_RIGHT_DEFAULT_W, { sheetWidth: liveSheetW, viewportWidth: liveVw })
    sheetRef.current?.style.setProperty('--lit-right-w', `${clamped}px`)
    setPreferredRightW(LIT_RIGHT_DEFAULT_W)
    writePersistedWidth(LIT_RIGHT_STORAGE_KEY, LIT_RIGHT_DEFAULT_W)
  }, [sheetWidth, viewportWidth])

  const handleRightResizerKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 40 : 16
    let next: number | null = null
    if (e.key === 'ArrowLeft') next = effectiveRightW + step
    else if (e.key === 'ArrowRight') next = effectiveRightW - step
    else if (e.key === 'Home') next = rightBounds.min
    else if (e.key === 'End') next = rightBounds.max
    else if (e.key === 'Enter' || e.key === '0') {
      e.preventDefault()
      resetRightWidth()
      return
    }
    if (next !== null) {
      e.preventDefault()
      const clamped = clampRightSidebarWidth(next, { sheetWidth, viewportWidth })
      setPreferredRightW(clamped)
      writePersistedWidth(LIT_RIGHT_STORAGE_KEY, clamped)
    }
  }, [effectiveRightW, rightBounds.min, rightBounds.max, resetRightWidth, sheetWidth, viewportWidth])

  const startLeftResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isPhone) return
    e.preventDefault()
    const handle = e.currentTarget
    const pageEl = pageRef.current
    const sideEl = pageEl?.querySelector<HTMLElement>('.lit-side')
    const renderedW = sideEl?.getBoundingClientRect().width ?? 0
    const startX = e.clientX
    const baseW = renderedW > 0 ? Math.round(renderedW) : effectiveLeftWRef.current
    let nextW = baseW
    let moved = false
    let frame = 0

    try { handle.setPointerCapture?.(e.pointerId) } catch { /* ignore */ }
    handle.classList.add('is-dragging')
    document.body.classList.add('is-pane-resizing')
    setResizingPane('left')

    const apply = () => {
      frame = 0
      pageEl?.style.setProperty('--lit-left-w', `${nextW}px`)
      effectiveLeftWRef.current = nextW
    }

    const onMove = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) >= 1) moved = true
      nextW = clampLeftSidebarWidth(baseW + (ev.clientX - startX), window.innerWidth || 1280)
      if (frame === 0) frame = requestAnimationFrame(apply)
    }

    const onEnd = () => {
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        apply()
      }
      try { handle.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
      handle.classList.remove('is-dragging')
      document.body.classList.remove('is-pane-resizing')
      setResizingPane(null)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
      if (moved) {
        setPreferredLeftW(nextW)
        writePersistedWidth(LIT_LEFT_STORAGE_KEY, nextW)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
  }, [isPhone])

  const resetLeftWidth = useCallback(() => {
    const liveVw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : viewportWidth
    const clamped = clampLeftSidebarWidth(LIT_LEFT_DEFAULT_W, liveVw)
    pageRef.current?.style.setProperty('--lit-left-w', `${clamped}px`)
    setPreferredLeftW(LIT_LEFT_DEFAULT_W)
    writePersistedWidth(LIT_LEFT_STORAGE_KEY, LIT_LEFT_DEFAULT_W)
  }, [viewportWidth])

  const handleLeftResizerKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 14
    let next: number | null = null
    if (e.key === 'ArrowRight') next = effectiveLeftW + step
    else if (e.key === 'ArrowLeft') next = effectiveLeftW - step
    else if (e.key === 'Home') next = leftBounds.min
    else if (e.key === 'End') next = leftBounds.max
    else if (e.key === 'Enter' || e.key === '0') {
      e.preventDefault()
      resetLeftWidth()
      return
    }
    if (next !== null) {
      e.preventDefault()
      const clamped = clampLeftSidebarWidth(next, viewportWidth)
      setPreferredLeftW(clamped)
      writePersistedWidth(LIT_LEFT_STORAGE_KEY, clamped)
    }
  }, [effectiveLeftW, leftBounds.min, leftBounds.max, resetLeftWidth, viewportWidth])

  const [sideMode, setSideMode] = useState<LiteratureSideMode>('info')
  const [switcherPos, setSwitcherPos] = useState<LiteratureSwitcherPosition>(() => readLocalSwitcherPos())
  const [defaultCitationStyle, setDefaultCitationStyle] = useState<CitationStyle>('bibtex')
  const [autoHighlightOnJump, setAutoHighlightOnJump] = useState<boolean>(true)
  const [chatScope, setChatScope] = useState<LiteratureChatScope>('paper')
  const [composer, setComposer] = useState('')
  const [mentionedIds, setMentionedIds] = useState<string[]>([])
  const [attachedQuote, setAttachedQuote] = useState<{ paperId: string; text: string; page: number; paraId?: string } | null>(null)
  const [paperChats, setPaperChats] = useState<Record<string, PaperChatMessage[]>>({})
  const [libraryChat, setLibraryChat] = useState<PaperChatMessage[]>([])
  const [chatBusy, setChatBusy] = useState(false)

  const [readerPage, setReaderPage] = useState(1)
  const [revealSeq, setRevealSeq] = useState(0)
  const [flashParaId, setFlashParaId] = useState<string | null>(null)
  const flashTimerRef = useRef<number | null>(null)

  const [pdfBytesCache, setPdfBytesCache] = useState<Map<string, Uint8Array>>(() => new Map())
  const [modal, setModal] = useState<'import' | 'newDoc' | 'newFolder' | null>(null)

  // P1-7: Sync all declared plugin settings (`switcherPosition`, `citationStyle`, `autoHighlight`) from Hub
  useEffect(() => {
    if (!hub) return
    let alive = true
    const syncConfig = () => {
      void fetchPlugins()
        .then((res) => {
          if (!alive || !res) return
          const lit = res.plugins.find((p) => p.pluginId === 'community.literature')
          const cfg = lit?.config
          if (!cfg) return
          const pos = cfg['switcherPosition']
          if (pos === 'top' || pos === 'circles') {
            setSwitcherPos(pos)
            try { localStorage.setItem(SWITCHER_STORAGE_KEY, pos) } catch { /* ignore */ }
          }
          const cite = cfg['citationStyle']
          if (cite === 'bibtex' || cite === 'apa' || cite === 'ieee') {
            setDefaultCitationStyle(cite)
          }
          if (typeof cfg['autoHighlight'] === 'boolean') {
            setAutoHighlightOnJump(cfg['autoHighlight'])
          }
        })
        .catch(() => undefined)
    }
    syncConfig()
    const off = onPluginMutated(syncConfig)
    return () => {
      alive = false
      off()
    }
  }, [hub])

  // Persist a single paper back to Vault (`literature/_items/<id>`) + best-effort Hub sidecar mirror
  const savePaper = useCallback((nextPaper: LiteraturePaper) => {
    const updated: LiteraturePaper = { ...nextPaper, updatedAt: Date.now() }
    putDocumentBody(paperItemVaultPath(updated.id), serializePaperItemDoc(updated))
    if (getHub()) {
      void callPluginApi('community.literature', 'papers', {
        method: 'POST',
        body: {
          id: updated.id,
          title: updated.title,
          authors: updated.authors,
          year: String(updated.year),
          venue: updated.venue,
          folder: updated.folder,
          abstract: updated.tldr.join(' '),
          pageCount: updated.pages.length,
          pages: Object.fromEntries(updated.pages.map((pg) => [pg.page, pg.blocks.map((b) => b.text).join(' ')])),
        },
      }).catch(() => undefined)
    }
  }, [putDocumentBody])

  const triggerFlash = useCallback((paraId: string | null) => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
    setFlashParaId(paraId)
    if (paraId) {
      flashTimerRef.current = window.setTimeout(() => {
        setFlashParaId(null)
        flashTimerRef.current = null
      }, 1700)
    }
  }, [])

  // P1-3 & P2-2: Handle deep-link navigation from Docs backlink bar & Chat `paper://<id>#p=<page>` links.
  // Consumes one-shot route params via `replace: true` once applied so keep-alive re-clicks on the exact
  // same `paper://<id>#p=<page>` URI always re-open & scroll/flash the target page cleanly.
  const lastDeepLinkRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!initialPaperId) {
      lastDeepLinkRef.current = undefined
      return
    }
    const demoAutoSeedPending = !hub && isDemoMode() && !vaultState.seeded && docsEnabled && papers.length === 0
    const readyToResolve = (!hub || docsHydrated) && !demoAutoSeedPending
    const rawTargetPage = initialPage && Number.isInteger(initialPage) && initialPage >= 1 ? initialPage : 1
    const deepLinkKey = `${initialPaperId}#p=${rawTargetPage}`
    if (deepLinkKey === lastDeepLinkRef.current) return
    const match = papers.find((p) => p.id === initialPaperId)
    if (!match) {
      if (readyToResolve) {
        lastDeepLinkRef.current = deepLinkKey
        toast(t('lit.paperNotFound', { id: initialPaperId }), { tone: 'danger' })
        go('p', 'lit/library', { replace: true })
      }
      return
    }
    lastDeepLinkRef.current = deepLinkKey
    const maxTextPages = Math.max(1, match.pages.length)
    const targetPage = match.pdfAssetPath ? rawTargetPage : Math.min(rawTargetPage, maxTextPages)
    const pageObj = match.pages.find((pg) => pg.page === targetPage) ?? match.pages[0]
    const firstParaId = pageObj?.blocks.find((b) => b.type === 'p')?.id ?? null
    setSelectedId(match.id)
    setSelectedRowKey(paperRowKey(match.id))
    setLitView('reader')
    if (isPhone) setPhonePane('reader')
    setReaderPage(targetPage)
    setRevealSeq((n) => n + 1)
    if (autoHighlightOnJump && firstParaId) triggerFlash(firstParaId)
    else setFlashParaId(null)
    if (match.unread) savePaper({ ...match, unread: false })
    go('p', 'lit/library', { replace: true })
  }, [
    initialPaperId,
    initialPage,
    papers,
    isPhone,
    hub,
    docsHydrated,
    vaultState.seeded,
    docsEnabled,
    autoHighlightOnJump,
    triggerFlash,
    savePaper,
    toast,
    t,
    go,
  ])

  // P1-6: Clear stale quote from another paper & remove self-mention when switching active paper
  const selectPaper = useCallback((paperId: string, opts?: { rowKey?: string }) => {
    setSelectedId(paperId)
    setSelectedRowKey(opts?.rowKey ?? paperRowKey(paperId))
    setAttachedQuote((q) => (q && q.paperId !== paperId ? null : q))
    setMentionedIds((prev) => (prev.includes(paperId) ? prev.filter((x) => x !== paperId) : prev))
  }, [])

  // Ensure selectedId always points to an existing paper
  const activePaper = useMemo(
    () => papers.find((p) => p.id === selectedId) ?? papers[0] ?? null,
    [papers, selectedId],
  )

  const docsByPaper = useMemo(() => {
    const map = new Map<string, DedicatedPaperDoc[]>()
    for (const d of paperDocs) {
      const arr = map.get(d.paperId)
      if (arr) arr.push(d)
      else map.set(d.paperId, [d])
    }
    return map
  }, [paperDocs])

  const docsOfPaper = useCallback(
    (paperId: string) => docsByPaper.get(paperId) ?? [],
    [docsByPaper],
  )

  const activePaperDocs = useMemo(
    () => (activePaper ? docsOfPaper(activePaper.id) : []),
    [activePaper, docsOfPaper],
  )

  const filteredPapers = useMemo(() => {
    const q = search.trim().toLowerCase()
    const matched = papers.filter((p) => {
      if (filter.kind === 'unread' && !p.unread) return false
      if (filter.kind === 'starred' && !p.starred) return false
      if (filter.kind === 'folder' && p.folder !== filter.value) return false
      if (!q) return true
      const childTitles = docsOfPaper(p.id).map((d) => d.title).join(' ')
      const hay = `${p.title} ${p.authors} ${p.venue} ${p.year} ${p.arxiv ?? ''} ${p.doi ?? ''} ${p.folder} ${p.tldr.join(' ')} ${childTitles}`.toLowerCase()
      return hay.includes(q)
    })
    return sortLiteraturePapers(matched, sortState)
  }, [papers, filter, search, docsOfPaper, sortState])

  const handleSortColumn = useCallback((col: Exclude<LiteratureSortKey, 'default'>) => {
    setSortState((cur) => nextLiteratureSort(cur, col))
  }, [])

  const handleToggleExpand = useCallback((paperId: string, force?: boolean) => {
    setExpandedPapers((prev) => ({
      ...prev,
      [paperId]: force !== undefined ? force : !prev[paperId],
    }))
  }, [])

  const handleSelectNoteChild = useCallback((
    paper: LiteraturePaper,
    doc: DedicatedPaperDoc,
    opts?: { focusEditor?: boolean; openPhoneSidebar?: boolean },
  ) => {
    selectPaper(paper.id, { rowKey: noteRowKey(doc.path) })
    setActivePaperDocPath(doc.path)
    setSideMode('notes')
    if (opts?.focusEditor) setFocusNoteEditorSeq((n) => n + 1)
    if (opts?.openPhoneSidebar) setPhonePane('sidebar')
  }, [selectPaper])

  const handleSelectPdfChild = useCallback((paper: LiteraturePaper) => {
    selectPaper(paper.id, { rowKey: pdfRowKey(paper.id) })
  }, [selectPaper])

  const counts = useMemo(() => ({
    all: papers.length,
    unread: papers.filter((p) => p.unread).length,
    starred: papers.filter((p) => p.starred).length,
  }), [papers])

  const handleSetSwitcherPos = useCallback((pos: LiteratureSwitcherPosition) => {
    setSwitcherPos(pos)
    try { localStorage.setItem(SWITCHER_STORAGE_KEY, pos) } catch { /* ignore */ }
    if (getHub()) {
      void updatePluginConfig('community.literature', { switcherPosition: pos }).catch(() => undefined)
    }
  }, [])

  const handleCachePdfBytes = useCallback((assetPath: string, bytes: Uint8Array) => {
    setPdfBytesCache((prev) => {
      const next = new Map(prev)
      next.set(assetPath, bytes)
      return next
    })
  }, [])

  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
    document.body.classList.remove('is-pane-resizing')
  }, [])

  // Double-click or "阅读 PDF": opens PDF Reader cleanly (NO yellow citation flash on normal open!)
  const openReaderForPaper = useCallback((paper: LiteraturePaper) => {
    selectPaper(paper.id)
    setLitView('reader')
    if (isPhone) setPhonePane('reader')
    setReaderPage(1)
    setFlashParaId(null)
    if (paper.unread) {
      savePaper({ ...paper, unread: false })
    }
  }, [selectPaper, isPhone, savePaper])

  // Citation / annotation jump: opens Reader, scrolls to page, AND flashes target paragraph (respecting autoHighlight)
  const handleJumpCitation = useCallback((paperId: string, page: number, paraId?: string) => {
    const target = papers.find((p) => p.id === paperId)
    if (!target) return
    selectPaper(target.id)
    setLitView('reader')
    if (isPhone) setPhonePane('reader')
    setReaderPage(Math.max(1, page))
    setRevealSeq((n) => n + 1)
    if (paraId && autoHighlightOnJump) triggerFlash(paraId)
    if (target.unread) savePaper({ ...target, unread: false })
  }, [papers, selectPaper, isPhone, autoHighlightOnJump, triggerFlash, savePaper])

  const handleToggleStar = useCallback((paper: LiteraturePaper) => {
    savePaper({ ...paper, starred: !paper.starred })
  }, [savePaper])

  const handleMoveFolder = useCallback((paperId: string, nextFolder: string) => {
    const target = papers.find((p) => p.id === paperId)
    if (!target || target.folder === nextFolder) return
    savePaper({ ...target, folder: nextFolder })
    toast(lang === 'zh' ? `已移至「${nextFolder}」` : `Moved to "${nextFolder}"`, { tone: 'ok' })
  }, [papers, savePaper, toast, lang])

  const handleCreateFolder = useCallback((name: string) => {
    const clean = name.trim()
    if (!clean || folders.includes(clean)) return
    putDocumentBody(LIT_FOLDERS_DOC_PATH, serializeFoldersDoc([...folders, clean]))
    setFilter({ kind: 'folder', value: clean })
    toast(lang === 'zh' ? `已创建文件夹「${clean}」` : `Created folder "${clean}"`, { tone: 'ok' })
  }, [folders, putDocumentBody, toast, lang])

  const handleDeletePaper = useCallback((paperId: string) => {
    const target = papers.find((p) => p.id === paperId)
    putDocumentBody(paperItemVaultPath(paperId), undefined)
    if (target?.pdfAssetPath) {
      void deleteVaultDocAsset(target.pdfAssetPath)
    }
    setCheckedIds((prev) => prev.filter((x) => x !== paperId))
    if (selectedId === paperId) {
      const remaining = papers.find((p) => p.id !== paperId)
      if (remaining) selectPaper(remaining.id)
      setLitView('library')
    }
    if (getHub()) {
      void callPluginApi('community.literature', `papers/${encodeURIComponent(paperId)}`, { method: 'DELETE' }).catch(() => undefined)
    }
    toast(lang === 'zh' ? '已从文献库删除该论文' : 'Paper removed from library')
  }, [putDocumentBody, selectedId, papers, selectPaper, toast, lang])

  const handleCopyCitation = useCallback((paper: LiteraturePaper, style: CitationStyle) => {
    const text = formatCitation(paper, style)
    void copyText(text).then((ok) => {
      if (ok) {
        toast(lang === 'zh' ? `已复制 ${style.toUpperCase()} 引文` : `Copied ${style.toUpperCase()} citation`, { tone: 'ok' })
      } else {
        toast(lang === 'zh' ? '复制失败，请检查剪贴板权限' : 'Copy failed — check clipboard permission', { tone: 'danger' })
      }
    })
  }, [toast, lang])

  const handleUploadPdfForPaper = useCallback(async (paperId: string, file: File) => {
    const target = papers.find((p) => p.id === paperId)
    if (!target) return
    try {
      const assetPath = paperAssetVaultPath(paperId)
      const { asset, bytes } = await uploadVaultPdfAsset(file, {
        fileName: file.name,
        assetPath,
        docPath: paperItemVaultPath(paperId),
      })
      handleCachePdfBytes(asset.path, bytes)
      savePaper({
        ...target,
        pdfAssetPath: asset.path,
        pdfFileName: file.name,
      })
      setExpandedPapers((prev) => ({ ...prev, [paperId]: true }))
      toast(lang === 'zh' ? `已将「${file.name}」存入文档库` : `Attached "${file.name}" to Vault`, { tone: 'ok' })
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), { tone: 'danger' })
    }
  }, [papers, handleCachePdfBytes, savePaper, toast, lang])

  const handleConfirmImport = useCallback(async (candidates: LiteratureImportCandidate[]) => {
    const existingIds = new Set(papers.map((p) => p.id))
    let firstImportedId: string | null = null
    for (const c of candidates) {
      let id = slugifyPaperId(c.id || c.title)
      let suffix = 2
      while (existingIds.has(id)) {
        id = `${slugifyPaperId(c.id || c.title)}-${suffix++}`
      }
      existingIds.add(id)
      if (!firstImportedId) firstImportedId = id

      let pdfAssetPath: string | undefined
      let pdfFileName: string | undefined
      if (c.pdfFile) {
        const assetPath = paperAssetVaultPath(id)
        const uploaded = await uploadVaultPdfAsset(c.pdfFile, {
          fileName: c.pdfFile.name,
          assetPath,
          docPath: paperItemVaultPath(id),
        })
        pdfAssetPath = uploaded.asset.path
        pdfFileName = c.pdfFile.name
        handleCachePdfBytes(uploaded.asset.path, uploaded.bytes)
      }

      const paper: LiteraturePaper = {
        id,
        title: c.title,
        authors: c.authors,
        venue: c.venue,
        year: c.year,
        ...(c.arxiv ? { arxiv: c.arxiv } : {}),
        ...(c.doi ? { doi: c.doi } : {}),
        folder: c.folder || folders[0] || defaultFallbackFolder,
        unread: true,
        starred: false,
        tldr: c.tldr,
        ...(c.pseudocode ? { pseudocode: c.pseudocode } : {}),
        ...(pdfAssetPath ? { pdfAssetPath, pdfFileName } : {}),
        annotations: [],
        pages: c.pages,
        updatedAt: Date.now(),
      }
      savePaper(paper)
    }

    if (firstImportedId) {
      selectPaper(firstImportedId)
      setFilter({ kind: 'all', value: '' })
      setSideMode('info')
    }
    toast(
      lang === 'zh'
        ? `已导入 ${candidates.length} 篇论文并同步至文档库`
        : `Imported ${candidates.length} paper(s) into Vault`,
      { tone: 'ok' },
    )
  }, [papers, folders, handleCachePdfBytes, savePaper, toast, lang])

  const handleCreatePaperDoc = useCallback((docTitle: string, tpl: 'template' | 'blank') => {
    if (!activePaper) return
    const existing = new Set(Object.keys(documentBodies))
    const path = allocateUniquePaperDocPath(activePaper, docTitle, existing)
    const body = tpl === 'template'
      ? buildPaperDocTemplate(activePaper, docTitle, lang)
      : buildBlankPaperDoc(activePaper, docTitle)
    putDocumentBody(path, body)
    setExpandedPapers((prev) => ({ ...prev, [activePaper.id]: true }))
    setSelectedRowKey(noteRowKey(path))
    setActivePaperDocPath(path)
    setSideMode('notes')
    setFocusNoteEditorSeq((n) => n + 1)
    toast(lang === 'zh' ? `已在文档库创建「${docTitle}」` : `Created "${docTitle}" in Docs`, { tone: 'ok' })
  }, [activePaper, documentBodies, lang, putDocumentBody, toast])

  const handleAnnotate = useCallback((input: {
    page: number
    paraId?: string
    kind: AnnotationKind
    color: AnnotationColor
    quote: string
    note?: string
  }) => {
    if (!activePaper) return
    const existingIdx = input.paraId
      ? activePaper.annotations.findIndex((a) => a.paraId === input.paraId)
      : -1
    const nextAnnotations = activePaper.annotations.slice()
    if (existingIdx >= 0) {
      const prev = nextAnnotations[existingIdx]!
      nextAnnotations[existingIdx] = {
        ...prev,
        kind: input.kind,
        color: input.color,
        note: input.note !== undefined ? input.note : prev.note,
      }
    } else {
      const ann: PaperAnnotation = {
        id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        page: input.page,
        ...(input.paraId ? { paraId: input.paraId } : {}),
        kind: input.kind,
        color: input.color,
        quote: input.quote,
        note: input.note ?? '',
        createdAt: Date.now(),
      }
      nextAnnotations.unshift(ann)
    }
    savePaper({ ...activePaper, annotations: nextAnnotations })
    if (getHub()) {
      void callPluginApi('community.literature', `papers/${encodeURIComponent(activePaper.id)}/annotations`, {
        method: 'POST',
        body: { page: input.page, quote: input.quote, note: input.note ?? '' },
      }).catch(() => undefined)
    }
    toast(lang === 'zh' ? '已保存标注并同步文档库' : 'Annotation saved to Vault', { tone: 'ok' })
  }, [activePaper, savePaper, toast, lang])

  const handleDeleteAnnotation = useCallback((paperId: string, annId: string) => {
    const target = papers.find((p) => p.id === paperId)
    if (!target) return
    savePaper({ ...target, annotations: target.annotations.filter((a) => a.id !== annId) })
    if (getHub()) {
      void callPluginApi(
        'community.literature',
        `papers/${encodeURIComponent(paperId)}/annotations/${encodeURIComponent(annId)}`,
        { method: 'DELETE' },
      ).catch(() => undefined)
    }
  }, [papers, savePaper])

  const handleQuoteToChat = useCallback((quote: { paperId: string; text: string; page: number; paraId?: string }) => {
    setAttachedQuote(quote)
    setChatScope('paper')
    setSideMode('ai')
    if (isPhone) setPhonePane('sidebar')
  }, [isPhone])

  const handleSendChat = useCallback(async (
    override?: string | {
      prompt: string
      scope?: LiteratureChatScope
      paper?: LiteraturePaper | null
      mentionedIds?: string[]
    },
  ) => {
    const optsObj = typeof override === 'string' ? { prompt: override } : override
    const raw = (optsObj?.prompt ?? composer).trim()
    if (!raw || chatBusy) return
    const scope = optsObj?.scope ?? chatScope
    const curPaper = optsObj?.paper !== undefined ? optsObj.paper : activePaper
    const effectiveMentionIds = optsObj?.mentionedIds ?? mentionedIds
    const quoteSnap = optsObj ? null : (attachedQuote && curPaper && attachedQuote.paperId === curPaper.id ? attachedQuote : null)
    const mentionedPapers = effectiveMentionIds
      .map((id) => papers.find((p) => p.id === id))
      .filter((p): p is LiteraturePaper => Boolean(p))

    const userMsg: PaperChatMessage = {
      id: `u-${Date.now().toString(36)}`,
      role: 'you',
      text: raw,
      quote: quoteSnap,
      mentions: effectiveMentionIds.slice(),
      createdAt: Date.now(),
    }

    const appendMessages = (msgs: PaperChatMessage[]) => {
      if (scope === 'library' || !curPaper) {
        setLibraryChat((prev) => [...prev, ...msgs])
      } else {
        setPaperChats((prev) => ({
          ...prev,
          [curPaper.id]: [...(prev[curPaper.id] ?? []), ...msgs],
        }))
      }
    }

    appendMessages([userMsg])
    if (!optsObj) setComposer('')
    setAttachedQuote(null)
    setMentionedIds([])
    setChatBusy(true)

    try {
      let aiReply: Omit<PaperChatMessage, 'id' | 'role' | 'createdAt'> | null = null

      // P0-1: Call real Hub LLM endpoint with exact strict schema (`systemPrompt`, `userPrompt`, `maxTokens`)
      if (getHub()) {
        try {
          const prompts = buildLiteratureAssistPrompts({
            question: raw,
            scope,
            activePaper: curPaper,
            allPapers: papers,
            mentionedPapers,
            quote: quoteSnap,
            lang,
          })
          const res = await callPluginAiAssist('community.literature', {
            systemPrompt: prompts.systemPrompt,
            userPrompt: prompts.userPrompt,
            maxTokens: 1400,
          })
          if (res.configured && res.text && res.text.trim()) {
            const citations = extractCitationsFromReply(res.text, papers)
            aiReply = {
              text: res.text.trim(),
              ...(citations.length > 0 ? { citations } : {}),
              ...(res.model ? { modelLabel: res.model } : {}),
            }
          }
        } catch {
          // Graceful fallback to grounded local synthesis below
        }
      }

      if (!aiReply) {
        aiReply = buildGroundedLiteratureReply({
          question: raw,
          scope,
          activePaper: curPaper,
          allPapers: papers,
          mentionedPapers,
          quote: quoteSnap,
          lang,
        })
      }

      appendMessages([{
        id: `a-${Date.now().toString(36)}`,
        role: 'ai',
        ...aiReply,
        createdAt: Date.now(),
      }])
    } finally {
      setChatBusy(false)
    }
  }, [composer, chatBusy, chatScope, activePaper, attachedQuote, mentionedIds, papers, lang])

  // P1-5: Route batch comparison through unified `handleSendChat` so it uses real Hub LLM & clears mentions cleanly
  const handleBatchCompare = useCallback(() => {
    if (checkedIds.length < 2) return
    const first = papers.find((p) => p.id === checkedIds[0])
    if (!first) return
    const others = checkedIds.slice(1)
    selectPaper(first.id)
    setChatScope('paper')
    setSideMode('ai')
    if (isPhone) setPhonePane('sidebar')
    const prompt = lang === 'zh'
      ? `请从核心方法、创新点与局限性横向对比这 ${checkedIds.length} 篇论文。`
      : `Compare the core methods, contributions, and limitations across these ${checkedIds.length} papers.`
    setCheckedIds([])
    void handleSendChat({ prompt, scope: 'paper', paper: first, mentionedIds: others })
  }, [checkedIds, papers, selectPaper, isPhone, lang, handleSendChat])

  const handleBatchCopyBibtex = useCallback(() => {
    const selected = checkedIds
      .map((id) => papers.find((p) => p.id === id))
      .filter((p): p is LiteraturePaper => Boolean(p))
    if (selected.length === 0) return
    const formatted = selected.map((p) => formatCitation(p, defaultCitationStyle)).join('\n\n')
    void copyText(formatted).then((ok) => {
      if (ok) {
        toast(
          lang === 'zh'
            ? `已复制 ${selected.length} 篇论文 ${defaultCitationStyle.toUpperCase()} 引文`
            : `Copied ${defaultCitationStyle.toUpperCase()} for ${selected.length} paper(s)`,
          { tone: 'ok' },
        )
      } else {
        toast(lang === 'zh' ? '复制失败，请检查剪贴板权限' : 'Copy failed — check clipboard permission', { tone: 'danger' })
      }
    })
  }, [checkedIds, papers, defaultCitationStyle, toast, lang])

  const handleBatchMoveFolder = useCallback((folderName: string) => {
    const clean = folderName.trim()
    if (!clean || checkedIds.length === 0) return
    let movedCount = 0
    for (const id of checkedIds) {
      const target = papers.find((p) => p.id === id)
      if (!target || target.folder === clean) continue
      savePaper({ ...target, folder: clean })
      movedCount += 1
    }
    setCheckedIds([])
    toast(
      lang === 'zh'
        ? (movedCount > 0 ? `已将 ${movedCount} 篇论文移至「${clean}」` : `所选论文均已在「${clean}」中`)
        : (movedCount > 0 ? `Moved ${movedCount} paper(s) to "${clean}"` : `Selected papers are already in "${clean}"`),
      { tone: 'ok' },
    )
  }, [checkedIds, papers, savePaper, toast, lang])

  // P1-4: Preserve comparison tables (GFM) & pseudocode blocks when writing answers to paper docs
  const handleWriteAnswerToDoc = useCallback((msg: PaperChatMessage) => {
    if (!activePaper) return
    const targetDoc = activePaperDocs.find((d) => d.path === activePaperDocPath) ?? activePaperDocs[0]
    const mdLines: string[] = [
      '',
      `### ${lang === 'zh' ? '会话要点摘录' : 'Chat Synthesis'}`,
      msg.text,
    ]
    if (msg.table && msg.table.headers.length > 0) {
      const escCell = (s: string) => s.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')
      mdLines.push(
        '',
        `| ${msg.table.headers.map(escCell).join(' | ')} |`,
        `| ${msg.table.headers.map(() => '---').join(' | ')} |`,
        ...msg.table.rows.map((r) => `| ${r.map(escCell).join(' | ')} |`),
      )
    }
    if (msg.code) {
      mdLines.push('', '```', msg.code, '```')
    }
    if (msg.citations?.length) {
      mdLines.push('', ...msg.citations.map((c) => `- \`paper://${c.paperId}#p=${c.page}\` (${c.label})`))
    }
    mdLines.push('')
    const snippetLines = mdLines.join('\n')

    if (targetDoc) {
      putDocumentBody(targetDoc.path, `${targetDoc.body.trimEnd()}\n${snippetLines}`)
      setActivePaperDocPath(targetDoc.path)
      toast(lang === 'zh' ? `已写入「${targetDoc.title}」` : `Appended to "${targetDoc.title}"`, { tone: 'ok' })
    } else {
      const title = `${activePaper.title.split(':')[0]!.slice(0, 28)} · ${lang === 'zh' ? '精读笔记' : 'Reading Notes'}`
      const path = allocateUniquePaperDocPath(activePaper, title, new Set(Object.keys(documentBodies)))
      const base = buildPaperDocTemplate(activePaper, title, lang)
      putDocumentBody(path, `${base.trimEnd()}\n${snippetLines}`)
      setExpandedPapers((prev) => ({ ...prev, [activePaper.id]: true }))
      setActivePaperDocPath(path)
      toast(lang === 'zh' ? `已创建并写入「${title}」` : `Created and saved to "${title}"`, { tone: 'ok' })
    }
  }, [activePaper, activePaperDocs, activePaperDocPath, documentBodies, lang, putDocumentBody, toast])

  const activeChatMessages = chatScope === 'library' || !activePaper
    ? libraryChat
    : (paperChats[activePaper.id] ?? [])

  const showListPane = isPhone ? phonePane === 'list' : litView === 'library'
  const showReaderPane = isPhone ? phonePane === 'reader' : litView === 'reader'
  const showSidebarPane = isPhone ? phonePane === 'sidebar' : true

  return (
    <div
      ref={pageRef}
      className={`lit-page${isPhone ? ' is-phone' : ''}${!isPhone && useCompactFolders ? ' is-compact-folders' : ''}${resizingPane ? ' is-resizing' : ''}`}
      style={!useCompactFolders ? ({ '--lit-left-w': `${effectiveLeftW}px` } as CSSProperties) : undefined}
      data-testid="literature-workbench"
    >
      {/* Left High-Contrast Folder Tree (Desktop >= 960px) */}
      {!useCompactFolders ? (
        <>
          <aside className="lit-side" aria-label={t('lit.title')}>
          <div className="lit-side-head">
            <span className="lit-side-title">{t('lit.title')}</span>
          </div>
          <div className="lit-side-scroll">
            <div>
              <button
                type="button"
                className={`lit-tree-row${filter.kind === 'all' ? ' is-cur' : ''}`}
                onClick={() => { setFilter({ kind: 'all', value: '' }); setLitView('library') }}
              >
                <Library size={15} />
                <span className="lit-tree-label">{t('lit.allPapers')}</span>
                <span className="lit-tree-cnt">{counts.all}</span>
              </button>
              <button
                type="button"
                className={`lit-tree-row${filter.kind === 'unread' ? ' is-cur' : ''}`}
                onClick={() => { setFilter({ kind: 'unread', value: '' }); setLitView('library') }}
              >
                <BookOpen size={15} />
                <span className="lit-tree-label">{t('lit.unread')}</span>
                <span className="lit-tree-cnt">{counts.unread}</span>
              </button>
              <button
                type="button"
                className={`lit-tree-row${filter.kind === 'starred' ? ' is-cur' : ''}`}
                onClick={() => { setFilter({ kind: 'starred', value: '' }); setLitView('library') }}
              >
                <Bookmark size={15} />
                <span className="lit-tree-label">{t('lit.starred')}</span>
                <span className="lit-tree-cnt">{counts.starred}</span>
              </button>
            </div>

            <div>
              <div className="lit-sec-h">
                <span>{t('lit.folders')}</span>
                <button
                  type="button"
                  className="lit-icon-btn"
                  style={{ width: 22, height: 22 }}
                  title={t('lit.newFolder')}
                  onClick={() => setModal('newFolder')}
                >
                  <Plus size={14} />
                </button>
              </div>
              {folders.map((folderName) => {
                const cnt = papers.filter((p) => p.folder === folderName).length
                const cur = filter.kind === 'folder' && filter.value === folderName
                return (
                  <button
                    key={folderName}
                    type="button"
                    className={`lit-tree-row${cur ? ' is-cur' : ''}`}
                    onClick={() => { setFilter({ kind: 'folder', value: folderName }); setLitView('library') }}
                  >
                    <Folder size={15} />
                    <span className="lit-tree-label">{folderName}</span>
                    <span className="lit-tree-cnt">{cnt}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </aside>
        <div
          className={`lit-resizer lit-resizer-left${resizingPane === 'left' ? ' is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('lit.resizeLeft')}
          aria-valuemin={leftBounds.min}
          aria-valuemax={leftBounds.max}
          aria-valuenow={effectiveLeftW}
          tabIndex={0}
          data-testid="lit-left-resizer"
          title={t('lit.resizeLeft')}
          onPointerDown={startLeftResize}
          onDoubleClick={resetLeftWidth}
          onKeyDown={handleLeftResizerKeyDown}
        />
        </>
      ) : null}

      {/* Phone Top Switcher */}
      {isPhone ? (
        <>
          <div className="lit-phone-bar">
            <span className="lit-side-title">{t('lit.title')}</span>
            <div className="lit-top-switcher">
              <button type="button" className={`lit-top-tab${phonePane === 'list' ? ' active' : ''}`} onClick={() => setPhonePane('list')}>
                {lang === 'zh' ? '列表' : 'List'}
              </button>
              <button type="button" className={`lit-top-tab${phonePane === 'sidebar' ? ' active' : ''}`} onClick={() => setPhonePane('sidebar')}>
                {lang === 'zh' ? '侧栏' : 'Details'}
              </button>
              <button type="button" className={`lit-top-tab${phonePane === 'reader' ? ' active' : ''}`} onClick={() => { setLitView('reader'); setPhonePane('reader') }}>
                PDF
              </button>
            </div>
          </div>
          {phonePane === 'list' ? (
            <div className="lit-phone-pills">
              <button type="button" className={`lit-phone-pill${filter.kind === 'all' ? ' active' : ''}`} onClick={() => setFilter({ kind: 'all', value: '' })}>
                {t('lit.allPapers')} ({counts.all})
              </button>
              <button type="button" className={`lit-phone-pill${filter.kind === 'unread' ? ' active' : ''}`} onClick={() => setFilter({ kind: 'unread', value: '' })}>
                {t('lit.unread')} ({counts.unread})
              </button>
              <button type="button" className={`lit-phone-pill${filter.kind === 'starred' ? ' active' : ''}`} onClick={() => setFilter({ kind: 'starred', value: '' })}>
                {t('lit.starred')} ({counts.starred})
              </button>
              {folders.map((f) => (
                <button key={f} type="button" className={`lit-phone-pill${filter.kind === 'folder' && filter.value === f ? ' active' : ''}`} onClick={() => setFilter({ kind: 'folder', value: f })}>
                  {f}
                </button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {/* Main Rounded Sheet */}
      <div
        ref={sheetRef}
        className="lit-sheet"
        style={!isPhone ? ({ '--lit-right-w': `${effectiveRightW}px` } as CSSProperties) : undefined}
      >
        {/* Center Column: Zotero Tree-Table List OR PDF Reader */}
        {showListPane ? (
          <section className={`lit-list-col${checkedIds.length > 0 ? ' has-chk' : ''}`}>
            {!docsEnabled ? (
              <div className="lit-warn-banner">
                <span>{t('lit.docsDisabledBanner')}</span>
                <button type="button" className="lit-btn lit-btn-xs" onClick={() => go('plugins')}>
                  {t('plugins.config.openStore')}
                </button>
              </div>
            ) : null}

            {!isPhone && useCompactFolders ? (
              <div className="lit-phone-pills is-compact-tablet" data-testid="lit-compact-folder-pills">
                <button type="button" className={`lit-phone-pill${filter.kind === 'all' ? ' active' : ''}`} onClick={() => setFilter({ kind: 'all', value: '' })}>
                  {t('lit.allPapers')} ({counts.all})
                </button>
                <button type="button" className={`lit-phone-pill${filter.kind === 'unread' ? ' active' : ''}`} onClick={() => setFilter({ kind: 'unread', value: '' })}>
                  {t('lit.unread')} ({counts.unread})
                </button>
                <button type="button" className={`lit-phone-pill${filter.kind === 'starred' ? ' active' : ''}`} onClick={() => setFilter({ kind: 'starred', value: '' })}>
                  {t('lit.starred')} ({counts.starred})
                </button>
                {folders.map((f) => (
                  <button key={f} type="button" className={`lit-phone-pill${filter.kind === 'folder' && filter.value === f ? ' active' : ''}`} onClick={() => setFilter({ kind: 'folder', value: f })}>
                    {f}
                  </button>
                ))}
                <button
                  type="button"
                  className="lit-phone-pill"
                  title={t('lit.newFolder')}
                  aria-label={t('lit.newFolder')}
                  onClick={() => setModal('newFolder')}
                >
                  <Plus size={12} style={{ verticalAlign: '-1px' }} />
                </button>
              </div>
            ) : null}

            <div className="lit-toolbar">
              <div className="lit-search">
                <Search size={14} />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('lit.searchPlaceholder')}
                  aria-label={t('lit.searchPlaceholder')}
                />
                {search ? (
                  <button type="button" className="lit-icon-btn" style={{ width: 20, height: 20 }} onClick={() => setSearch('')}>
                    <X size={12} />
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                className="lit-btn lit-btn-sm lit-btn-primary"
                data-testid="lit-import-btn"
                onClick={() => setModal('import')}
              >
                <Plus size={14} />
                <span>{t('lit.importBtn')}</span>
              </button>
            </div>

            <LiteratureTreeTable
              papers={filteredPapers}
              totalPaperCount={papers.length}
              docsByPaper={docsByPaper}
              folders={folders}
              selectedPaperId={activePaper?.id ?? null}
              selectedRowKey={selectedRowKey}
              expandedPapers={expandedPapers}
              checkedIds={checkedIds}
              sort={sortState}
              defaultCitationStyle={defaultCitationStyle}
              isPhone={isPhone}
              isLoading={Boolean(hub) && !docsHydrated}
              lang={lang}
              onSortColumn={handleSortColumn}
              onSelectPaper={(paperId, opts) => {
                selectPaper(paperId)
                if (opts?.openPhoneSidebar) setPhonePane('sidebar')
              }}
              onSelectNoteChild={handleSelectNoteChild}
              onSelectPdfChild={handleSelectPdfChild}
              onOpenReader={openReaderForPaper}
              onToggleExpand={handleToggleExpand}
              onToggleStar={handleToggleStar}
              onSetCheckedIds={setCheckedIds}
              onBatchCompare={handleBatchCompare}
              onBatchCopyBibtex={handleBatchCopyBibtex}
              onBatchMoveFolder={handleBatchMoveFolder}
              onOpenImportModal={() => setModal('import')}
            />
          </section>
        ) : null}

        {/* PDF Reader View */}
        {showReaderPane && activePaper ? (
          <LiteraturePdfPane
            paper={activePaper}
            lang={lang}
            isPhone={isPhone}
            readerPage={readerPage}
            revealSeq={revealSeq}
            flashParaId={flashParaId}
            pdfBytesCache={pdfBytesCache}
            onCachePdfBytes={handleCachePdfBytes}
            onBack={() => {
              setLitView('library')
              if (isPhone) setPhonePane('list')
              if (initialPaperId) {
                lastDeepLinkRef.current = undefined
                go('p', 'lit/library', { replace: true })
              }
            }}
            onSelectPage={(pg) => {
              setReaderPage(pg)
              setRevealSeq((n) => n + 1)
              setFlashParaId(null)
            }}
            onUploadPdf={(file) => void handleUploadPdfForPaper(activePaper.id, file)}
            onAnnotate={handleAnnotate}
            onQuoteToChat={(q) => handleQuoteToChat({ ...q, paperId: activePaper.id })}
          />
        ) : null}

        {/* Draggable Split Handle between Main Pane (List / PDF) & Persistent Right Sidebar */}
        {!isPhone && showSidebarPane ? (
          <div
            className={`lit-resizer lit-resizer-right${resizingPane === 'right' ? ' is-dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={t('lit.resizeRight')}
            aria-valuemin={rightBounds.min}
            aria-valuemax={rightBounds.max}
            aria-valuenow={effectiveRightW}
            tabIndex={0}
            data-testid="lit-right-resizer"
            title={t('lit.resizeRight')}
            onPointerDown={startRightResize}
            onDoubleClick={resetRightWidth}
            onKeyDown={handleRightResizerKeyDown}
          />
        ) : null}

        {/* Persistent Right Sidebar (Always Visible on Desktop in BOTH Library & Reader) */}
        {showSidebarPane ? (
          <LiteratureRightSidebar
            paper={activePaper}
            allPapers={papers}
            folders={folders}
            paperDocs={activePaperDocs}
            activePaperDocPath={activePaperDocPath}
            sideMode={sideMode}
            litView={litView}
            switcherPos={switcherPos}
            isPhone={isPhone}
            focusNoteEditorSeq={focusNoteEditorSeq}
            chatScope={chatScope}
            chatMessages={activeChatMessages}
            chatBusy={chatBusy}
            composer={composer}
            mentionedIds={mentionedIds}
            attachedQuote={attachedQuote}
            lang={lang}
            onSetSideMode={setSideMode}
            onSetSwitcherPos={handleSetSwitcherPos}
            onSetChatScope={setChatScope}
            onOpenReader={() => { if (activePaper) openReaderForPaper(activePaper) }}
            onOpenNewDocModal={() => setModal('newDoc')}
            onSelectPaperDoc={setActivePaperDocPath}
            onUpdatePaperDocBody={(docPath, nextBody) => putDocumentBody(docPath, nextBody)}
            onOpenDocInVault={(docPath) => go('docs', docPath)}
            onMoveFolder={handleMoveFolder}
            onCopyCitation={handleCopyCitation}
            onUploadPdfForPaper={(id, file) => void handleUploadPdfForPaper(id, file)}
            onDeletePaper={handleDeletePaper}
            onJumpCitation={handleJumpCitation}
            onDeleteAnnotation={handleDeleteAnnotation}
            onQuoteToChat={handleQuoteToChat}
            onClearQuote={() => setAttachedQuote(null)}
            onComposerChange={setComposer}
            onToggleMention={(id) =>
              setMentionedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
            }
            onSendChat={(override) => void handleSendChat(override)}
            onWriteAnswerToDoc={handleWriteAnswerToDoc}
          />
        ) : null}
      </div>

      {/* Modals */}
      {modal === 'import' ? (
        <LiteratureImportModal
          folders={folders}
          defaultFolder={filter.kind === 'folder' ? filter.value : (folders[0] ?? defaultFallbackFolder)}
          lang={lang}
          onClose={() => setModal(null)}
          onConfirmImport={handleConfirmImport}
        />
      ) : null}
      {modal === 'newDoc' && activePaper ? (
        <LiteratureNewDocModal
          paper={activePaper}
          lang={lang}
          onClose={() => setModal(null)}
          onCreate={handleCreatePaperDoc}
        />
      ) : null}
      {modal === 'newFolder' ? (
        <LiteratureNewFolderModal
          lang={lang}
          onClose={() => setModal(null)}
          onCreate={handleCreateFolder}
        />
      ) : null}

      {/* Full-viewport pointer shield during active divider drag so PDF/iframe/webview cannot hijack events */}
      {resizingPane ? <div className="lit-resize-shield" aria-hidden="true" /> : null}
    </div>
  )
}
