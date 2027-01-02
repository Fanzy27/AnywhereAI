/**
 * Redesigned File Hub, Collapsible Directory Tree, Integrated Changes, and Single-Bar File Preview.
 *
 * Scheme B (with Changes integrated inside Files):
 * - Single 36px contextual toolbar with in-tab `← →` navigation history, relative path/status,
 *   file actions (source toggle, refresh, copy, download), and a `[◧]` directory tree toggle.
 * - Search-first File Hub: centered pill search bar, clean quick options (Browse Files, Changes,
 *   Deliverables), and Recent files list.
 * - Responsive Directory Tree: side-by-side split pane when the sidebar is wide (>= 580px),
 *   or slide-over drawer when narrow (< 580px).
 * - Preserves all concurrency guards (`sessionGenRef`, `rootSeqRef`, `dirSeqRef`), ancestor-preserving
 *   nested tree filtering (`buildFileTreeRows`), exact A/M badge matching (`resolveFileRowChangeStatus`),
 *   and standalone `OrcaFilePreviewPane` for mobile modals.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type Ref } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ChevronUp,
  Code2,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  FolderSearch,
  GitBranch,
  List,
  ListCollapse,
  ListFilter,
  Loader2,
  MoreVertical,
  PackageCheck,
  Search,
} from 'lucide-react'
import { ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Copy, RefreshCw, X } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useFileReveal } from '../../lib/fileReveal'
import { hasOpenFloatingMenu } from '../../lib/fullscreen'
import { browserAvailable } from '../../lib/browserNative'
import { openDownloadedFile, revealDownloadedFile } from '../../lib/native'
import { cx } from '../../ui'
import {
  buildFileBreadcrumbs,
  canDirGoBack,
  canDirGoForward,
  canNavigateUpPath,
  createDirHistory,
  isSameOrAncestorPath,
  joinDirChild,
  normalizeComparablePath,
  parentPathOf,
  pushDirHistory,
  replaceCurrentDirHistory,
  resolvePreviewSearchMode,
  showRevealLabelKeyForOs,
  stepDirHistory,
  type DirHistoryState,
} from './fileBreadcrumb'
import { BreadcrumbBar } from './BreadcrumbBar'
import { FileTypeIcon, FolderTypeIcon, OsRevealIcon } from './fileIcons'
import { FileContextMenu, type FileContextMenuItem, type FileContextMenuState } from './FileContextMenu'
import { baseName, isBinaryText, type FileOpenRequest } from './model'
import { openFileKey, type DirEntry, type InspectorStore, type OpenFile } from './useInspector'
import {
  patchSessionInspectorUi, readSessionFileViewMode, readSessionInspectorUi, writeSessionFileViewMode,
  type FilePreviewMode,
} from './fileSessionStore'
import { errText, fileReadErrorText } from '../live/errors'
import { classifyFileKind, formatFileBytes, hasSourceToggle, isBinaryViewerKind } from './viewers/fileKind'
import { fetchSessionFileBytes, fileApiBase } from './viewers/fileLoader'
import { RichFilePreview } from './viewers/RichFilePreview'
import { InspectorAnnotationOverlay } from './InspectorAnnotationOverlay'
import { useReviewAnnotationContext, type ReviewAnnotationContextValue } from '../chat/reviewAnnotationContext'
import {
  buildStagedPdfMarks,
  isPdfAnchorValidForFile,
  matchesAnnotationDevice,
  type PdfNormalizedRect,
  type PdfPageMark,
} from '../chat/pdfAnnotationAnchors'
import type { PdfRevealTarget } from './viewers/PdfViewer'
import type { BinaryDownloadState } from './viewers/BinaryViewer'
import { dirnameOfPath, resolveChatFilePath } from '../chat/fileLinks'
import { fetchDocAssetDataUrl } from '../../lib/api/docAssets'
import { imageMimeFromPath } from '../../kernel/docMedia'
import { ChangesTab } from './ChangesTab'
import type { FileHistoryEntry } from './workspaceTabs'

function usePdfReviewMarks(
  reviewCtx: ReviewAnnotationContextValue | null,
  path: string | undefined,
  deviceId: string | undefined,
  isPdf: boolean,
): {
  pdfMarks: readonly PdfPageMark[]
  pdfRevealTarget: PdfRevealTarget | null
  onPdfDocumentLoaded: (info: { fingerprint: string; numPages: number }) => void
  onPdfMarkClick: (mark: PdfPageMark) => void
  onPdfRevealConsumed: (seq: number) => void
} {
  const fpKey = path ? `${deviceId ?? ''}\0${path}` : ''
  const currentFingerprint = isPdf && fpKey ? reviewCtx?.pdfFingerprints[fpKey] : undefined

  const pdfMarks = useMemo<PdfPageMark[]>(() => {
    if (!isPdf || !reviewCtx || !path || !currentFingerprint) return []
    return buildStagedPdfMarks({
      stagedComments: reviewCtx.stagedComments,
      stagedQuoteRefs: reviewCtx.quoteRefs,
      pdfAnchors: reviewCtx.pdfAnchors,
      path,
      deviceId,
      currentFingerprint,
    })
  }, [isPdf, reviewCtx, path, deviceId, currentFingerprint])

  const pdfRevealTarget = useMemo<PdfRevealTarget | null>(() => {
    const jf = reviewCtx?.jumpFlash
    if (!isPdf || !jf || !path || jf.path !== path || jf.page === undefined) return null
    if (!matchesAnnotationDevice(jf.deviceId, deviceId)) return null
    const anchor = jf.anchorId ? reviewCtx.pdfAnchors[jf.anchorId] : undefined
    const validAnchor = isPdfAnchorValidForFile(anchor, path, deviceId, currentFingerprint) ? anchor : undefined
    return {
      page: jf.page,
      seq: jf.seq,
      ...(jf.quote ? { quote: jf.quote } : {}),
      ...(validAnchor ? { rect: validAnchor.rects[0], rects: validAnchor.rects } : {}),
    }
  }, [isPdf, reviewCtx, path, deviceId, currentFingerprint])

  const onPdfDocumentLoaded = useCallback((info: { fingerprint: string; numPages: number }) => {
    if (!path || !info.fingerprint) return
    reviewCtx?.reportPdfDocumentLoaded(path, deviceId, info.fingerprint)
  }, [reviewCtx, path, deviceId])

  const onPdfMarkClick = useCallback((mark: PdfPageMark) => {
    if (!reviewCtx) return
    if (mark.status === 'staged') {
      reviewCtx.requestOpenStagedPopover()
    }
  }, [reviewCtx])

  const onPdfRevealConsumed = useCallback((seq: number) => {
    reviewCtx?.consumeJumpFlash?.(seq)
  }, [reviewCtx])

  return { pdfMarks, pdfRevealTarget, onPdfDocumentLoaded, onPdfMarkClick, onPdfRevealConsumed }
}

const MAX_HTML_INLINE_IMG_BYTES = 4 * 1024 * 1024
const MAX_HTML_INLINE_TEXT_BYTES = 2 * 1024 * 1024
const WIDE_SPLIT_THRESHOLD_PX = 580

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    reader.readAsDataURL(new Blob([copy], { type: mimeType }))
  })
}

const joinPath = (dir: string, name: string): string => joinDirChild(dir, name)

const sortEntries = (entries: readonly DirEntry[]): DirEntry[] =>
  [...entries].sort((a, b) => {
    const aDir = a.kind === 'dir' ? 0 : 1
    const bDir = b.kind === 'dir' ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })

function relativeDisplayPath(fullPath: string, rootPath: string): string {
  if (!rootPath || rootPath === '.' || rootPath === '/') return fullPath
  const cleanRoot = rootPath.replace(/\/+$/, '')
  if (fullPath.startsWith(`${cleanRoot}/`)) return fullPath.slice(cleanRoot.length + 1)
  return fullPath
}

function isPathJumpQuery(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.startsWith('./') || trimmed.startsWith('../')
}

/** One file body (multi-format Orca preview: PDF, images, audio/video, Markdown, CSV, IPYNB, Mermaid, HTML, JSON, code). */
export function FilePreview({ path, text, eof }: { path: string; text: string; eof: boolean }) {
  return <RichFilePreview path={path} text={text} eof={eof} />
}

const MAX_FIND_TEXT_CHARS = 300_000

/** Lightweight floating in-file text find bar (for Code / Text / Source views). */
function PreviewTextFindBar({
  text,
  focusTick,
  onActiveLine,
  onClose,
}: {
  text: string
  focusTick: number
  onActiveLine: (line: number | undefined) => void
  onClose: () => void
}) {
  const t = useT()
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)

  const matchLines = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q || !text) return []
    const searchable = text.length > MAX_FIND_TEXT_CHARS ? text.slice(0, MAX_FIND_TEXT_CHARS) : text
    const lines = searchable.split('\n')
    const hits: number[] = []
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.toLowerCase().includes(q)) {
        hits.push(i + 1)
        if (hits.length >= 500) break
      }
    }
    return hits
  }, [query, text])

  useEffect(() => {
    setActiveIdx(0)
  }, [query, text])

  useEffect(() => {
    if (matchLines.length === 0) {
      onActiveLine(undefined)
      return
    }
    const clamped = Math.min(activeIdx, matchLines.length - 1)
    onActiveLine(matchLines[clamped])
  }, [matchLines, activeIdx, onActiveLine])

  useEffect(() => {
    window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }, [focusTick])

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return
      if (hasOpenFloatingMenu()) return
      ev.preventDefault()
      ev.stopPropagation()
      ev.stopImmediatePropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const step = (delta: -1 | 1) => {
    if (matchLines.length === 0) return
    setActiveIdx((cur) => (cur + delta + matchLines.length) % matchLines.length)
  }

  return (
    <div className="aa-preview-findbar" role="search" data-testid="files-preview-findbar">
      <Search size={12} className="aa-preview-findbar-ic" aria-hidden />
      <input
        ref={inputRef}
        type="text"
        className="aa-preview-findbar-input"
        value={query}
        spellCheck={false}
        placeholder={t('wb.preview.searchPlaceholder')}
        aria-label={t('wb.preview.searchPlaceholder')}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          }
        }}
      />
      {query.trim() && (
        <span className="aa-preview-findbar-count" data-testid="files-preview-find-count">
          {matchLines.length > 0 ? `${Math.min(activeIdx + 1, matchLines.length)}/${matchLines.length}` : t('wb.preview.searchNoMatch')}
        </span>
      )}
      <button
        type="button"
        className="orca-icon-btn"
        disabled={matchLines.length === 0}
        title={t('wb.preview.pdfFindPrev')}
        aria-label={t('wb.preview.pdfFindPrev')}
        onClick={() => step(-1)}
      >
        <ChevronUp size={13} aria-hidden />
      </button>
      <button
        type="button"
        className="orca-icon-btn"
        disabled={matchLines.length === 0}
        title={t('wb.preview.pdfFindNext')}
        aria-label={t('wb.preview.pdfFindNext')}
        onClick={() => step(1)}
      >
        <ChevronDown size={13} aria-hidden />
      </button>
      <button
        type="button"
        className="orca-icon-btn"
        title={t('wb.preview.close')}
        aria-label={t('wb.preview.close')}
        onClick={onClose}
      >
        <X size={12} aria-hidden />
      </button>
    </div>
  )
}

export interface PreviewMoreMenuTabActions {
  onOpenInNewTab?: () => void
}

function buildPreviewOverflowMenuItems(opts: {
  file: OpenFile
  fileReveal: ReturnType<typeof useFileReveal>
  effectiveDeviceId?: string
  isForeignDevice?: boolean
  canToggleSource: boolean
  viewMode: FilePreviewMode
  onToggleSource: () => void
  canCopyContent: boolean
  onCopyContent: () => void
  downloadBusy: boolean
  onDownload: () => void
  canSearch: boolean
  onSearch: () => void
  tabActions?: PreviewMoreMenuTabActions
  t: ReturnType<typeof useT>
}): FileContextMenuItem[] {
  const { file, fileReveal, isForeignDevice = false, t } = opts
  // Fail-closed: Hub-hosted attachments lacking an owning deviceId must NEVER fall back to the session's local deviceId.
  const attachmentOnly = Boolean(file.attachmentId && !file.deviceId)
  const effectiveDeviceId = attachmentOnly ? undefined : opts.effectiveDeviceId
  const revealOverride = attachmentOnly
    ? { deviceId: undefined, attachmentOnly: true }
    : effectiveDeviceId
      ? { deviceId: effectiveDeviceId, attachmentOnly: false, ...(isForeignDevice ? { baseDir: null } : {}) }
      : undefined
  const itemReveal = fileReveal.capabilityFor(revealOverride)
  const revealLabel = t(showRevealLabelKeyForOs(itemReveal.capability.os))

  const primary: FileContextMenuItem[] = [
    ...(!attachmentOnly
      ? [{
          id: 'copy-path',
          label: t('wb.preview.copyPath'),
          icon: <Copy size={15} strokeWidth={1.75} />,
          onSelect: () => { void fileReveal.copyPath(file.path, isForeignDevice ? null : undefined) },
        }]
      : []),
    {
      id: 'download',
      label: opts.downloadBusy ? t('wb.preview.downloading') : t('wb.preview.downloadShort'),
      disabled: opts.downloadBusy,
      icon: opts.downloadBusy ? <Loader2 size={15} strokeWidth={1.75} className="cx-spin" /> : <Download size={15} strokeWidth={1.75} />,
      onSelect: opts.onDownload,
    },
    {
      id: 'search',
      label: t('wb.preview.search'),
      hint: opts.canSearch ? t('wb.preview.search') : t('wb.preview.searchUnavailable'),
      disabled: !opts.canSearch,
      icon: <Search size={15} strokeWidth={1.75} />,
      onSelect: opts.onSearch,
    },
    {
      id: 'reveal',
      label: revealLabel,
      hint: itemReveal.canRevealNative ? revealLabel : itemReveal.hint,
      disabled: !itemReveal.canRevealNative,
      icon: <OsRevealIcon os={itemReveal.capability.os} size={15} />,
      onSelect: () => { void fileReveal.reveal(file.path, revealOverride) },
    },
  ]

  const secondary: FileContextMenuItem[] = []
  if (opts.canToggleSource) {
    secondary.push({
      id: 'toggle-source',
      label: t(opts.viewMode === 'source' ? 'wb.preview.showPreview' : 'wb.preview.showSource'),
      icon: opts.viewMode === 'source' ? <Eye size={14} strokeWidth={1.75} /> : <Code2 size={14} strokeWidth={1.75} />,
      onSelect: opts.onToggleSource,
    })
  }
  if (opts.canCopyContent) {
    secondary.push({
      id: 'copy-content',
      label: t('wb.preview.copyContent'),
      icon: <FileText size={14} strokeWidth={1.75} />,
      onSelect: opts.onCopyContent,
    })
  }
  if (opts.tabActions?.onOpenInNewTab) {
    secondary.push({
      id: 'open-newtab',
      label: t('wb.ws.tabMenu.openInNewTab'),
      icon: <ExternalLink size={14} strokeWidth={1.75} />,
      onSelect: opts.tabActions.onOpenInNewTab,
    })
  }
  if (secondary.length > 0) secondary[0]!.separatorBefore = true

  return [...primary, ...secondary]
}

export interface DirCacheEntry {
  entries: DirEntry[]
  error: string | null
  errorDetails?: Record<string, unknown>
  errorMessage?: string
  loading: boolean
}

export interface TreeRow {
  path: string
  name: string
  kind: DirEntry['kind']
  size?: number
  mtimeMs?: number
  depth: number
  isExpanded: boolean
  isLoading: boolean
  error: string | null
  errorDetails?: Record<string, unknown>
  errorMessage?: string
}

/**
 * Flatten the loaded Explorer directory cache into display rows.
 * When `query` is non-empty, preserves every intermediate ancestor folder of a matching descendant
 * so deeply nested files remain nested at their true depth instead of being orphaned.
 */
export function buildFileTreeRows(opts: {
  dirCache: Readonly<Record<string, DirCacheEntry>>
  expandedDirs: ReadonlySet<string>
  rootPath: string
  showDotfiles: boolean
  query: string
}): TreeRow[] {
  const { dirCache, expandedDirs, rootPath, showDotfiles } = opts
  const q = opts.query.trim().toLowerCase()

  if (q) {
    const collectFiltered = (dirPath: string, depth: number): TreeRow[] => {
      const cached = dirCache[dirPath]
      if (!cached) return []
      const matched: TreeRow[] = []
      for (const entry of cached.entries) {
        if (!showDotfiles && entry.name.startsWith('.')) continue
        const fullPath = joinPath(dirPath, entry.name)
        const isDir = entry.kind === 'dir'
        const childState = isDir ? dirCache[fullPath] : undefined
        const selfMatch = entry.name.toLowerCase().includes(q) || fullPath.toLowerCase().includes(q)
        const descendants = isDir && childState ? collectFiltered(fullPath, depth + 1) : []
        if (selfMatch || descendants.length > 0) {
          matched.push({
            path: fullPath,
            name: entry.name,
            kind: entry.kind,
            depth,
            isExpanded: isDir && (expandedDirs.has(fullPath) || descendants.length > 0),
            isLoading: childState?.loading ?? false,
            error: childState?.error ?? null,
            ...(childState?.errorDetails ? { errorDetails: childState.errorDetails } : {}),
            ...(childState?.errorMessage ? { errorMessage: childState.errorMessage } : {}),
          })
          if (descendants.length > 0) matched.push(...descendants)
        }
      }
      return matched
    }
    return collectFiltered(rootPath, 0)
  }

  const rows: TreeRow[] = []
  const walk = (dirPath: string, depth: number) => {
    const cached = dirCache[dirPath]
    if (!cached) return
    for (const entry of cached.entries) {
      if (!showDotfiles && entry.name.startsWith('.')) continue
      const fullPath = joinPath(dirPath, entry.name)
      const isDir = entry.kind === 'dir'
      const isExpanded = isDir && expandedDirs.has(fullPath)
      const childState = isDir ? dirCache[fullPath] : undefined
      rows.push({
        path: fullPath,
        name: entry.name,
        kind: entry.kind,
        depth,
        isExpanded,
        isLoading: childState?.loading ?? false,
        error: childState?.error ?? null,
        ...(childState?.errorDetails ? { errorDetails: childState.errorDetails } : {}),
        ...(childState?.errorMessage ? { errorMessage: childState.errorMessage } : {}),
      })
      if (isExpanded) walk(fullPath, depth + 1)
    }
  }
  walk(rootPath, 0)
  return rows
}

/** Resolve exact session change badge (`A`/`M`) for a file row without false-positive basename collisions or folder tags. */
export function resolveFileRowChangeStatus(
  changeByPath: ReadonlyMap<string, 'A' | 'M'>,
  rootPath: string,
  row: Pick<TreeRow, 'path' | 'name' | 'kind'>,
): 'A' | 'M' | undefined {
  if (row.kind === 'dir') return undefined
  const cleanRoot = rootPath && rootPath !== '.' ? rootPath.replace(/\/+$/, '') : ''
  const rel = cleanRoot && row.path.startsWith(`${cleanRoot}/`)
    ? row.path.slice(cleanRoot.length + 1)
    : row.path
  const normPath = row.path.replace(/^\.\//, '')
  const normRel = rel.replace(/^\.\//, '')
  return (
    changeByPath.get(row.path)
    ?? changeByPath.get(normPath)
    ?? changeByPath.get(rel)
    ?? changeByPath.get(normRel)
    ?? changeByPath.get(`./${normRel}`)
  )
}

/** Trees longer than this render only the rows in (and near) the viewport. Short trees render every row. */
const TREE_VIRTUAL_MIN_ROWS = 150
const TREE_ROW_ESTIMATE_PX = 27

interface FileTreeRowProps {
  row: TreeRow
  index: number
  status: 'A' | 'M' | undefined
  isCurrent: boolean
  newTabLabel: string
  revealLabel: string
  revealHint: string
  errorText: string | null
  measureRef?: Ref<HTMLDivElement>
  onActivate: (row: TreeRow, ev: MouseEvent) => void
  onOpenNewTab: (path: string) => void
  onReveal: (path: string) => void
  onContextMenu: (row: TreeRow, ev: MouseEvent) => void
  onHover: (row: TreeRow) => void
  onLeave: () => void
}

/** One Explorer row. Memoized with stable handlers so streaming store updates don't re-render every row. */
const FileTreeRow = memo(function FileTreeRow({
  row, index, status, isCurrent, newTabLabel, revealLabel, revealHint, errorText, measureRef, onActivate, onOpenNewTab, onReveal, onContextMenu, onHover, onLeave,
}: FileTreeRowProps) {
  const isDir = row.kind === 'dir'
  return (
    <div
      ref={measureRef}
      data-index={index}
      className={cx('orca-fe-row-wrap', isCurrent && 'is-current-row')}
      onContextMenu={(ev) => onContextMenu(row, ev)}
    >
      <button
        type="button"
        role="treeitem"
        aria-expanded={isDir ? row.isExpanded : undefined}
        aria-selected={isCurrent || undefined}
        data-file-explorer-row=""
        data-kind={row.kind}
        title={row.path}
        className={cx('orca-fe-row', isDir && 'is-dir', isCurrent && 'is-current', status && `has-status-${status.toLowerCase()}`)}
        style={{ paddingLeft: `${row.depth * 14 + 8}px` }}
        onMouseEnter={isDir ? undefined : () => onHover(row)}
        onMouseLeave={onLeave}
        onClick={(ev) => onActivate(row, ev)}
      >
        {isDir ? (
          <>
            {row.isLoading
              ? <Loader2 size={12} className="orca-fe-chev cx-spin" aria-hidden />
              : <ChevronRight size={12} className={cx('orca-fe-chev', row.isExpanded && 'is-open')} aria-hidden />}
            <FolderTypeIcon open={row.isExpanded} size={14} />
          </>
        ) : (
          <>
            <span className="orca-fe-spacer" aria-hidden />
            <FileTypeIcon name={row.name} size={14} />
          </>
        )}
        <span className="orca-fe-row-name">{row.name}</span>
        {status && (
          <span className={cx('orca-sc-status', status === 'A' ? 'is-added' : 'is-modified')} aria-hidden>
            {status}
          </span>
        )}
      </button>
      <div className="aa-fe-row-actions">
        <button
          type="button"
          className="aa-fe-row-act"
          data-testid="tree-row-reveal"
          title={revealHint}
          aria-label={revealLabel}
          onClick={(ev) => {
            ev.stopPropagation()
            onReveal(row.path)
          }}
        >
          <FolderOpen size={11} aria-hidden />
        </button>
        {!isDir && (
          <button
            type="button"
            className="aa-fe-row-act"
            title={newTabLabel}
            aria-label={newTabLabel}
            onClick={(ev) => {
              ev.stopPropagation()
              onOpenNewTab(row.path)
            }}
          >
            <ExternalLink size={11} aria-hidden />
          </button>
        )}
      </div>
      {errorText && (
        <div className="orca-fe-row-err" style={{ paddingLeft: `${(row.depth + 1) * 14 + 8}px` }}>
          {errorText}
        </div>
      )}
    </div>
  )
})

/** Shared preview state (source/preview toggle, download progress, local HTML image resolution). */
function useFilePreviewController(store: InspectorStore, file: OpenFile | undefined) {
  const t = useT()
  const { toast } = useStore()
  const fileKey = file ? openFileKey(file) : ''
  const classified = useMemo(
    () => (file ? classifyFileKind(file.path, file.mimeType) : { kind: 'text' as const, mimeType: 'text/plain' }),
    [file?.path, file?.mimeType],
  )
  const effectiveKind = file?.viewerKind ?? classified.kind
  const canToggleSource = Boolean(file && hasSourceToggle(effectiveKind) && !file.tooLarge && file.text.length > 0)
  const isBinary = isBinaryViewerKind(effectiveKind)
  const sizeText = file?.byteSize !== undefined && file.byteSize > 0 ? formatFileBytes(file.byteSize) : ''
  const [downloadState, setDownloadState] = useState<BinaryDownloadState>({ busy: false })
  const [viewMode, setViewMode] = useState<FilePreviewMode>(() => {
    if (!fileKey) return 'preview'
    const saved = readSessionFileViewMode(store.cacheKey, fileKey)
    if (saved) return saved
    return file?.line !== undefined && canToggleSource ? 'source' : 'preview'
  })

  useEffect(() => {
    setDownloadState({ busy: false })
  }, [fileKey])

  useEffect(() => {
    if (!fileKey) return
    const saved = readSessionFileViewMode(store.cacheKey, fileKey)
    if (saved) {
      setViewMode(saved)
      return
    }
    setViewMode(file?.line !== undefined && canToggleSource ? 'source' : 'preview')
  }, [store.cacheKey, fileKey, file?.line, canToggleSource])

  const toggleViewMode = useCallback(() => {
    if (!fileKey) return
    setViewMode((current) => {
      const next: FilePreviewMode = current === 'preview' ? 'source' : 'preview'
      writeSessionFileViewMode(store.cacheKey, fileKey, next)
      return next
    })
  }, [store.cacheKey, fileKey])

  const handleDownload = useCallback(async () => {
    if (!fileKey) return
    setDownloadState({ busy: true, percent: 0 })
    const res = await store.downloadFile(fileKey, {
      onProgress: (p) => {
        setDownloadState((prev) => (prev.busy ? { ...prev, percent: p.percent, received: p.received, total: p.total } : prev))
      },
    })
    if (res.ok) {
      if (res.savedPath) {
        setDownloadState({ busy: false, percent: 100, savedPath: res.savedPath, savedName: res.name })
        toast(t('wb.preview.downloadSaved', { name: res.name }), { tone: 'ok' })
      } else {
        setDownloadState({ busy: false })
        toast(t('wb.preview.downloadStarted', { name: res.name }))
      }
      return
    }
    const reason = errText(t, res.code, res.details, res.message)
    const fullMsg = t('wb.preview.downloadFailed', { reason })
    setDownloadState({ busy: false, error: fullMsg })
    toast(fullMsg, { tone: 'danger' })
  }, [store, fileKey, toast, t])

  const hasRenderablePayload = Boolean(
    file && (file.text || file.blobUrl || file.pdfBytes || file.pdfRange || file.tooLarge || effectiveKind === 'binary'),
  )

  const storeRef = useRef(store)
  storeRef.current = store

  const resolvePreviewTarget = useCallback(() => {
    if (!file) return undefined
    const resolved = storeRef.current.resolveFileTarget?.(file.deviceId, file.path)
    if (resolved) return resolved.online ? resolved.target : undefined
    return file.deviceId ? ({ kind: 'device' as const, deviceId: file.deviceId }) : undefined
  }, [file?.deviceId, file?.path])

  const resolvedPreviewTarget = file && (effectiveKind === 'html' || effectiveKind === 'markdown')
    ? resolvePreviewTarget()
    : undefined
  const previewTargetKind = typeof resolvedPreviewTarget === 'string' ? 'session' : resolvedPreviewTarget?.kind
  const previewTargetId = typeof resolvedPreviewTarget === 'string'
    ? resolvedPreviewTarget
    : resolvedPreviewTarget?.kind === 'device'
      ? resolvedPreviewTarget.deviceId
      : resolvedPreviewTarget?.sessionId
  const localImageTarget = useMemo(() => {
    if (!previewTargetKind || !previewTargetId) return undefined
    return previewTargetKind === 'device'
      ? ({ kind: 'device' as const, deviceId: previewTargetId })
      : ({ kind: 'session' as const, sessionId: previewTargetId })
  }, [previewTargetKind, previewTargetId])

  const localImageScopeKey = useMemo(() => {
    const scope = store.cacheKey ?? 'demo'
    const base = localImageTarget ? fileApiBase(localImageTarget) : 'offline'
    return `${scope}\u0000${base}`
  }, [store.cacheKey, localImageTarget])

  const resolveHtmlLocalImage = useMemo(() => {
    if (!file || effectiveKind !== 'html') return undefined
    const baseDir = dirnameOfPath(file.path)
    return async (rawSrc: string): Promise<string | null> => {
      if (rawSrc.startsWith('/api/v1/attachments/') || rawSrc.startsWith('/api/v1/docs/assets/')) {
        return fetchDocAssetDataUrl(rawSrc)
      }
      const target = resolvePreviewTarget()
      if (target) {
        try {
          const clean = rawSrc.split('#')[0]!.split('?')[0]!.trim()
          const targetPath = resolveChatFilePath(clean, { baseDir }).path
          const raw = await fetchSessionFileBytes(target, targetPath)
          const mime = (raw.mimeType && raw.mimeType !== 'application/octet-stream' ? raw.mimeType : imageMimeFromPath(targetPath)) ?? ''
          if (raw.size > 0 && raw.size <= MAX_HTML_INLINE_IMG_BYTES && mime.startsWith('image/') && mime !== 'image/svg+xml') {
            return await bytesToDataUrl(raw.bytes, mime)
          }
        } catch {
          // Fall through to Vault asset lookup in case the HTML references a Vault asset.
        }
      }
      return fetchDocAssetDataUrl(rawSrc)
    }
  }, [effectiveKind, file?.path, resolvePreviewTarget])

  const resolveHtmlLocalText = useMemo(() => {
    if (!file || effectiveKind !== 'html') return undefined
    const defaultBaseDir = dirnameOfPath(file.path)
    return async (rawRef: string, baseDir?: string) => {
      const target = resolvePreviewTarget()
      if (!target) return null
      try {
        const clean = rawRef.split('#')[0]!.split('?')[0]!.trim()
        if (!clean) return null
        const targetPath = resolveChatFilePath(clean, { baseDir: baseDir ?? defaultBaseDir }).path
        const raw = await fetchSessionFileBytes(target, targetPath)
        if (raw.size <= 0 || raw.size > MAX_HTML_INLINE_TEXT_BYTES) return null
        const text = new TextDecoder('utf-8', { ignoreBOM: false }).decode(raw.bytes)
        return { path: raw.resolvedPath || targetPath, text }
      } catch {
        return null
      }
    }
  }, [effectiveKind, file?.path, resolvePreviewTarget])

  const handleCopyContent = useCallback(() => {
    if (!file?.text) return
    void copyText(file.text).then((ok) => {
      if (ok) toast(t('wb.preview.copiedContent'))
    })
  }, [file?.text, toast, t])

  return {
    fileKey,
    effectiveKind,
    canToggleSource,
    isBinary,
    sizeText,
    downloadState,
    viewMode,
    toggleViewMode,
    handleDownload,
    handleCopyContent,
    hasRenderablePayload,
    localImageTarget,
    localImageScopeKey,
    resolveHtmlLocalImage,
    resolveHtmlLocalText,
  }
}

/** Standalone Orca File Preview pane (used by mobile Chat & mobile Inbox overlay previews). */
export function OrcaFilePreviewPane({
  store,
  file,
  sessionDeviceId,
  sessionId,
  projectRoot,
  hideBack = false,
}: {
  store: InspectorStore
  file: OpenFile
  sessionDeviceId?: string
  sessionId?: string
  projectRoot?: string
  hideBack?: boolean
}) {
  const t = useT()
  const reviewCtx = useReviewAnnotationContext()
  const ctrl = useFilePreviewController(store, file)
  const attachmentOnly = Boolean(file.attachmentId && !file.deviceId)
  const effectiveDeviceId = attachmentOnly ? undefined : (file.deviceId ?? sessionDeviceId)
  const isForeignDevice = Boolean(file.deviceId && sessionDeviceId && file.deviceId !== sessionDeviceId)
  const fileReveal = useFileReveal({
    deviceId: effectiveDeviceId,
    sessionId,
    attachmentOnly,
  })
  const [pillMenu, setPillMenu] = useState<FileContextMenuState | null>(null)
  const [findTriggerTick, setFindTriggerTick] = useState(0)
  const [textFindOpen, setTextFindOpen] = useState(false)
  const [textFindTick, setTextFindTick] = useState(0)
  const [textFindLine, setTextFindLine] = useState<number | undefined>(undefined)
  const [pendingPdfRects, setPendingPdfRects] = useState<readonly PdfNormalizedRect[]>([])
  const [modalHistory, setModalHistory] = useState<DirHistoryState>(() => createDirHistory(file.path))
  const modalHistoryRef = useRef<DirHistoryState>(modalHistory)
  modalHistoryRef.current = modalHistory
  const modalScopeKey = `${sessionId ?? ''}\u0000${store.cacheKey ?? ''}`
  const prevModalScopeRef = useRef<string>(modalScopeKey)
  const modalSteppingRef = useRef(false)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const pdfReview = usePdfReviewMarks(reviewCtx, file.path, effectiveDeviceId, ctrl.effectiveKind === 'pdf')

  useEffect(() => {
    if (prevModalScopeRef.current !== modalScopeKey) {
      prevModalScopeRef.current = modalScopeKey
      modalSteppingRef.current = false
      const fresh = createDirHistory(file.path)
      modalHistoryRef.current = fresh
      setModalHistory(fresh)
      return
    }
    if (modalSteppingRef.current) {
      modalSteppingRef.current = false
      return
    }
    setModalHistory((prev) => {
      const next = pushDirHistory(prev, file.path)
      modalHistoryRef.current = next
      return next
    })
  }, [modalScopeKey, file.path])

  const stepModalHistory = useCallback((delta: -1 | 1) => {
    const res = stepDirHistory(modalHistoryRef.current, delta)
    if (!res.path) return
    modalSteppingRef.current = true
    modalHistoryRef.current = res.state
    setModalHistory(res.state)
    store.openFile({
      path: res.path,
      ...(file.deviceId ? { deviceId: file.deviceId } : {}),
      ...(file.deviceName ? { deviceName: file.deviceName } : {}),
    }, { inCurrentTab: true })
  }, [store, file.deviceId, file.deviceName])

  const modalParentDir = useMemo(() => {
    if (attachmentOnly || isForeignDevice) return ''
    return buildFileBreadcrumbs(file.path, { projectRoot, attachmentOnly: false }).current?.parentPath || ''
  }, [attachmentOnly, isForeignDevice, file.path, projectRoot])

  const modalSearchMode = useMemo(
    () => resolvePreviewSearchMode({
      kind: ctrl.effectiveKind,
      viewMode: ctrl.viewMode,
      canToggleSource: ctrl.canToggleSource,
      hasText: Boolean(file.text),
      hasPdfContent: Boolean(file.pdfBytes || file.pdfRange),
      tooLarge: file.tooLarge,
      binaryText: Boolean(file.text && isBinaryText(file.text)),
    }),
    [ctrl.effectiveKind, ctrl.viewMode, ctrl.canToggleSource, file.text, file.pdfBytes, file.pdfRange, file.tooLarge],
  )

  useEffect(() => {
    setPillMenu(null)
    setTextFindOpen(false)
    setTextFindLine(undefined)
    setPendingPdfRects([])
  }, [ctrl.fileKey, ctrl.effectiveKind])

  // Close inline text find bar if user switches a dual-mode file back from source to rich preview.
  useEffect(() => {
    if (textFindOpen && ctrl.viewMode !== 'source' && hasSourceToggle(ctrl.effectiveKind)) {
      setTextFindOpen(false)
      setTextFindLine(undefined)
    }
  }, [textFindOpen, ctrl.viewMode, ctrl.effectiveKind])

  const handleRevealCurrent = useCallback(() => {
    void fileReveal.reveal(file.path)
  }, [fileReveal, file.path])

  const handleModalSearch = useCallback(() => {
    if (modalSearchMode === 'pdf' || modalSearchMode === 'csv') {
      setFindTriggerTick((n) => n + 1)
      return
    }
    if (modalSearchMode === 'text-via-source') {
      ctrl.toggleViewMode()
      setTextFindOpen(true)
      setTextFindTick((n) => n + 1)
      return
    }
    if (modalSearchMode === 'text') {
      setTextFindOpen(true)
      setTextFindTick((n) => n + 1)
    }
  }, [modalSearchMode, ctrl])

  const moreMenuOpen = pillMenu?.menuId === 'modal-preview-more'

  const openPillMenu = useCallback((item: OpenFile, x: number, y: number) => {
    const itemKey = openFileKey(item)
    const itemAttachmentOnly = Boolean(item.attachmentId && !item.deviceId)
    const itemDevId = itemAttachmentOnly ? undefined : (item.deviceId ?? sessionDeviceId)
    const itemReveal = fileReveal.capabilityFor({ deviceId: itemDevId, attachmentOnly: itemAttachmentOnly })
    setPillMenu({
      x,
      y,
      items: [
        ...(!itemAttachmentOnly
          ? [
              {
                id: 'copy-path',
                label: t('wb.reveal.copyAbsolutePath'),
                icon: <Copy size={13} />,
                onSelect: () => { void fileReveal.copyPath(item.path) },
              },
              {
                id: 'reveal',
                label: itemReveal.label,
                hint: itemReveal.hint,
                disabled: !itemReveal.canRevealNative,
                icon: <FolderOpen size={13} />,
                onSelect: () => { void fileReveal.reveal(item.path, { deviceId: itemDevId, attachmentOnly: itemAttachmentOnly }) },
              },
            ]
          : []),
        {
          id: 'close-tab',
          label: t('wb.ws.tabMenu.close'),
          icon: <X size={13} />,
          separatorBefore: !itemAttachmentOnly,
          onSelect: () => store.closeFile(itemKey),
        },
        {
          id: 'close-others',
          label: t('wb.ws.tabMenu.closeOthers'),
          disabled: store.files.length <= 1,
          icon: <X size={13} />,
          onSelect: () => {
            for (const other of store.files) {
              const ok = openFileKey(other)
              if (ok !== itemKey) store.closeFile(ok)
            }
            store.setActiveFile(itemKey)
          },
        },
      ],
    })
  }, [fileReveal, sessionDeviceId, store, t])

  const toggleMoreMenu = useCallback(() => {
    if (pillMenu?.menuId === 'modal-preview-more') {
      setPillMenu(null)
      return
    }
    const anchor = moreBtnRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const items = buildPreviewOverflowMenuItems({
      file,
      fileReveal,
      effectiveDeviceId,
      canToggleSource: ctrl.canToggleSource,
      viewMode: ctrl.viewMode,
      onToggleSource: ctrl.toggleViewMode,
      canCopyContent: Boolean(!ctrl.isBinary && file.text && !isBinaryText(file.text)),
      onCopyContent: ctrl.handleCopyContent,
      downloadBusy: ctrl.downloadState.busy,
      onDownload: () => { void ctrl.handleDownload() },
      canSearch: modalSearchMode !== 'none',
      onSearch: handleModalSearch,
      t,
    })
    setPillMenu({
      x: rect.right,
      y: rect.bottom + 6,
      align: 'right',
      anchorEl: anchor,
      variant: 'popover',
      menuId: 'modal-preview-more',
      items,
    })
  }, [pillMenu, file, fileReveal, effectiveDeviceId, ctrl, modalSearchMode, handleModalSearch, t])

  return (
    <div className="cx-file-view orca-fe-preview" data-path={file.path} data-device={file.deviceId || undefined} data-source={file.source}>
      {store.files.length > 1 && (
        <div className="orca-fe-preview-bar">
          {!hideBack && (
            <button
              type="button"
              className="orca-fe-back-btn"
              onClick={() => store.setActiveFile(null)}
              aria-label={t('wb.fe.backToTree')}
              title={t('wb.fe.backToTree')}
            >
              <ChevronLeft size={14} aria-hidden />
              <span>{t('wb.act.explorer')}</span>
            </button>
          )}

          <div className="orca-fe-open-pills" role="tablist" aria-label={t('insp.files.list')}>
            {store.files.map((item) => {
              const itemKey = openFileKey(item)
              const active = itemKey === ctrl.fileKey
              const name = item.title?.trim() || baseName(item.path)
              const tip = item.deviceName ? `${item.deviceName} · ${item.path}` : item.path
              return (
                <span
                  key={itemKey}
                  className={cx('orca-fe-pill', active && 'is-active')}
                  onContextMenu={(ev) => {
                    ev.preventDefault()
                    ev.stopPropagation()
                    openPillMenu(item, ev.clientX, ev.clientY)
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    title={tip}
                    className="orca-fe-pill-main"
                    onClick={() => store.setActiveFile(itemKey)}
                  >
                    <FileTypeIcon name={baseName(item.path)} size={12} />
                    <span>{name}</span>
                  </button>
                  <button
                    type="button"
                    className="orca-fe-pill-x"
                    aria-label={t('insp.files.close', { name })}
                    onClick={() => store.closeFile(itemKey)}
                  >
                    <X size={11} aria-hidden />
                  </button>
                </span>
              )
            })}
          </div>
        </div>
      )}

      <div className="aa-files-bar is-file-preview">
        <div className="aa-files-bar-left">
          <div className="aa-files-nav-group" role="group" aria-label={t('wb.fe.breadcrumbs')}>
            {!hideBack && store.files.length <= 1 && !canDirGoBack(modalHistory) ? (
              <button
                type="button"
                className="orca-icon-btn aa-files-nav-btn"
                data-testid="files-nav-back"
                onClick={() => store.setActiveFile(null)}
                aria-label={t('wb.fe.backToTree')}
                title={t('wb.fe.backToTree')}
              >
                <ChevronLeft size={15} strokeWidth={1.8} aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                className="orca-icon-btn aa-files-nav-btn"
                data-testid="files-nav-back"
                disabled={!canDirGoBack(modalHistory)}
                aria-label={t('wb.fe.historyBack')}
                title={t('wb.fe.historyBack')}
                onClick={() => stepModalHistory(-1)}
              >
                <ChevronLeft size={15} strokeWidth={1.8} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="orca-icon-btn aa-files-nav-btn"
              data-testid="files-nav-forward"
              disabled={!canDirGoForward(modalHistory)}
              aria-label={t('wb.fe.historyForward')}
              title={t('wb.fe.historyForward')}
              onClick={() => stepModalHistory(1)}
            >
              <ChevronRight size={15} strokeWidth={1.8} aria-hidden />
            </button>
            <button
              type="button"
              className="orca-icon-btn aa-files-nav-btn"
              data-testid="files-nav-up"
              disabled={!modalParentDir}
              aria-label={t('wb.fe.parentDir')}
              title={t('wb.fe.parentDir')}
              onClick={() => { if (modalParentDir) store.openDirectory(modalParentDir) }}
            >
              <ArrowUp size={13.5} aria-hidden />
            </button>
          </div>
          <span className="aa-files-nav-sep" aria-hidden />
          <BreadcrumbBar
            path={file.path}
            title={file.title}
            projectRoot={isForeignDevice ? undefined : projectRoot}
            line={file.line}
            deviceName={file.deviceName}
            deviceId={file.deviceId}
            attachmentId={file.attachmentId}
            sizeText={ctrl.sizeText}
            disabled={attachmentOnly || isForeignDevice}
            listDirectory={store.listDirectory}
            onSelectDir={attachmentOnly || isForeignDevice ? undefined : (dirPath) => {
              store.openDirectory(dirPath)
            }}
            onSelectFile={attachmentOnly || isForeignDevice ? undefined : (filePath) => {
              store.openFile({ path: filePath }, { inCurrentTab: true })
            }}
          />
        </div>
        <div className="aa-files-bar-right">
          <button
            ref={moreBtnRef}
            type="button"
            className={cx('orca-icon-btn aa-files-more-btn', moreMenuOpen && 'is-open')}
            data-testid="files-preview-more-btn"
            aria-haspopup="menu"
            aria-expanded={moreMenuOpen}
            aria-label={t('wb.preview.moreActions')}
            title={t('wb.preview.moreActions')}
            onClick={toggleMoreMenu}
          >
            <MoreVertical size={15} strokeWidth={1.75} aria-hidden />
          </button>
          <button
            type="button"
            className="orca-icon-btn"
            data-testid="files-preview-refresh-btn"
            aria-label={t('wb.fe.refreshFile')}
            title={t('wb.fe.refreshFile')}
            disabled={file.loading}
            onClick={() => store.reloadFile(ctrl.fileKey)}
          >
            <RefreshCw size={14} strokeWidth={1.75} className={cx(file.loading && 'cx-spin')} aria-hidden />
          </button>
        </div>
      </div>

      {(file.description || (ctrl.downloadState.error && !ctrl.isBinary && !file.tooLarge) || (file.error && !ctrl.hasRenderablePayload)) && (
        <div className="aa-fe-preview-notices">
          {file.description && (
            <p className="orca-fe-preview-desc">{file.description}</p>
          )}
          {ctrl.downloadState.error && !ctrl.isBinary && !file.tooLarge && (
            <p className="orca-fe-preview-err" role="alert" data-testid="file-download-error">
              {ctrl.downloadState.error}
            </p>
          )}
          {file.error && !ctrl.hasRenderablePayload && (
            <p className="orca-fe-preview-err" role="alert">
              {fileReadErrorText(t, file.error, file.errorDetails, file.errorMessage)}
            </p>
          )}
        </div>
      )}

      <div className="orca-fe-preview-body">
        {textFindOpen && !ctrl.isBinary && file.text && (
          <PreviewTextFindBar
            text={file.text}
            focusTick={textFindTick}
            onActiveLine={setTextFindLine}
            onClose={() => { setTextFindOpen(false); setTextFindLine(undefined) }}
          />
        )}
        {file.loading && !ctrl.hasRenderablePayload
          ? <div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>
          : (
            <InspectorAnnotationOverlay
              path={file.path}
              rawText={file.text}
              viewerKind={ctrl.effectiveKind}
              viewMode={ctrl.viewMode}
              deviceId={effectiveDeviceId}
              onPendingPdfRectsChange={setPendingPdfRects}
              disabled={
                (ctrl.isBinary && ctrl.effectiveKind !== 'pdf')
                || (ctrl.effectiveKind === 'pdf' && Boolean(file.tooLarge || (!file.pdfBytes && !file.pdfRange)))
                || ctrl.effectiveKind === 'image'
                || ctrl.effectiveKind === 'audio'
                || ctrl.effectiveKind === 'video'
                || ((ctrl.effectiveKind === 'html' || ctrl.effectiveKind === 'svg' || ctrl.effectiveKind === 'mermaid') && ctrl.viewMode !== 'source')
              }
            >
              <RichFilePreview
                path={file.path}
                text={file.text}
                eof={file.eof}
                viewerKind={ctrl.effectiveKind}
                mimeType={file.mimeType}
                byteSize={file.byteSize}
                blobUrl={file.blobUrl}
                pdfBytes={file.pdfBytes}
                pdfRange={file.pdfRange}
                tooLarge={file.tooLarge}
                truncated={file.truncated}
                line={textFindLine ?? file.line}
                viewMode={ctrl.viewMode}
                downloadState={ctrl.downloadState}
                onDownload={() => { void ctrl.handleDownload() }}
                onRevealDownloaded={ctrl.downloadState.savedPath ? () => { void revealDownloadedFile(ctrl.downloadState.savedPath!) } : undefined}
                onOpenDownloaded={ctrl.downloadState.savedPath ? () => { void openDownloadedFile(ctrl.downloadState.savedPath!) } : undefined}
                onRevealInOs={handleRevealCurrent}
                revealLabel={fileReveal.label}
                revealHint={fileReveal.hint}
                onOpenLinkedFile={(req) => store.openFile({
                  ...req,
                  ...(file.deviceId ? { deviceId: file.deviceId } : {}),
                  ...(file.deviceName ? { deviceName: file.deviceName } : {}),
                })}
                onOpenExternalUrl={browserAvailable() ? store.openUrl : undefined}
                reloadVersion={file.reloadVersion}
                fileVersionHint={file.etag ?? (file.mtimeMs ? String(file.mtimeMs) : undefined)}
                pdfMarks={pdfReview.pdfMarks}
                pdfPendingRects={pendingPdfRects}
                onPdfDocumentLoaded={pdfReview.onPdfDocumentLoaded}
                onPdfMarkClick={pdfReview.onPdfMarkClick}
                onPdfRevealConsumed={pdfReview.onPdfRevealConsumed}
                imageTarget={ctrl.localImageTarget}
                imageScopeKey={ctrl.localImageScopeKey}
                resolveHtmlLocalImage={ctrl.resolveHtmlLocalImage}
                resolveHtmlLocalText={ctrl.resolveHtmlLocalText}
                onShowSource={ctrl.canToggleSource ? () => { if (ctrl.viewMode !== 'source') ctrl.toggleViewMode() } : undefined}
                findTriggerTick={findTriggerTick}
                pdfRevealTarget={pdfReview.pdfRevealTarget}
              />
            </InspectorAnnotationOverlay>
          )}
      </div>
      <FileContextMenu menu={pillMenu} onClose={() => setPillMenu(null)} />
    </div>
  )
}

export interface FilesTabProps {
  store: InspectorStore
  cwd?: string
  /** Stable project root directory (used to anchor breadcrumbs cleanly across directory switches). */
  projectRoot?: string
  deviceId?: string
  sessionId: string
  visible: boolean
  /** Current navigation entry for this `files` tab (defaults to hub). */
  entry?: FileHistoryEntry
  canGoBack?: boolean
  canGoForward?: boolean
  treeOpen?: boolean
  allowChanges?: boolean
  searchFocusTick?: number
  dirJumpReq?: { id: number; path: string } | null
  onNavigate?: (next: FileHistoryEntry) => void
  onStepHistory?: (delta: -1 | 1) => void
  onToggleTree?: (open?: boolean) => void
  onOpenFile?: (req: FileOpenRequest, opts?: { newTab?: boolean }) => void
  onOpenPresented?: (keyOrPath: string, opts?: { newTab?: boolean }) => void
  tabActions?: PreviewMoreMenuTabActions
  onOpenTabActions?: (anchorRect: DOMRect) => void
}

export function FilesTab({
  store,
  cwd,
  projectRoot,
  deviceId,
  sessionId,
  visible,
  entry = { view: 'hub' },
  canGoBack = false,
  canGoForward = false,
  treeOpen = false,
  allowChanges = true,
  searchFocusTick = 0,
  dirJumpReq = null,
  onNavigate,
  onStepHistory,
  onToggleTree,
  onOpenFile,
  onOpenPresented,
  tabActions,
}: FilesTabProps) {
  const t = useT()
  const explicitProjectRoot = (projectRoot ?? cwd ?? '').trim()
  const initialExplorer = useMemo(() => readSessionInspectorUi(store.cacheKey).explorer, [store.cacheKey])
  const initialRoot = initialExplorer?.rootPath || explicitProjectRoot || '.'
  const [rootPath, setRootPath] = useState<string>(() => initialRoot)
  const [dirHistory, setDirHistory] = useState<DirHistoryState>(() => createDirHistory(initialRoot))
  const [inferredProjectRoot, setInferredProjectRoot] = useState<string | undefined>(() =>
    explicitProjectRoot && explicitProjectRoot !== '.' ? explicitProjectRoot : undefined,
  )
  const [resolvedProjectRoot, setResolvedProjectRoot] = useState<string | undefined>(undefined)
  const [editingRoot, setEditingRoot] = useState(false)
  const [rootDraft, setRootDraft] = useState<string>(() => initialRoot)
  const [filterQuery, setFilterQuery] = useState(() => initialExplorer?.filterQuery ?? '')
  const [hubQuery, setHubQuery] = useState('')
  const [showDotfiles, setShowDotfiles] = useState(() => initialExplorer?.showDotfiles ?? true)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(initialExplorer?.expandedDirs ?? []))
  const [dirCache, setDirCache] = useState<Record<string, DirCacheEntry>>(() => initialExplorer?.dirCache ?? {})
  const [refreshing, setRefreshing] = useState(false)
  const [deliveredOpen, setDeliveredOpen] = useState(() => initialExplorer?.deliveredOpen ?? true)
  const [collapseAllTick, setCollapseAllTick] = useState(0)
  const [isWidePane, setIsWidePane] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null)
  const [previewFindTick, setPreviewFindTick] = useState(0)
  const [textFindOpen, setTextFindOpen] = useState(false)
  const [textFindTick, setTextFindTick] = useState(0)
  const [textFindLine, setTextFindLine] = useState<number | undefined>(undefined)
  const [pendingPdfRects, setPendingPdfRects] = useState<readonly PdfNormalizedRect[]>([])
  const fileReveal = useFileReveal({ deviceId, sessionId, baseDir: rootPath })
  const reviewCtx = useReviewAnnotationContext()
  const fileRevealRef = useRef(fileReveal)
  fileRevealRef.current = fileReveal

  const shellRef = useRef<HTMLDivElement>(null)
  const hubInputRef = useRef<HTMLInputElement>(null)
  const rootInputRef = useRef<HTMLInputElement>(null)
  const treeFilterInputRef = useRef<HTMLInputElement>(null)
  const previewMoreBtnRef = useRef<HTMLButtonElement>(null)
  const sessionGenRef = useRef(0)
  const rootSeqRef = useRef(0)
  const dirSeqRef = useRef(new Map<string, number>())
  const expandedDirsRef = useRef(expandedDirs)
  expandedDirsRef.current = expandedDirs
  const prefetchTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    if (prefetchTimerRef.current !== undefined) window.clearTimeout(prefetchTimerRef.current)
  }, [])
  // Latest store / dirCache for stable callbacks (keeps `loadDir` and row handlers identity-stable across renders).
  const storeRef = useRef(store)
  storeRef.current = store
  const dirCacheRef = useRef(dirCache)
  dirCacheRef.current = dirCache
  const prevSessionKeyRef = useRef<string>(`${sessionId}\u0000${store.cacheKey ?? ''}`)
  const boundCacheKeyRef = useRef<string | null>(store.cacheKey)
  const prevCwdRef = useRef<string | undefined>(explicitProjectRoot || undefined)
  const explicitProjectRootRef = useRef<string>(explicitProjectRoot)
  explicitProjectRootRef.current = explicitProjectRoot
  const rootPathRef = useRef<string>(rootPath)
  rootPathRef.current = rootPath
  const dirHistoryRef = useRef<DirHistoryState>(dirHistory)
  dirHistoryRef.current = dirHistory
  const hasSavedExplorerRef = useRef<boolean>(initialExplorer !== undefined)
  const lastSearchFocusRef = useRef(searchFocusTick)

  // Track pane width to switch smoothly between side-by-side split tree (>= 580px) and slide-over drawer (< 580px).
  useEffect(() => {
    const el = shellRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const w = el.getBoundingClientRect().width
      if (w > 0) {
        setIsWidePane(w >= WIDE_SPLIT_THRESHOLD_PX)
      }
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  // Focus search input when requested (e.g. Cmd/Ctrl+P or clicking search button).
  useEffect(() => {
    if (!visible || searchFocusTick <= lastSearchFocusRef.current) return
    lastSearchFocusRef.current = searchFocusTick
    window.requestAnimationFrame(() => {
      hubInputRef.current?.focus()
      hubInputRef.current?.select()
    })
  }, [visible, searchFocusTick])

  // Close narrow overlay drawer on Escape.
  useEffect(() => {
    if (!visible || !treeOpen || isWidePane) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return
      if (editingRoot) return
      ev.preventDefault()
      onToggleTree?.(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, treeOpen, isWidePane, editingRoot, onToggleTree])

  const loadDir = useCallback(async (dirPath: string, opts?: { setAsRoot?: boolean }) => {
    const target = dirPath.trim() || '.'
    const gen = sessionGenRef.current
    const rootSeq = opts?.setAsRoot ? ++rootSeqRef.current : 0
    const dirSeq = (dirSeqRef.current.get(target) ?? 0) + 1
    dirSeqRef.current.set(target, dirSeq)
    setDirCache((prev) => ({
      ...prev,
      [target]: { entries: prev[target]?.entries ?? [], error: null, loading: true },
    }))
    const res = await storeRef.current.listDirectory(target)
    if (gen !== sessionGenRef.current || dirSeqRef.current.get(target) !== dirSeq) return
    if (res.ok) {
      const resolved = res.path || target
      if (resolved !== target) {
        dirSeqRef.current.set(resolved, (dirSeqRef.current.get(resolved) ?? 0) + 1)
      }
      const sorted = sortEntries(res.entries)
      setDirCache((prev) => ({
        ...prev,
        [target]: { entries: sorted, error: null, loading: false },
        ...(resolved !== target ? { [resolved]: { entries: sorted, error: null, loading: false } } : {}),
      }))
      if (opts?.setAsRoot && rootSeq === rootSeqRef.current) {
        setRootPath(resolved)
        setRootDraft(resolved)
        setDirHistory((prev) => {
          const next = replaceCurrentDirHistory(prev, resolved)
          dirHistoryRef.current = next
          return next
        })
        const curExplicit = explicitProjectRootRef.current
        if ((!curExplicit || curExplicit === '.') && target === '.' && resolved && resolved !== '.') {
          setInferredProjectRoot((prev) => prev ?? resolved)
        } else if (
          curExplicit
          && curExplicit !== '.'
          && resolved
          && normalizeComparablePath(target) === normalizeComparablePath(curExplicit)
          && normalizeComparablePath(resolved) !== normalizeComparablePath(curExplicit)
        ) {
          setResolvedProjectRoot(resolved)
        }
      }
      return
    }
    setDirCache((prev) => ({
      ...prev,
      [target]: {
        entries: [],
        error: res.error,
        ...(res.errorDetails ? { errorDetails: res.errorDetails } : {}),
        ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        loading: false,
      },
    }))
  }, [])

  // Restore saved Explorer state when switching sessions on a mounted FilesTab; adopt newly resolved cwd only if untouched.
  useEffect(() => {
    const sessionKey = `${sessionId}\u0000${store.cacheKey ?? ''}`
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey
      sessionGenRef.current += 1
      rootSeqRef.current += 1
      dirSeqRef.current.clear()
      boundCacheKeyRef.current = store.cacheKey
      prevCwdRef.current = explicitProjectRoot || undefined
      const saved = readSessionInspectorUi(store.cacheKey).explorer
      hasSavedExplorerRef.current = saved !== undefined
      const nextRoot = saved?.rootPath || explicitProjectRoot || '.'
      setRootPath(nextRoot)
      setRootDraft(nextRoot)
      const nextDirHist = createDirHistory(nextRoot)
      dirHistoryRef.current = nextDirHist
      setDirHistory(nextDirHist)
      setInferredProjectRoot(explicitProjectRoot && explicitProjectRoot !== '.' ? explicitProjectRoot : undefined)
      setResolvedProjectRoot(undefined)
      setEditingRoot(false)
      setFilterQuery(saved?.filterQuery ?? '')
      setHubQuery('')
      setShowDotfiles(saved?.showDotfiles ?? true)
      setExpandedDirs(new Set(saved?.expandedDirs ?? []))
      setDirCache(saved?.dirCache ?? {})
      setDeliveredOpen(saved?.deliveredOpen ?? true)
      return
    }
    const nextExplicit = explicitProjectRoot || undefined
    if (prevCwdRef.current !== nextExplicit) {
      const prevDefault = prevCwdRef.current || '.'
      prevCwdRef.current = nextExplicit
      const nextRoot = nextExplicit || '.'
      setInferredProjectRoot(nextExplicit && nextExplicit !== '.' ? nextExplicit : undefined)
      setResolvedProjectRoot(undefined)
      if (rootPathRef.current === '.' || rootPathRef.current === prevDefault) {
        sessionGenRef.current += 1
        rootSeqRef.current += 1
        dirSeqRef.current.clear()
        setRootPath(nextRoot)
        setRootDraft(nextRoot)
        const nextDirHist = createDirHistory(nextRoot)
      dirHistoryRef.current = nextDirHist
      setDirHistory(nextDirHist)
        setEditingRoot(false)
        setExpandedDirs(new Set())
        setDirCache({})
      }
    }
  }, [sessionId, store.cacheKey, explicitProjectRoot])

  // Persist non-default Explorer state (plus in-memory dirCache) per session.
  useEffect(() => {
    if (boundCacheKeyRef.current !== store.cacheKey) return
    const defaultRoot = explicitProjectRoot || '.'
    const isCustomized =
      (rootPath !== defaultRoot && rootPath !== '.')
      || filterQuery !== ''
      || !showDotfiles
      || expandedDirs.size > 0
      || !deliveredOpen
    if (!isCustomized && !hasSavedExplorerRef.current && Object.keys(dirCache).length === 0) return
    if (isCustomized) hasSavedExplorerRef.current = true
    patchSessionInspectorUi(store.cacheKey, {
      explorer: {
        viewMode: 'tree',
        ...(rootPath && rootPath !== '.' ? { rootPath } : {}),
        filterQuery,
        showDotfiles,
        expandedDirs: [...expandedDirs],
        deliveredOpen,
        openEditorsOpen: true,
        dirCache,
      },
    })
  }, [store.cacheKey, cwd, rootPath, filterQuery, showDotfiles, expandedDirs, deliveredOpen, dirCache])

  // Auto-load root directory and restored expanded subdirs when FilesTab becomes visible.
  useEffect(() => {
    if (!visible) return
    if (dirCache[rootPath] === undefined) {
      void loadDir(rootPath, { setAsRoot: true })
    }
    for (const dir of expandedDirs) {
      if (dirCache[dir] === undefined) void loadDir(dir)
    }
  }, [visible, rootPath, expandedDirs, dirCache, loadDir])

  useEffect(() => {
    if (editingRoot) {
      window.requestAnimationFrame(() => {
        rootInputRef.current?.focus()
        rootInputRef.current?.select()
      })
    }
  }, [editingRoot])

  const changeByPath = useMemo(() => {
    const map = new Map<string, 'A' | 'M'>()
    for (const c of store.changes) {
      const status = c.isNew ? 'A' : 'M'
      map.set(c.path, status)
      const norm = c.path.replace(/^\.\//, '')
      if (norm !== c.path) map.set(norm, status)
    }
    return map
  }, [store.changes])

  const changeTotals = useMemo(() => {
    let added = 0
    let removed = 0
    for (const c of store.changes) {
      added += c.added
      removed += c.removed
    }
    return { added, removed }
  }, [store.changes])

  const latestPresented = useMemo(() => {
    const byKey = new Map<string, (typeof store.presented)[number]>()
    for (const item of store.presented) {
      const k = openFileKey(item)
      const prev = byKey.get(k)
      if (!prev || item.at >= prev.at) byKey.set(k, item)
    }
    return [...byKey.values()]
  }, [store.presented])

  const jumpToRoot = useCallback((nextPath: string, opts?: { recordHistory?: boolean }) => {
    const cleaned = nextPath.trim()
    if (!cleaned) return
    setEditingRoot(false)
    setRootPath(cleaned)
    setRootDraft(cleaned)
    if (opts?.recordHistory !== false) {
      const next = pushDirHistory(dirHistoryRef.current, cleaned)
      dirHistoryRef.current = next
      setDirHistory(next)
    }
    setExpandedDirs(new Set())
    void loadDir(cleaned, { setAsRoot: true })
  }, [loadDir])

  const stepDirNav = useCallback((delta: -1 | 1) => {
    const res = stepDirHistory(dirHistoryRef.current, delta)
    if (!res.path) return
    dirHistoryRef.current = res.state
    setDirHistory(res.state)
    jumpToRoot(res.path, { recordHistory: false })
  }, [jumpToRoot])

  const handleBreadcrumbDirLoaded = useCallback((requestedPath: string, resolvedPath: string, entries: DirEntry[]) => {
    setDirCache((prev) => ({
      ...prev,
      [requestedPath]: { entries, error: null, loading: false },
      ...(resolvedPath !== requestedPath ? { [resolvedPath]: { entries, error: null, loading: false } } : {}),
    }))
  }, [])

  const lastPendingDirId = useRef(store.pendingDir?.id ?? 0)
  useEffect(() => {
    if (store.pendingDir && store.pendingDir.id > lastPendingDirId.current) {
      lastPendingDirId.current = store.pendingDir.id
      jumpToRoot(store.pendingDir.path)
    }
  }, [store.pendingDir, jumpToRoot])

  const lastDirJumpId = useRef(0)
  useEffect(() => {
    if (dirJumpReq && dirJumpReq.id > lastDirJumpId.current) {
      lastDirJumpId.current = dirJumpReq.id
      jumpToRoot(dirJumpReq.path)
    }
  }, [dirJumpReq, jumpToRoot])

  const handleToggleDir = useCallback((dirPath: string) => {
    const willExpand = !expandedDirsRef.current.has(dirPath)
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
    const cached = dirCacheRef.current[dirPath]
    if (willExpand && (!cached || cached.error)) {
      void loadDir(dirPath)
    }
  }, [loadDir])

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const targets = [rootPath, ...expandedDirs]
      await Promise.all(targets.map((p) => loadDir(p)))
    } finally {
      setRefreshing(false)
    }
  }, [rootPath, expandedDirs, loadDir])

  const handleCollapseAll = useCallback(() => {
    setExpandedDirs(new Set())
  }, [])

  const triggerOpenFile = useCallback((req: FileOpenRequest, newTab = false) => {
    if (onOpenFile) onOpenFile(req, { newTab })
    else store.openFile(req, { inCurrentTab: !newTab })
    if (!newTab && !isWidePane && treeOpen) {
      onToggleTree?.(false)
    }
  }, [onOpenFile, store, isWidePane, treeOpen, onToggleTree])

  const triggerOpenPresented = useCallback((keyOrPath: string, newTab = false) => {
    if (onOpenPresented) onOpenPresented(keyOrPath, { newTab })
    else store.openPresented(keyOrPath, { inCurrentTab: !newTab })
    if (!newTab && !isWidePane && treeOpen) {
      onToggleTree?.(false)
    }
  }, [onOpenPresented, store, isWidePane, treeOpen, onToggleTree])

  const handleRowOpenClick = (req: FileOpenRequest, ev?: MouseEvent) => {
    triggerOpenFile(req, Boolean(ev?.metaKey || ev?.ctrlKey))
  }

  // Active file when this tab is positioned on a file entry.
  const activeFile = useMemo(() => {
    if (entry.view !== 'file') return undefined
    return store.files.find((f) => openFileKey(f) === entry.fileKey || f.path === entry.path)
  }, [entry, store.files])

  // If this tab points to a file entry that wasn't loaded into `store.files` yet (e.g. restored after reload), trigger fetch once.
  const autoFetchRef = useRef<string | null>(null)
  useEffect(() => {
    if (!visible || entry.view !== 'file') return
    if (activeFile) {
      autoFetchRef.current = null
      return
    }
    const sig = `${store.cacheKey ?? ''}:${entry.fileKey}`
    if (autoFetchRef.current === sig) return
    autoFetchRef.current = sig
    store.openFile({ path: entry.path, ...(entry.title ? { title: entry.title } : {}) }, { inCurrentTab: true })
  }, [visible, entry, activeFile, store])

  const ctrl = useFilePreviewController(store, activeFile)
  const activeAttachmentOnly = Boolean(activeFile?.attachmentId && !activeFile?.deviceId)
  const activeEffectiveDeviceId = activeAttachmentOnly ? undefined : (activeFile?.deviceId ?? deviceId)
  const pdfReview = usePdfReviewMarks(
    reviewCtx,
    activeFile?.path,
    activeEffectiveDeviceId,
    ctrl.effectiveKind === 'pdf',
  )
  useEffect(() => {
    setPendingPdfRects([])
  }, [ctrl.fileKey, ctrl.effectiveKind])

  // Tree rows for the directory drawer/split pane.
  const treeQuery = filterQuery.trim().toLowerCase()
  const treeRows = useMemo(
    () => buildFileTreeRows({ dirCache, expandedDirs, rootPath, showDotfiles, query: treeQuery }),
    [dirCache, expandedDirs, rootPath, showDotfiles, treeQuery],
  )

  const triggerOpenFileRef = useRef(triggerOpenFile)
  triggerOpenFileRef.current = triggerOpenFile
  const clearPrefetch = useCallback(() => {
    if (prefetchTimerRef.current !== undefined) {
      window.clearTimeout(prefetchTimerRef.current)
      prefetchTimerRef.current = undefined
    }
  }, [])
  const onRowHover = useCallback((row: TreeRow) => {
    if (!storeRef.current.prefetchFile) return
    clearPrefetch()
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = undefined
      storeRef.current.prefetchFile?.({
        path: row.path,
        ...(row.size !== undefined ? { byteSize: row.size } : {}),
        ...(row.mtimeMs !== undefined ? { mtimeMs: row.mtimeMs } : {}),
        kind: row.kind,
      })
    }, 120)
  }, [clearPrefetch])
  const onRowActivate = useCallback((row: TreeRow, ev: MouseEvent) => {
    clearPrefetch()
    if (row.kind === 'dir') handleToggleDir(row.path)
    else triggerOpenFileRef.current({ path: row.path }, Boolean(ev.metaKey || ev.ctrlKey))
  }, [clearPrefetch, handleToggleDir])
  const onRowOpenNewTab = useCallback((path: string) => triggerOpenFileRef.current({ path }, true), [])
  const onRowReveal = useCallback((path: string) => {
    void fileRevealRef.current.reveal(path)
  }, [])
  const onRowContextMenu = useCallback((row: TreeRow, ev: MouseEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    const isDir = row.kind === 'dir'
    const curReveal = fileRevealRef.current
    setCtxMenu({
      x: ev.clientX,
      y: ev.clientY,
      items: isDir
        ? [
            {
              id: 'copy-path',
              label: t('wb.reveal.copyAbsolutePath'),
              icon: <Copy size={13} />,
              onSelect: () => { void fileRevealRef.current.copyPath(row.path) },
            },
            {
              id: 'toggle-dir',
              label: t('wb.reveal.openDir'),
              icon: <FolderOpen size={13} />,
              onSelect: () => handleToggleDir(row.path),
            },
            {
              id: 'set-root',
              label: t('wb.reveal.setAsRoot'),
              icon: <FolderSearch size={13} />,
              onSelect: () => jumpToRoot(row.path),
            },
            {
              id: 'reveal',
              label: curReveal.label,
              hint: curReveal.hint,
              disabled: !curReveal.canRevealNative,
              icon: <FolderOpen size={13} />,
              separatorBefore: true,
              onSelect: () => { void fileRevealRef.current.reveal(row.path) },
            },
          ]
        : [
            {
              id: 'copy-path',
              label: t('wb.reveal.copyAbsolutePath'),
              icon: <Copy size={13} />,
              onSelect: () => { void fileRevealRef.current.copyPath(row.path) },
            },
            {
              id: 'open',
              label: t('wb.reveal.openFile'),
              icon: <Eye size={13} />,
              onSelect: () => triggerOpenFileRef.current({ path: row.path }, false),
            },
            {
              id: 'open-newtab',
              label: t('wb.fe.openInNewTab'),
              icon: <ExternalLink size={13} />,
              onSelect: () => triggerOpenFileRef.current({ path: row.path }, true),
            },
            {
              id: 'reveal',
              label: curReveal.label,
              hint: curReveal.hint,
              disabled: !curReveal.canRevealNative,
              icon: <FolderOpen size={13} />,
              separatorBefore: true,
              onSelect: () => { void fileRevealRef.current.reveal(row.path) },
            },
          ],
    })
  }, [t, handleToggleDir, jumpToRoot])
  const openHubItemMenu = useCallback((
    item: { path: string; kind?: 'file' | 'dir'; presentedKey?: string; deviceId?: string; deviceName?: string; attachmentId?: string },
    ev: MouseEvent,
  ) => {
    ev.preventDefault()
    ev.stopPropagation()
    const isDir = item.kind === 'dir'
    const override = item.deviceId || item.attachmentId
      ? { deviceId: item.deviceId, attachmentOnly: Boolean(item.attachmentId && !item.deviceId) }
      : undefined
    const itemReveal = fileRevealRef.current.capabilityFor(override)
    setCtxMenu({
      x: ev.clientX,
      y: ev.clientY,
      items: isDir
        ? [
            {
              id: 'copy-path',
              label: t('wb.reveal.copyAbsolutePath'),
              icon: <Copy size={13} />,
              onSelect: () => { void fileRevealRef.current.copyPath(item.path) },
            },
            {
              id: 'set-root',
              label: t('wb.reveal.setAsRoot'),
              icon: <FolderSearch size={13} />,
              onSelect: () => { jumpToRoot(item.path); onToggleTree?.(true) },
            },
            {
              id: 'reveal',
              label: itemReveal.label,
              hint: itemReveal.hint,
              disabled: !itemReveal.canRevealNative,
              icon: <FolderOpen size={13} />,
              separatorBefore: true,
              onSelect: () => { void fileRevealRef.current.reveal(item.path, override) },
            },
          ]
        : [
            ...(!(item.attachmentId && !item.deviceId)
              ? [{
                  id: 'copy-path',
                  label: t('wb.reveal.copyAbsolutePath'),
                  icon: <Copy size={13} />,
                  onSelect: () => { void fileRevealRef.current.copyPath(item.path) },
                }]
              : []),
            {
              id: 'open',
              label: t('wb.reveal.openFile'),
              icon: <Eye size={13} />,
              onSelect: () => {
                if (item.presentedKey) triggerOpenPresented(item.presentedKey, false)
                else triggerOpenFile({
                  path: item.path,
                  ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                  ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                  ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
                }, false)
              },
            },
            {
              id: 'open-newtab',
              label: t('wb.fe.openInNewTab'),
              icon: <ExternalLink size={13} />,
              onSelect: () => {
                if (item.presentedKey) triggerOpenPresented(item.presentedKey, true)
                else triggerOpenFile({
                  path: item.path,
                  ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                  ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                  ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
                }, true)
              },
            },
            {
              id: 'reveal',
              label: itemReveal.label,
              hint: itemReveal.hint,
              disabled: !itemReveal.canRevealNative,
              icon: <FolderOpen size={13} />,
              separatorBefore: true,
              onSelect: () => { void fileRevealRef.current.reveal(item.path, override) },
            },
          ],
    })
  }, [t, jumpToRoot, onToggleTree, triggerOpenPresented, triggerOpenFile])
  const newTabLabel = t('wb.fe.openInNewTab')

  // Virtualize long trees (a few hundred expanded entries made every keystroke/stream tick re-render them all).
  const treeScrollRef = useRef<HTMLDivElement>(null)
  const virtualTree = treeRows.length > TREE_VIRTUAL_MIN_ROWS
  const treeVirtualizer = useVirtualizer({
    enabled: virtualTree,
    count: virtualTree ? treeRows.length : 0,
    getScrollElement: () => treeScrollRef.current,
    estimateSize: () => TREE_ROW_ESTIMATE_PX,
    overscan: 16,
    getItemKey: (index) => treeRows[index]?.path ?? index,
  })

  // Live search matches for the centered File Hub pill input.
  const normalizedHubQuery = hubQuery.trim().toLowerCase()
  const hubMatches = useMemo(() => {
    if (!normalizedHubQuery) return []
    const results: Array<{
      key: string
      path: string
      name: string
      hint: string
      kind: 'file' | 'dir'
      status?: 'A' | 'M'
      isDelivered?: boolean
      presentedKey?: string
    }> = []
    const seen = new Set<string>()
    const add = (item: (typeof results)[number]) => {
      if (seen.has(item.key)) return
      seen.add(item.key)
      results.push(item)
    }

    for (const p of latestPresented) {
      const name = p.title?.trim() || baseName(p.path)
      const hint = p.deviceName ? `${p.deviceName} · ${p.path}` : relativeDisplayPath(p.path, rootPath)
      if (
        name.toLowerCase().includes(normalizedHubQuery)
        || p.path.toLowerCase().includes(normalizedHubQuery)
        || (p.description?.toLowerCase().includes(normalizedHubQuery) ?? false)
      ) {
        add({ key: `pres:${openFileKey(p)}`, path: p.path, name, hint, kind: 'file', isDelivered: true, presentedKey: openFileKey(p) })
      }
    }

    for (const f of store.files) {
      const name = f.title?.trim() || baseName(f.path)
      if (name.toLowerCase().includes(normalizedHubQuery) || f.path.toLowerCase().includes(normalizedHubQuery)) {
        const status = resolveFileRowChangeStatus(changeByPath, rootPath, { path: f.path, name: baseName(f.path), kind: 'file' })
        add({ key: `file:${f.path}`, path: f.path, name, hint: relativeDisplayPath(f.path, rootPath), kind: 'file', status })
      }
    }

    for (const c of store.changes) {
      const name = baseName(c.path)
      if (name.toLowerCase().includes(normalizedHubQuery) || c.path.toLowerCase().includes(normalizedHubQuery)) {
        add({
          key: `file:${c.path}`,
          path: c.path,
          name,
          hint: relativeDisplayPath(c.path, rootPath),
          kind: 'file',
          status: c.isNew ? 'A' : 'M',
        })
      }
    }

    const loadedRows = buildFileTreeRows({
      dirCache,
      expandedDirs,
      rootPath,
      showDotfiles: true,
      query: normalizedHubQuery,
    })
    for (const row of loadedRows) {
      const rowKey = row.kind === 'dir' ? `dir:${row.path}` : `file:${row.path}`
      const status = resolveFileRowChangeStatus(changeByPath, rootPath, row)
      add({
        key: rowKey,
        path: row.path,
        name: row.name,
        hint: relativeDisplayPath(row.path, rootPath),
        kind: row.kind === 'dir' ? 'dir' : 'file',
        status,
      })
      if (results.length >= 30) break
    }
    return results
  }, [normalizedHubQuery, latestPresented, store.files, store.changes, dirCache, expandedDirs, rootPath, changeByPath])

  // Recent / suggested files for the File Hub's "最近" list.
  const recentFiles = useMemo(() => {
    const out: Array<{
      key: string
      openKey?: string
      path: string
      name: string
      hint: string
      status?: 'A' | 'M'
      closable?: boolean
      deviceId?: string
      deviceName?: string
      attachmentId?: string
    }> = []
    const seen = new Set<string>()

    // 1. User/session open files (most recent first).
    const sortedOpen = [...store.files].sort((a, b) => b.at - a.at)
    for (const f of sortedOpen) {
      const fk = openFileKey(f)
      if (seen.has(fk) || seen.has(f.path)) continue
      seen.add(fk)
      seen.add(f.path)
      const name = f.title?.trim() || baseName(f.path)
      const hint = f.deviceName ? `${f.deviceName} · ${f.path}` : relativeDisplayPath(f.path, rootPath)
      const status = resolveFileRowChangeStatus(changeByPath, rootPath, { path: f.path, name: baseName(f.path), kind: 'file' })
      out.push({
        key: fk,
        openKey: fk,
        path: f.path,
        name,
        hint,
        status,
        closable: true,
        deviceId: f.deviceId,
        deviceName: f.deviceName,
        attachmentId: f.attachmentId,
      })
    }

    // 2. Changed files not already listed.
    for (const c of store.changes) {
      if (seen.has(c.path)) continue
      seen.add(c.path)
      out.push({
        key: `chg:${c.path}`,
        path: c.path,
        name: baseName(c.path),
        hint: relativeDisplayPath(c.path, rootPath),
        status: c.isNew ? 'A' : 'M',
      })
      if (out.length >= 8) break
    }

    // 3. Fallback: top-level files in root directory so a brand-new session still has quick clickable files.
    if (out.length === 0) {
      const rootEntries = dirCache[rootPath]?.entries ?? []
      for (const e of rootEntries) {
        if (e.kind !== 'file' || (!showDotfiles && e.name.startsWith('.'))) continue
        const full = joinPath(rootPath, e.name)
        if (seen.has(full)) continue
        seen.add(full)
        out.push({
          key: `root:${full}`,
          path: full,
          name: e.name,
          hint: e.name,
        })
        if (out.length >= 6) break
      }
    }
    return out.slice(0, 10)
  }, [store.files, store.changes, dirCache, rootPath, showDotfiles, changeByPath])

  const rootCache = dirCache[rootPath]
  const rootLabel = rootPath === '.' ? t('wb.fe.workspace') : rootPath === '/' ? '/' : baseName(rootPath)
  const canGoUp = canNavigateUpPath(rootPath)
  const canTreeBack = canDirGoBack(dirHistory)
  const canTreeForward = canDirGoForward(dirHistory)
  const stableProjectRoot = (explicitProjectRoot && explicitProjectRoot !== '.') ? explicitProjectRoot : inferredProjectRoot
  const projectRootAliases = useMemo(
    () => (resolvedProjectRoot && stableProjectRoot && normalizeComparablePath(resolvedProjectRoot) !== normalizeComparablePath(stableProjectRoot)
      ? [resolvedProjectRoot]
      : undefined),
    [resolvedProjectRoot, stableProjectRoot],
  )
  const showSplitTree = treeOpen && isWidePane
  const showOverlayTree = treeOpen && !isWidePane

  const activeFileForeignDevice = Boolean(activeFile?.deviceId && activeFile.deviceId !== deviceId)
  const activeFileParentDir = useMemo(() => {
    if (entry.view !== 'file' || !activeFile || activeFileForeignDevice || activeAttachmentOnly) return ''
    const crumb = buildFileBreadcrumbs(activeFile.path, {
      projectRoot: stableProjectRoot,
      projectRootAliases,
      attachmentOnly: false,
    })
    return crumb.current?.parentPath || ''
  }, [entry.view, activeFile, activeFileForeignDevice, activeAttachmentOnly, stableProjectRoot, projectRootAliases])
  const isTreeAtOrAboveActiveParent = Boolean(
    entry.view === 'file'
    && treeOpen
    && activeFileParentDir
    && isSameOrAncestorPath(rootPath, activeFileParentDir),
  )
  const canTopBarUp = entry.view === 'file'
    ? Boolean(activeFileParentDir) && (!isTreeAtOrAboveActiveParent || canNavigateUpPath(rootPath))
    : entry.view === 'hub'
      ? canGoUp
      : false

  const canTopBarBack = entry.view === 'hub' ? (canTreeBack || canGoBack) : canGoBack
  const canTopBarForward = entry.view === 'hub' ? (canTreeForward || canGoForward) : canGoForward

  const handleTopBarBack = useCallback(() => {
    if (entry.view === 'hub') {
      if (canTreeBack) {
        stepDirNav(-1)
        return
      }
      if (canGoBack) onStepHistory?.(-1)
      return
    }
    onStepHistory?.(-1)
  }, [entry.view, canTreeBack, canGoBack, stepDirNav, onStepHistory])

  const handleTopBarForward = useCallback(() => {
    if (entry.view === 'hub') {
      if (canTreeForward) {
        stepDirNav(1)
        return
      }
      if (canGoForward) onStepHistory?.(1)
      return
    }
    onStepHistory?.(1)
  }, [entry.view, canTreeForward, canGoForward, stepDirNav, onStepHistory])

  const handleTopBarUp = useCallback(() => {
    if (entry.view === 'file' && activeFileParentDir) {
      if (isTreeAtOrAboveActiveParent) {
        if (canNavigateUpPath(rootPath)) {
          jumpToRoot(parentPathOf(rootPath))
        }
      } else {
        jumpToRoot(activeFileParentDir)
      }
      onToggleTree?.(true)
      return
    }
    if (entry.view === 'hub' && canNavigateUpPath(rootPath)) {
      jumpToRoot(parentPathOf(rootPath))
      onToggleTree?.(true)
    }
  }, [entry.view, activeFileParentDir, isTreeAtOrAboveActiveParent, rootPath, jumpToRoot, onToggleTree])

  const previewSearchMode = useMemo(
    () => (activeFile
      ? resolvePreviewSearchMode({
          kind: ctrl.effectiveKind,
          viewMode: ctrl.viewMode,
          canToggleSource: ctrl.canToggleSource,
          hasText: Boolean(activeFile.text),
          hasPdfContent: Boolean(activeFile.pdfBytes || activeFile.pdfRange),
          tooLarge: activeFile.tooLarge,
          binaryText: Boolean(activeFile.text && isBinaryText(activeFile.text)),
        })
      : 'none'),
    [activeFile, ctrl.effectiveKind, ctrl.viewMode, ctrl.canToggleSource],
  )

  useEffect(() => {
    setTextFindOpen(false)
    setTextFindLine(undefined)
  }, [ctrl.fileKey, entry.view])

  // Auto-close portaled context/overflow menu when switching files, tabs, views, sessions, or hiding the pane.
  useEffect(() => {
    setCtxMenu(null)
  }, [visible, entry.view, ctrl.fileKey, sessionId, treeOpen])

  // Close inline text find bar if user switches a dual-mode file back from source to rich preview.
  useEffect(() => {
    if (textFindOpen && ctrl.viewMode !== 'source' && hasSourceToggle(ctrl.effectiveKind)) {
      setTextFindOpen(false)
      setTextFindLine(undefined)
    }
  }, [textFindOpen, ctrl.viewMode, ctrl.effectiveKind])

  const handlePreviewSearch = useCallback(() => {
    if (!activeFile) return
    if (previewSearchMode === 'pdf' || previewSearchMode === 'csv') {
      setPreviewFindTick((n) => n + 1)
      return
    }
    if (previewSearchMode === 'text-via-source') {
      ctrl.toggleViewMode()
      setTextFindOpen(true)
      setTextFindTick((n) => n + 1)
      return
    }
    if (previewSearchMode === 'text') {
      setTextFindOpen(true)
      setTextFindTick((n) => n + 1)
    }
  }, [activeFile, previewSearchMode, ctrl])

  const previewMoreMenuOpen = ctxMenu?.menuId === 'files-preview-more'

  const togglePreviewMoreMenu = useCallback(() => {
    if (!activeFile) return
    if (ctxMenu?.menuId === 'files-preview-more') {
      setCtxMenu(null)
      return
    }
    const anchor = previewMoreBtnRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const attachmentOnly = Boolean(activeFile.attachmentId && !activeFile.deviceId)
    const items = buildPreviewOverflowMenuItems({
      file: activeFile,
      fileReveal: fileRevealRef.current,
      effectiveDeviceId: attachmentOnly ? undefined : (activeFile.deviceId ?? deviceId),
      isForeignDevice: activeFileForeignDevice,
      canToggleSource: ctrl.canToggleSource,
      viewMode: ctrl.viewMode,
      onToggleSource: ctrl.toggleViewMode,
      canCopyContent: Boolean(!ctrl.isBinary && activeFile.text && !isBinaryText(activeFile.text)),
      onCopyContent: ctrl.handleCopyContent,
      downloadBusy: ctrl.downloadState.busy,
      onDownload: () => { void ctrl.handleDownload() },
      canSearch: previewSearchMode !== 'none',
      onSearch: handlePreviewSearch,
      tabActions,
      t,
    })
    setCtxMenu({
      x: rect.right,
      y: rect.bottom + 6,
      align: 'right',
      anchorEl: anchor,
      variant: 'popover',
      menuId: 'files-preview-more',
      items,
    })
  }, [activeFile, activeFileForeignDevice, ctxMenu?.menuId, deviceId, ctrl, previewSearchMode, handlePreviewSearch, tabActions, t])

  const renderTreePanel = (mode: 'split' | 'drawer') => (
    <div
      className={cx('aa-fe-tree-pane', mode === 'split' ? 'is-split' : 'is-drawer')}
      data-testid="inspector-file-tree-pane"
    >
      <div className="aa-fe-tree-head">
        <div className="aa-fe-tree-nav" role="group" aria-label={t('wb.act.explorer')}>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={!canTreeBack}
            title={t('wb.fe.dirBack')}
            aria-label={t('wb.fe.dirBack')}
            data-testid="files-tree-back"
            onClick={() => stepDirNav(-1)}
          >
            <ChevronLeft size={14} strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={!canTreeForward}
            title={t('wb.fe.dirForward')}
            aria-label={t('wb.fe.dirForward')}
            data-testid="files-tree-forward"
            onClick={() => stepDirNav(1)}
          >
            <ChevronRight size={14} strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={!canGoUp}
            title={t('insp.files.browser.up')}
            aria-label={t('insp.files.browser.up')}
            data-testid="files-tree-up"
            onClick={() => jumpToRoot(parentPathOf(rootPath))}
          >
            <ArrowUp size={13} aria-hidden />
          </button>
        </div>
        <div className="orca-pane-actions">
          {rootPath && rootPath !== '.' && (
            <button
              type="button"
              className="orca-icon-btn"
              data-testid="files-tree-reveal-root"
              title={fileReveal.hint}
              aria-label={fileReveal.label}
              onClick={() => { void fileReveal.reveal(rootPath) }}
            >
              <FolderOpen size={13} aria-hidden />
            </button>
          )}
          <button
            type="button"
            className="orca-icon-btn"
            title={t('wb.fe.goToPath')}
            aria-label={t('wb.fe.goToPath')}
            data-testid="files-tree-edit-path"
            onClick={() => { setRootDraft(rootPath === '.' ? '' : rootPath); setEditingRoot(true) }}
          >
            <FolderSearch size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={expandedDirs.size === 0}
            title={t('wb.fe.collapseAll')}
            aria-label={t('wb.fe.collapseAll')}
            onClick={handleCollapseAll}
          >
            <ListCollapse size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="orca-icon-btn"
            disabled={refreshing}
            title={t('wb.fe.refresh')}
            aria-label={t('wb.fe.refresh')}
            onClick={() => { void handleRefresh() }}
          >
            <RefreshCw size={13} className={cx(refreshing && 'cx-spin')} aria-hidden />
          </button>
          <button
            type="button"
            className={cx('orca-icon-btn', !showDotfiles && 'is-muted')}
            title={t(showDotfiles ? 'wb.fe.hideDotfiles' : 'wb.fe.showDotfiles')}
            aria-label={t(showDotfiles ? 'wb.fe.hideDotfiles' : 'wb.fe.showDotfiles')}
            aria-pressed={showDotfiles}
            onClick={() => setShowDotfiles((v) => !v)}
          >
            {showDotfiles ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}
          </button>
          {mode === 'drawer' && (
            <button
              type="button"
              className="orca-icon-btn"
              title={t('common.close')}
              aria-label={t('common.close')}
              onClick={() => onToggleTree?.(false)}
            >
              <X size={13} aria-hidden />
            </button>
          )}
        </div>
      </div>

      <div className="aa-fe-tree-pathbar">
        {editingRoot ? (
          <form
            className="orca-fe-root-form"
            onSubmit={(e) => {
              e.preventDefault()
              if (rootDraft.trim()) jumpToRoot(rootDraft)
              else setEditingRoot(false)
            }}
          >
            <input
              ref={rootInputRef}
              type="text"
              className="orca-fe-root-input"
              aria-label={t('insp.files.browser.path')}
              placeholder={t('insp.files.browser.placeholder')}
              value={rootDraft}
              spellCheck={false}
              onChange={(e) => setRootDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') { setEditingRoot(false); setRootDraft(rootPath) } }}
            />
            <button
              type="button"
              className="orca-icon-btn"
              title={t('wb.fe.cancelPath')}
              aria-label={t('wb.fe.cancelPath')}
              onClick={() => { setEditingRoot(false); setRootDraft(rootPath) }}
            >
              <X size={13} aria-hidden />
            </button>
          </form>
        ) : rootPath && rootPath !== '.' ? (
          <BreadcrumbBar
            path={rootPath}
            projectRoot={stableProjectRoot}
            projectRootAliases={projectRootAliases}
            isDir
            variant="tree"
            showDotfiles={showDotfiles}
            dirCache={dirCache}
            listDirectory={store.listDirectory}
            onSelectDir={(dirPath) => jumpToRoot(dirPath)}
            onSelectFile={(filePath, opts) => triggerOpenFile({ path: filePath }, Boolean(opts?.newTab))}
            onDirLoaded={handleBreadcrumbDirLoaded}
            testId="files-tree-breadcrumbs"
          />
        ) : (
          <button
            type="button"
            className="orca-fe-root-btn"
            title={`${rootPath} — ${t('wb.fe.goToPath')}`}
            onClick={() => { setRootDraft(''); setEditingRoot(true) }}
          >
            <span className="orca-fe-root-name">{rootLabel}</span>
          </button>
        )}
      </div>

      <div className="aa-fe-tree-filter-wrap">
        <form
          className="orca-fe-filter"
          onSubmit={(e) => {
            e.preventDefault()
            if (isPathJumpQuery(filterQuery)) {
              const target = filterQuery.trim()
              setFilterQuery('')
              jumpToRoot(target)
            }
          }}
        >
          <ListFilter size={12} className="orca-fe-filter-ic" aria-hidden />
          <input
            ref={treeFilterInputRef}
            type="text"
            className="orca-fe-filter-input"
            aria-label={t('wb.fe.filterLabel')}
            placeholder={t('wb.fe.filterPlaceholder')}
            value={filterQuery}
            spellCheck={false}
            onChange={(e) => setFilterQuery(e.target.value)}
          />
          {filterQuery && (
            <button
              type="button"
              className="orca-fe-filter-clear"
              aria-label={t('wb.fe.clearFilter')}
              onClick={() => setFilterQuery('')}
            >
              <X size={11} aria-hidden />
            </button>
          )}
        </form>
      </div>

      <div ref={treeScrollRef} className="aa-fe-tree-scroll" data-testid="inspector-file-tree" role="tree" aria-label={t('wb.act.explorer')}>
        {rootCache?.loading && treeRows.length === 0 && (
          <div className="orca-fe-tree-note">
            <Loader2 size={13} className="cx-spin" aria-hidden />
            <span>{t('insp.files.loading')}</span>
          </div>
        )}
        {!rootCache?.loading && rootCache?.error && (
          <div className="orca-fe-tree-note is-error">
            <span>{t('insp.files.browser.error', { code: fileReadErrorText(t, rootCache.error, rootCache.errorDetails, rootCache.errorMessage) })}</span>
            <button type="button" className="orca-fe-retry" onClick={() => { void loadDir(rootPath) }}>
              {t('insp.terminal.retry')}
            </button>
          </div>
        )}
        {!rootCache?.loading && !rootCache?.error && treeRows.length === 0 && (
          <div className="orca-fe-tree-empty">
            <p>{treeQuery ? t('wb.fe.noMatch') : t('insp.files.browser.empty')}</p>
            {!treeQuery && (
              <button
                type="button"
                className="orca-fe-jump-btn"
                onClick={() => { setRootDraft(rootPath === '.' ? '' : rootPath); setEditingRoot(true) }}
              >
                <FolderSearch size={13} aria-hidden />
                <span>{t('wb.fe.goToPath')}</span>
              </button>
            )}
          </div>
        )}
        {(() => {
          const renderRow = (row: TreeRow, index: number, measured: boolean) => (
            <FileTreeRow
              key={row.path}
              row={row}
              index={index}
              status={resolveFileRowChangeStatus(changeByPath, rootPath, row)}
              isCurrent={row.kind !== 'dir' && entry.view === 'file' && (entry.path === row.path || activeFile?.path === row.path)}
              newTabLabel={newTabLabel}
              revealLabel={fileReveal.label}
              revealHint={fileReveal.hint}
              errorText={row.kind === 'dir' && row.isExpanded && row.error ? t('insp.files.browser.error', { code: fileReadErrorText(t, row.error, row.errorDetails, row.errorMessage) }) : null}
              {...(measured ? { measureRef: treeVirtualizer.measureElement } : {})}
              onActivate={onRowActivate}
              onOpenNewTab={onRowOpenNewTab}
              onReveal={onRowReveal}
              onContextMenu={onRowContextMenu}
              onHover={onRowHover}
              onLeave={clearPrefetch}
            />
          )
          if (!virtualTree) return treeRows.map((row, i) => renderRow(row, i, false))
          const items = treeVirtualizer.getVirtualItems()
          const top = items.length > 0 ? items[0]!.start : 0
          const bottom = items.length > 0 ? Math.max(0, treeVirtualizer.getTotalSize() - items[items.length - 1]!.end) : 0
          return (
            <>
              {top > 0 && <div aria-hidden style={{ height: top }} />}
              {items.map((it) => {
                const row = treeRows[it.index]
                return row ? renderRow(row, it.index, true) : null
              })}
              {bottom > 0 && <div aria-hidden style={{ height: bottom }} />}
            </>
          )
        })()}
      </div>
    </div>
  )

  return (
    <div
      ref={shellRef}
      className="aa-files-shell"
      data-testid={entry.view === 'hub' ? 'inspector-explorer' : undefined}
      data-files-view={entry.view}
    >
      {/* Single Minimalist Context Bar (Nav + Stable Breadcrumbs + 3-Icon Action Cluster on File Preview) */}
      <div className={cx('aa-files-bar', entry.view === 'file' && activeFile && 'is-file-preview')}>
        <div className="aa-files-bar-left">
          <div className="aa-files-nav-group" role="group" aria-label={t('wb.fe.breadcrumbs')}>
            <button
              type="button"
              className="orca-icon-btn aa-files-nav-btn"
              disabled={!canTopBarBack}
              aria-label={t('wb.fe.historyBack')}
              title={t('wb.fe.historyBack')}
              data-testid="files-nav-back"
              onClick={handleTopBarBack}
            >
              <ChevronLeft size={15} strokeWidth={1.8} aria-hidden />
            </button>
            <button
              type="button"
              className="orca-icon-btn aa-files-nav-btn"
              disabled={!canTopBarForward}
              aria-label={t('wb.fe.historyForward')}
              title={t('wb.fe.historyForward')}
              data-testid="files-nav-forward"
              onClick={handleTopBarForward}
            >
              <ChevronRight size={15} strokeWidth={1.8} aria-hidden />
            </button>
            <button
              type="button"
              className="orca-icon-btn aa-files-nav-btn"
              disabled={!canTopBarUp}
              aria-label={t('wb.fe.parentDir')}
              title={t('wb.fe.parentDir')}
              data-testid="files-nav-up"
              onClick={handleTopBarUp}
            >
              <ArrowUp size={13.5} aria-hidden />
            </button>
          </div>

          {entry.view === 'file' && activeFile && (
            <>
              <span className="aa-files-nav-sep" aria-hidden />
              <BreadcrumbBar
                path={activeFile.path}
                title={activeFile.title}
                projectRoot={activeFileForeignDevice ? undefined : stableProjectRoot}
                projectRootAliases={activeFileForeignDevice ? undefined : projectRootAliases}
                line={activeFile.line}
                deviceName={activeFile.deviceName}
                deviceId={activeFile.deviceId}
                attachmentId={activeFile.attachmentId}
                sizeText={ctrl.sizeText}
                disabled={activeFileForeignDevice || activeAttachmentOnly}
                showDotfiles={showDotfiles}
                dirCache={dirCache}
                listDirectory={store.listDirectory}
                onSelectDir={activeFileForeignDevice || activeAttachmentOnly ? undefined : (dirPath) => {
                  jumpToRoot(dirPath)
                  onToggleTree?.(true)
                }}
                onSelectFile={activeFileForeignDevice || activeAttachmentOnly ? undefined : (filePath, opts) => {
                  triggerOpenFile({ path: filePath }, Boolean(opts?.newTab))
                }}
                onDirLoaded={handleBreadcrumbDirLoaded}
              />
            </>
          )}

          {entry.view === 'hub' && rootPath && rootPath !== '.' && (
            <>
              <span className="aa-files-nav-sep" aria-hidden />
              <BreadcrumbBar
                path={rootPath}
                projectRoot={stableProjectRoot}
                projectRootAliases={projectRootAliases}
                isDir
                showDotfiles={showDotfiles}
                dirCache={dirCache}
                listDirectory={store.listDirectory}
                onSelectDir={(dirPath) => {
                  jumpToRoot(dirPath)
                  onToggleTree?.(true)
                }}
                onSelectFile={(filePath, opts) => {
                  triggerOpenFile({ path: filePath }, Boolean(opts?.newTab))
                }}
                onDirLoaded={handleBreadcrumbDirLoaded}
              />
            </>
          )}

          {entry.view === 'changes' && (
            <div className="aa-files-bar-context">
              <GitBranch size={13} className="aa-files-bar-ic" aria-hidden />
              <span className="aa-files-bar-title">{t('wb.fe.changesOption')}</span>
              {store.changes.length > 0 && <span className="orca-pane-count">{store.changes.length}</span>}
              {store.changes.length > 0 && (
                <span className="orca-sc-totals" aria-label={`+${changeTotals.added} -${changeTotals.removed}`}>
                  {changeTotals.added > 0 && <span className="orca-sc-add">+{changeTotals.added}</span>}
                  {changeTotals.removed > 0 && <span className="orca-sc-del">−{changeTotals.removed}</span>}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="aa-files-bar-right">
          {entry.view === 'file' && activeFile && (
            <>
              <button
                ref={previewMoreBtnRef}
                type="button"
                className={cx('orca-icon-btn aa-files-more-btn', previewMoreMenuOpen && 'is-open')}
                data-testid="files-preview-more-btn"
                aria-haspopup="menu"
                aria-expanded={previewMoreMenuOpen}
                aria-label={t('wb.preview.moreActions')}
                title={t('wb.preview.moreActions')}
                onClick={togglePreviewMoreMenu}
              >
                <MoreVertical size={15} strokeWidth={1.75} aria-hidden />
              </button>
              <button
                type="button"
                className="orca-icon-btn"
                data-testid="files-preview-refresh-btn"
                aria-label={t('wb.fe.refreshFile')}
                title={t('wb.fe.refreshFile')}
                disabled={activeFile.loading}
                onClick={() => store.reloadFile(ctrl.fileKey)}
              >
                <RefreshCw size={14} strokeWidth={1.75} className={cx(activeFile.loading && 'cx-spin')} aria-hidden />
              </button>
            </>
          )}

          {entry.view === 'changes' && store.changes.length > 0 && (
            <button
              type="button"
              className="orca-icon-btn"
              title={t('wb.fe.collapseAll')}
              aria-label={t('wb.fe.collapseAll')}
              onClick={() => setCollapseAllTick((n) => n + 1)}
            >
              <ListCollapse size={13} aria-hidden />
            </button>
          )}

          {entry.view === 'hub' && (
            <button
              type="button"
              className="orca-icon-btn"
              aria-label={t('wb.fe.focusSearch')}
              title={t('wb.fe.focusSearch')}
              onClick={() => hubInputRef.current?.focus()}
            >
              <Search size={13} aria-hidden />
            </button>
          )}

          <button
            type="button"
            className={cx('orca-icon-btn', treeOpen && 'is-active')}
            aria-label={t('wb.fe.toggleTree')}
            title={t('wb.fe.toggleTree')}
            aria-pressed={treeOpen}
            data-testid="files-toggle-tree"
            onClick={() => onToggleTree?.(!treeOpen)}
          >
            <List size={15} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      </div>

      {/* Main Workspace Area: Optional Split/Drawer Tree + Active View (Hub / Changes / File Preview) */}
      <div className="aa-files-stage">
        {showSplitTree && renderTreePanel('split')}

        <div className="aa-files-main">
          {entry.view === 'hub' && (
            <div className="aa-hub-scroll">
              <div className="aa-hub-inner">
                {/* Centered Rounded Search Pill (Reference Image 4 Style) */}
                <form
                  className="aa-hub-search"
                  onSubmit={(e) => {
                    e.preventDefault()
                    const trimmed = hubQuery.trim()
                    if (!trimmed) return
                    if (isPathJumpQuery(trimmed)) {
                      setHubQuery('')
                      jumpToRoot(trimmed)
                      onToggleTree?.(true)
                      return
                    }
                    const first = hubMatches[0]
                    if (first) {
                      if (first.kind === 'dir') {
                        setHubQuery('')
                        jumpToRoot(first.path)
                        onToggleTree?.(true)
                      } else if (first.presentedKey) {
                        triggerOpenPresented(first.presentedKey, false)
                      } else {
                        triggerOpenFile({ path: first.path }, false)
                      }
                    }
                  }}
                >
                  <Search size={15} className="aa-hub-search-ic" aria-hidden />
                  <input
                    ref={hubInputRef}
                    type="text"
                    data-explorer-query-input="files"
                    className="aa-hub-search-input"
                    aria-label={t('wb.fe.filterLabel')}
                    placeholder={t('wb.fe.hubPlaceholder')}
                    value={hubQuery}
                    spellCheck={false}
                    onChange={(e) => setHubQuery(e.target.value)}
                  />
                  {hubQuery && (
                    <button
                      type="button"
                      className="aa-hub-search-clear"
                      aria-label={t('wb.fe.clearFilter')}
                      onClick={() => setHubQuery('')}
                    >
                      <X size={13} aria-hidden />
                    </button>
                  )}
                </form>

                {/* Live Search Results */}
                {normalizedHubQuery ? (
                  <div className="aa-hub-results">
                    {isPathJumpQuery(hubQuery) && (
                      <button
                        type="button"
                        className="aa-hub-action-row is-highlight"
                        onClick={() => {
                          const target = hubQuery.trim()
                          setHubQuery('')
                          jumpToRoot(target)
                          onToggleTree?.(true)
                        }}
                      >
                        <FolderSearch size={15} aria-hidden />
                        <span className="aa-hub-row-label">{t('wb.ws.openPathAction', { path: hubQuery.trim() })}</span>
                      </button>
                    )}
                    {hubMatches.map((item) => (
                      <div key={item.key} className="aa-hub-file-wrap" onContextMenu={(ev) => openHubItemMenu(item, ev)}>
                        <button
                          type="button"
                          className="aa-hub-file-row"
                          title={item.path}
                          onClick={(ev) => {
                            if (item.kind === 'dir') {
                              setHubQuery('')
                              jumpToRoot(item.path)
                              onToggleTree?.(true)
                            } else if (item.presentedKey) {
                              triggerOpenPresented(item.presentedKey, Boolean(ev.metaKey || ev.ctrlKey))
                            } else {
                              handleRowOpenClick({ path: item.path }, ev)
                            }
                          }}
                        >
                          {item.kind === 'dir'
                            ? <FolderTypeIcon open={false} size={14} />
                            : item.isDelivered
                              ? <PackageCheck size={14} className="aa-hub-ic-delivered" aria-hidden />
                              : <FileTypeIcon name={baseName(item.path)} size={14} />}
                          <span className="aa-hub-file-name">{item.name}</span>
                          {item.hint !== item.name && <span className="aa-hub-file-hint">{item.hint}</span>}
                          {item.status && (
                            <span className={cx('orca-sc-status', item.status === 'A' ? 'is-added' : 'is-modified')} aria-hidden>
                              {item.status}
                            </span>
                          )}
                        </button>
                        {item.kind === 'file' && (
                          <button
                            type="button"
                            className="aa-hub-row-ext"
                            title={t('wb.fe.openInNewTab')}
                            aria-label={t('wb.fe.openInNewTab')}
                            onClick={() => {
                              if (item.presentedKey) triggerOpenPresented(item.presentedKey, true)
                              else triggerOpenFile({ path: item.path }, true)
                            }}
                          >
                            <ExternalLink size={12} aria-hidden />
                          </button>
                        )}
                        <button
                          type="button"
                          className="aa-hub-row-ext"
                          title={fileReveal.hint}
                          aria-label={fileReveal.label}
                          onClick={() => { void fileReveal.reveal(item.path) }}
                        >
                          <FolderOpen size={12} aria-hidden />
                        </button>
                      </div>
                    ))}
                    {hubMatches.length === 0 && !isPathJumpQuery(hubQuery) && (
                      <div className="aa-hub-empty-note">{t('wb.fe.noMatch')}</div>
                    )}
                  </div>
                ) : (
                  <>
                    {/* Core File Hub Options: Browse Files + Changes (integrated!) */}
                    <div className="aa-hub-actions">
                      <button
                        type="button"
                        className="aa-hub-action-row"
                        data-testid="files-hub-browse"
                        onClick={() => onToggleTree?.(true)}
                      >
                        <FolderOpen size={15} className="aa-hub-action-ic" aria-hidden />
                        <span className="aa-hub-row-label">{t('wb.fe.browseTree')}</span>
                        <span className="aa-hub-row-meta">{rootLabel}</span>
                      </button>

                      {allowChanges && (
                        <button
                          type="button"
                          className="aa-hub-action-row"
                          data-testid="files-hub-changes"
                          onClick={() => onNavigate?.({ view: 'changes' })}
                        >
                          <GitBranch size={15} className="aa-hub-action-ic" aria-hidden />
                          <span className="aa-hub-row-label">{t('wb.fe.changesOption')}</span>
                          {store.changes.length > 0 ? (
                            <span className="aa-hub-changes-meta">
                              <span className="orca-sc-totals">
                                {changeTotals.added > 0 && <span className="orca-sc-add">+{changeTotals.added}</span>}
                                {changeTotals.removed > 0 && <span className="orca-sc-del">−{changeTotals.removed}</span>}
                              </span>
                              <span className="orca-pane-count">{store.changes.length}</span>
                            </span>
                          ) : (
                            <span className="aa-hub-row-meta">{t('wb.fe.changesEmptyShort')}</span>
                          )}
                        </button>
                      )}
                    </div>

                    {/* Agent Deliverables (only when present) */}
                    {latestPresented.length > 0 && (
                      <section className="aa-hub-section" data-testid="inspector-presented">
                        <button
                          type="button"
                          className="aa-hub-sec-head"
                          aria-expanded={deliveredOpen}
                          onClick={() => setDeliveredOpen((v) => !v)}
                        >
                          {deliveredOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                          <PackageCheck size={13} className="aa-hub-ic-delivered" aria-hidden />
                          <span>{t('insp.files.presented')}</span>
                          <span className="orca-pane-count">{latestPresented.length}</span>
                        </button>
                        {deliveredOpen && (
                          <div className="aa-hub-list">
                            {latestPresented.map((item) => {
                              const itemKey = openFileKey(item)
                              const name = item.title?.trim() || baseName(item.path)
                              const pathHint = item.deviceName ? `${item.deviceName} · ${item.path}` : relativeDisplayPath(item.path, rootPath)
                              return (
                                <div key={`${item.toolId}:${itemKey}`} className="aa-hub-file-wrap" onContextMenu={(ev) => openHubItemMenu({ path: item.path, presentedKey: itemKey, deviceId: item.deviceId, deviceName: item.deviceName, attachmentId: item.attachmentId }, ev)}>
                                  <button
                                    type="button"
                                    className="aa-hub-file-row"
                                    title={item.path}
                                    onClick={(ev) => triggerOpenPresented(itemKey, Boolean(ev.metaKey || ev.ctrlKey))}
                                  >
                                    <FileTypeIcon name={baseName(item.path)} size={14} />
                                    <span className="aa-hub-file-col">
                                      <span className="aa-hub-file-name">{name}</span>
                                      {item.description ? (
                                        <span className="aa-hub-file-desc">{item.description}</span>
                                      ) : pathHint !== name ? (
                                        <span className="aa-hub-file-hint">{pathHint}</span>
                                      ) : null}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="aa-hub-row-ext"
                                    title={fileReveal.hint}
                                    aria-label={fileReveal.label}
                                    onClick={() => {
                                      void fileReveal.reveal(item.path, {
                                        ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                                        attachmentOnly: Boolean(item.attachmentId && !item.deviceId),
                                      })
                                    }}
                                  >
                                    <FolderOpen size={12} aria-hidden />
                                  </button>
                                  <button
                                    type="button"
                                    className="aa-hub-row-ext"
                                    title={t('wb.fe.openInNewTab')}
                                    aria-label={t('wb.fe.openInNewTab')}
                                    onClick={() => triggerOpenPresented(itemKey, true)}
                                  >
                                    <ExternalLink size={12} aria-hidden />
                                  </button>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </section>
                    )}

                    {/* Recent Files Section */}
                    <section className="aa-hub-section">
                      <div className="aa-hub-sec-title">{t('wb.fe.recent')}</div>
                      {recentFiles.length === 0 ? (
                        <div className="aa-hub-empty-note">
                          {rootCache?.loading ? t('insp.files.loading') : t('insp.files.browser.empty')}
                        </div>
                      ) : (
                        <div className="aa-hub-list">
                          {recentFiles.map((item) => (
                            <div key={item.key} className="aa-hub-file-wrap" onContextMenu={(ev) => openHubItemMenu(item, ev)}>
                              <button
                                type="button"
                                className="aa-hub-file-row"
                                title={item.path}
                                onClick={(ev) => handleRowOpenClick({
                                  path: item.path,
                                  ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                                  ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                                  ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
                                }, ev)}
                              >
                                <FileTypeIcon name={baseName(item.path)} size={14} />
                                <span className="aa-hub-file-name">{item.name}</span>
                                {item.hint !== item.name && <span className="aa-hub-file-hint">{item.hint}</span>}
                                {item.status && (
                                  <span className={cx('orca-sc-status', item.status === 'A' ? 'is-added' : 'is-modified')} aria-hidden>
                                    {item.status}
                                  </span>
                                )}
                              </button>
                              <button
                                type="button"
                                className="aa-hub-row-ext"
                                title={fileReveal.hint}
                                aria-label={fileReveal.label}
                                onClick={() => {
                                  void fileReveal.reveal(item.path, {
                                    ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                                    attachmentOnly: Boolean(item.attachmentId && !item.deviceId),
                                  })
                                }}
                              >
                                <FolderOpen size={12} aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="aa-hub-row-ext"
                                title={t('wb.fe.openInNewTab')}
                                aria-label={t('wb.fe.openInNewTab')}
                                onClick={() => triggerOpenFile({
                                  path: item.path,
                                  ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                                  ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                                  ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
                                }, true)}
                              >
                                <ExternalLink size={12} aria-hidden />
                              </button>
                              {item.closable && item.openKey && (
                                <button
                                  type="button"
                                  className="aa-hub-row-ext"
                                  aria-label={t('insp.files.close', { name: item.name })}
                                  title={t('insp.files.close', { name: item.name })}
                                  onClick={() => store.closeFile(item.openKey!)}
                                >
                                  <X size={11} aria-hidden />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </>
                )}
              </div>
            </div>
          )}

          {entry.view === 'changes' && (
            <ChangesTab
              store={store}
              embedded
              collapseAllTick={collapseAllTick}
              deviceId={deviceId}
              sessionId={sessionId}
              cwd={rootPath !== '.' ? rootPath : cwd}
              onOpenFile={(path, opts) => triggerOpenFile({ path }, Boolean(opts?.newTab))}
            />
          )}

          {entry.view === 'file' && (
            activeFile ? (
              <div
                className="cx-file-view orca-fe-preview aa-fe-preview-clean"
                data-path={activeFile.path}
                data-device={activeFile.deviceId || undefined}
                data-source={activeFile.source}
              >
                {(activeFile.description || (ctrl.downloadState.error && !ctrl.isBinary && !activeFile.tooLarge) || (activeFile.error && !ctrl.hasRenderablePayload)) && (
                  <div className="aa-fe-preview-notices">
                    {activeFile.description && (
                      <p className="orca-fe-preview-desc">{activeFile.description}</p>
                    )}
                    {ctrl.downloadState.error && !ctrl.isBinary && !activeFile.tooLarge && (
                      <p className="orca-fe-preview-err" role="alert" data-testid="file-download-error">
                        {ctrl.downloadState.error}
                      </p>
                    )}
                    {activeFile.error && !ctrl.hasRenderablePayload && (
                      <p className="orca-fe-preview-err" role="alert">
                        {fileReadErrorText(t, activeFile.error, activeFile.errorDetails, activeFile.errorMessage)}
                      </p>
                    )}
                  </div>
                )}

                <div className="orca-fe-preview-body">
                  {textFindOpen && !ctrl.isBinary && activeFile.text && (
                    <PreviewTextFindBar
                      text={activeFile.text}
                      focusTick={textFindTick}
                      onActiveLine={setTextFindLine}
                      onClose={() => { setTextFindOpen(false); setTextFindLine(undefined) }}
                    />
                  )}
                  {activeFile.loading && !ctrl.hasRenderablePayload ? (
                    <div className="orca-pane-empty">
                      <Loader2 size={15} className="cx-spin" aria-hidden />
                      <span>{t('insp.files.loading')}</span>
                    </div>
                  ) : (
                    <InspectorAnnotationOverlay
                      path={activeFile.path}
                      rawText={activeFile.text}
                      viewerKind={ctrl.effectiveKind}
                      viewMode={ctrl.viewMode}
                      deviceId={activeEffectiveDeviceId}
                      onPendingPdfRectsChange={setPendingPdfRects}
                      disabled={
                        (ctrl.isBinary && ctrl.effectiveKind !== 'pdf')
                        || (ctrl.effectiveKind === 'pdf' && Boolean(activeFile.tooLarge || (!activeFile.pdfBytes && !activeFile.pdfRange)))
                        || ctrl.effectiveKind === 'image'
                        || ctrl.effectiveKind === 'audio'
                        || ctrl.effectiveKind === 'video'
                        || ((ctrl.effectiveKind === 'html' || ctrl.effectiveKind === 'svg' || ctrl.effectiveKind === 'mermaid') && ctrl.viewMode !== 'source')
                      }
                    >
                      <RichFilePreview
                        path={activeFile.path}
                        text={activeFile.text}
                        eof={activeFile.eof}
                        viewerKind={ctrl.effectiveKind}
                        mimeType={activeFile.mimeType}
                        byteSize={activeFile.byteSize}
                        blobUrl={activeFile.blobUrl}
                        pdfBytes={activeFile.pdfBytes}
                        pdfRange={activeFile.pdfRange}
                        tooLarge={activeFile.tooLarge}
                        truncated={activeFile.truncated}
                        line={textFindLine ?? activeFile.line}
                        viewMode={ctrl.viewMode}
                        downloadState={ctrl.downloadState}
                        onDownload={() => { void ctrl.handleDownload() }}
                        onRevealDownloaded={ctrl.downloadState.savedPath ? () => { void revealDownloadedFile(ctrl.downloadState.savedPath!) } : undefined}
                        onOpenDownloaded={ctrl.downloadState.savedPath ? () => { void openDownloadedFile(ctrl.downloadState.savedPath!) } : undefined}
                        onRevealInOs={() => {
                          void fileReveal.reveal(activeFile.path, {
                            ...(activeFile.deviceId ? { deviceId: activeFile.deviceId } : {}),
                            attachmentOnly: Boolean(activeFile.attachmentId && !activeFile.deviceId),
                          })
                        }}
                        revealLabel={fileReveal.label}
                        revealHint={fileReveal.hint}
                        pdfRevealTarget={pdfReview.pdfRevealTarget}
                        fileVersionHint={activeFile.etag ?? (activeFile.mtimeMs ? String(activeFile.mtimeMs) : undefined)}
                        pdfMarks={pdfReview.pdfMarks}
                        pdfPendingRects={pendingPdfRects}
                        onPdfDocumentLoaded={pdfReview.onPdfDocumentLoaded}
                        onPdfMarkClick={pdfReview.onPdfMarkClick}
                        onPdfRevealConsumed={pdfReview.onPdfRevealConsumed}
                        onOpenLinkedFile={(req) => triggerOpenFile({
                          ...req,
                          ...(activeFile.deviceId ? { deviceId: activeFile.deviceId } : {}),
                          ...(activeFile.deviceName ? { deviceName: activeFile.deviceName } : {}),
                        }, false)}
                        onOpenExternalUrl={browserAvailable() ? store.openUrl : undefined}
                        reloadVersion={activeFile.reloadVersion}
                        imageTarget={ctrl.localImageTarget}
                        imageScopeKey={ctrl.localImageScopeKey}
                        resolveHtmlLocalImage={ctrl.resolveHtmlLocalImage}
                        resolveHtmlLocalText={ctrl.resolveHtmlLocalText}
                        onShowSource={ctrl.canToggleSource ? () => { if (ctrl.viewMode !== 'source') ctrl.toggleViewMode() } : undefined}
                        findTriggerTick={previewFindTick}
                      />
                    </InspectorAnnotationOverlay>
                  )}
                </div>
              </div>
            ) : (
              <div className="orca-pane-empty">
                <Loader2 size={15} className="cx-spin" aria-hidden />
                <span>{t('insp.files.loading')}</span>
              </div>
            )
          )}
        </div>

        {/* Narrow-mode Slide-Over File Tree Drawer */}
        {showOverlayTree && (
          <>
            <div className="aa-fe-drawer-backdrop" onClick={() => onToggleTree?.(false)} aria-hidden />
            {renderTreePanel('drawer')}
          </>
        )}
      </div>
      <FileContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </div>
  )
}
