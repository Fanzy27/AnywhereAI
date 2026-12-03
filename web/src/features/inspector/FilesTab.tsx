/**
 * Orca File Explorer + Document Preview for the Right Sidebar.
 *
 * Adapted from Orca (MIT, Lovecast Inc.) right-sidebar/file-explorer (FileExplorer, FileExplorerToolbar,
 * FileExplorerQueryStrip, FileExplorerNameFilter, FileExplorerRow):
 * - 32px toolbar with root workspace label (clickable to jump to any allowed path), Collapse All, Refresh, Dotfiles toggle
 * - Query strip with segmented Explorer / Delivered switch and real-time file filter (plus `/path` + Enter jump)
 * - Lazy-loaded multi-level expandable directory tree with semantic FileTypeIcon, indent guides, and session change badges
 * - Clean inline Orca File Preview with open-file tabs, copy button, and syntax-highlighted CodeBlock/Markdown
 *
 * Owner semantics preserved: agent reads NEVER auto-open or pollute open files; only explicit `present` deliveries
 * and owner clicks open files in preview.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Code2, Download, Eye, EyeOff, FolderSearch, ListCollapse, ListFilter, Loader2, PackageCheck } from 'lucide-react'
import { ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, RefreshCw, X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { browserAvailable } from '../../lib/browserNative'
import { openDownloadedFile, revealDownloadedFile } from '../../lib/native'
import { cx } from '../../ui'
import { FileTypeIcon, FolderTypeIcon } from './fileIcons'
import { baseName } from './model'
import { openFileKey, type DirEntry, type InspectorStore, type OpenFile } from './useInspector'
import {
  patchSessionInspectorUi, readSessionFileViewMode, readSessionInspectorUi, writeSessionFileViewMode,
  type FilePreviewMode,
} from './fileSessionStore'
import { errText } from '../live/errors'
import { classifyFileKind, formatFileBytes, hasSourceToggle, isBinaryViewerKind } from './viewers/fileKind'
import { fetchSessionFileBytes } from './viewers/fileLoader'
import { RichFilePreview } from './viewers/RichFilePreview'
import type { BinaryDownloadState } from './viewers/BinaryViewer'
import { dirnameOfPath, resolveChatFilePath } from '../chat/fileLinks'
import { fetchDocAssetDataUrl } from '../../lib/api/docAssets'
import { imageMimeFromPath } from '../../pages/docs/docMedia'

const MAX_HTML_INLINE_IMG_BYTES = 4 * 1024 * 1024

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

const joinPath = (dir: string, name: string): string => {
  if (!dir || dir === '.') return name
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

const parentDirOf = (path: string): string => {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, '') : path
  const slash = trimmed.lastIndexOf('/')
  if (slash <= 0) return '/'
  return trimmed.slice(0, slash)
}

const sortEntries = (entries: readonly DirEntry[]): DirEntry[] =>
  [...entries].sort((a, b) => {
    const aDir = a.kind === 'dir' ? 0 : 1
    const bDir = b.kind === 'dir' ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })

/** One file body (multi-format Orca preview: PDF, images, audio/video, Markdown, CSV, IPYNB, Mermaid, HTML, JSON, code). */
export function FilePreview({ path, text, eof }: { path: string; text: string; eof: boolean }) {
  return <RichFilePreview path={path} text={text} eof={eof} />
}

function FileCopyButton({ text }: { text: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="orca-icon-btn"
      aria-label={copied ? t('cx.copied') : t('cx.copy')}
      title={copied ? t('cx.copied') : t('cx.copy')}
      onClick={() => {
        const done = () => { setCopied(true); window.setTimeout(() => setCopied(false), 1000) }
        if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).then(done).catch(() => {})
      }}
    >
      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  )
}

export interface DirCacheEntry {
  entries: DirEntry[]
  error: string | null
  loading: boolean
}

export interface TreeRow {
  path: string
  name: string
  kind: DirEntry['kind']
  depth: number
  isExpanded: boolean
  isLoading: boolean
  error: string | null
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

/** Orca File Preview view (shown when a file is actively opened from chat, Delivered, or the Explorer tree). */
export function OrcaFilePreviewPane({ store, file, hideBack = false }: { store: InspectorStore; file: OpenFile; hideBack?: boolean }) {
  const t = useT()
  const { toast } = useStore()
  const fileKey = openFileKey(file)
  const classified = useMemo(() => classifyFileKind(file.path, file.mimeType), [file.path, file.mimeType])
  const effectiveKind = file.viewerKind ?? classified.kind
  const canToggleSource = hasSourceToggle(effectiveKind) && !file.tooLarge && file.text.length > 0
  const isBinary = isBinaryViewerKind(effectiveKind)
  const sizeText = file.byteSize !== undefined && file.byteSize > 0 ? formatFileBytes(file.byteSize) : ''
  const [downloadState, setDownloadState] = useState<BinaryDownloadState>({ busy: false })
  const [viewMode, setViewMode] = useState<FilePreviewMode>(() => {
    const saved = readSessionFileViewMode(store.cacheKey, fileKey)
    if (saved) return saved
    return file.line !== undefined && canToggleSource ? 'source' : 'preview'
  })

  useEffect(() => {
    setDownloadState({ busy: false })
  }, [fileKey])

  const handleDownload = useCallback(async () => {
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

  // Restore saved mode per file, or default to Source when a specific line is requested on dual-mode text.
  useEffect(() => {
    const saved = readSessionFileViewMode(store.cacheKey, fileKey)
    if (saved) {
      setViewMode(saved)
      return
    }
    setViewMode(file.line !== undefined && canToggleSource ? 'source' : 'preview')
  }, [store.cacheKey, fileKey, file.line, canToggleSource])

  const toggleViewMode = useCallback(() => {
    setViewMode((current) => {
      const next: FilePreviewMode = current === 'preview' ? 'source' : 'preview'
      writeSessionFileViewMode(store.cacheKey, fileKey, next)
      return next
    })
  }, [store.cacheKey, fileKey])

  const hasRenderablePayload = Boolean(file.text || file.blobUrl || file.pdfBytes || file.pdfRange || file.tooLarge || effectiveKind === 'binary')

  const resolveHtmlLocalImage = useMemo(() => {
    if (effectiveKind !== 'html') return undefined
    const baseDir = dirnameOfPath(file.path)
    return async (rawSrc: string): Promise<string | null> => {
      if (rawSrc.startsWith('/api/v1/attachments/') || rawSrc.startsWith('/api/v1/docs/assets/')) {
        return fetchDocAssetDataUrl(rawSrc)
      }
      if (file.deviceId) {
        try {
          const clean = rawSrc.split('#')[0]!.split('?')[0]!.trim()
          const targetPath = resolveChatFilePath(clean, { baseDir }).path
          const raw = await fetchSessionFileBytes({ kind: 'device', deviceId: file.deviceId }, targetPath)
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
  }, [effectiveKind, file.deviceId, file.path])

  return (
    <div className="cx-file-view orca-fe-preview" data-path={file.path} data-device={file.deviceId || undefined} data-source={file.source}>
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
            const active = itemKey === fileKey
            const name = item.title?.trim() || baseName(item.path)
            const tip = item.deviceName ? `${item.deviceName} · ${item.path}` : item.path
            return (
              <span key={itemKey} className={cx('orca-fe-pill', active && 'is-active')}>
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

        <div className="orca-fe-preview-tools">
          {canToggleSource && (
            <button
              type="button"
              className={cx('orca-icon-btn', viewMode === 'source' && 'is-active')}
              aria-label={t(viewMode === 'source' ? 'wb.preview.showPreview' : 'wb.preview.showSource')}
              title={t(viewMode === 'source' ? 'wb.preview.showPreview' : 'wb.preview.showSource')}
              aria-pressed={viewMode === 'source'}
              onClick={toggleViewMode}
            >
              {viewMode === 'source' ? <Eye size={13} aria-hidden /> : <Code2 size={13} aria-hidden />}
            </button>
          )}
          <button
            type="button"
            className="orca-icon-btn"
            aria-label={t('wb.fe.refresh')}
            title={t('wb.fe.refresh')}
            disabled={file.loading}
            onClick={() => store.reloadFile(fileKey)}
          >
            <RefreshCw size={12} className={cx(file.loading && 'cx-spin')} aria-hidden />
          </button>
          {!isBinary && file.text && <FileCopyButton text={file.text} />}
          <button
            type="button"
            className="orca-icon-btn"
            aria-label={t('wb.preview.download')}
            title={t('wb.preview.download')}
            disabled={downloadState.busy}
            onClick={() => { void handleDownload() }}
          >
            {downloadState.busy ? <Loader2 size={13} className="cx-spin" aria-hidden /> : <Download size={13} aria-hidden />}
          </button>
        </div>
      </div>

      <div className="orca-fe-preview-meta">
        <div className="orca-fe-preview-path-row">
          {file.deviceName && (
            <span className="orca-fe-size-pill" title={file.deviceId}>{file.deviceName}</span>
          )}
          {file.attachmentId && (
            <span className="orca-fe-size-pill" title={file.attachmentId}>{t('wb.preview.hubHosted')}</span>
          )}
          <span className="orca-fe-preview-path" title={file.path}>
            {file.path}
            {file.line !== undefined ? `:${file.line}` : ''}
          </span>
          {sizeText && <span className="orca-fe-size-pill">{sizeText}</span>}
        </div>
        {file.description && (
          <p className="orca-fe-preview-desc">{file.description}</p>
        )}
        {downloadState.error && !isBinary && !file.tooLarge && (
          <p className="orca-fe-preview-err" role="alert" data-testid="file-download-error">
            {downloadState.error}
          </p>
        )}
        {file.error && !hasRenderablePayload && (
          <p className="orca-fe-preview-err" role="alert">
            {file.error === 'E_FILE_UNREADABLE' ? t('insp.files.unreadable') : `${t('insp.files.unreadable')}（${errText(t, file.error)}）`}
          </p>
        )}
      </div>

      <div className="orca-fe-preview-body">
        {file.loading && !hasRenderablePayload
          ? <div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>
          : (
            <RichFilePreview
              path={file.path}
              text={file.text}
              eof={file.eof}
              viewerKind={effectiveKind}
              mimeType={file.mimeType}
              byteSize={file.byteSize}
              blobUrl={file.blobUrl}
              pdfBytes={file.pdfBytes}
              pdfRange={file.pdfRange}
              tooLarge={file.tooLarge}
              truncated={file.truncated}
              line={file.line}
              viewMode={viewMode}
              downloadState={downloadState}
              onDownload={() => { void handleDownload() }}
              onRevealDownloaded={downloadState.savedPath ? () => { void revealDownloadedFile(downloadState.savedPath!) } : undefined}
              onOpenDownloaded={downloadState.savedPath ? () => { void openDownloadedFile(downloadState.savedPath!) } : undefined}
              onOpenLinkedFile={(req) => store.openFile({
                ...req,
                ...(file.deviceId ? { deviceId: file.deviceId } : {}),
                ...(file.deviceName ? { deviceName: file.deviceName } : {}),
              })}
              onOpenExternalUrl={browserAvailable() ? store.openUrl : undefined}
              resolveHtmlLocalImage={resolveHtmlLocalImage}
            />
          )}
      </div>
    </div>
  )
}

export function FilesTab({
  store,
  cwd,
  sessionId,
  visible,
}: {
  store: InspectorStore
  cwd?: string
  sessionId: string
  visible: boolean
}) {
  const t = useT()
  const initialExplorer = useMemo(() => readSessionInspectorUi(store.cacheKey).explorer, [store.cacheKey])
  const [viewMode, setViewMode] = useState<'tree' | 'delivered'>(() => initialExplorer?.viewMode ?? 'tree')
  const [rootPath, setRootPath] = useState<string>(() => initialExplorer?.rootPath || cwd || '.')
  const [editingRoot, setEditingRoot] = useState(false)
  const [rootDraft, setRootDraft] = useState<string>(() => initialExplorer?.rootPath || cwd || '.')
  const [filterQuery, setFilterQuery] = useState(() => initialExplorer?.filterQuery ?? '')
  const [showDotfiles, setShowDotfiles] = useState(() => initialExplorer?.showDotfiles ?? true)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(initialExplorer?.expandedDirs ?? []))
  const [dirCache, setDirCache] = useState<Record<string, DirCacheEntry>>(() => initialExplorer?.dirCache ?? {})
  const [refreshing, setRefreshing] = useState(false)
  const [deliveredOpen, setDeliveredOpen] = useState(() => initialExplorer?.deliveredOpen ?? true)
  const [openEditorsOpen, setOpenEditorsOpen] = useState(() => initialExplorer?.openEditorsOpen ?? true)
  const sessionGenRef = useRef(0)
  const rootSeqRef = useRef(0)
  const dirSeqRef = useRef(new Map<string, number>())
  const expandedDirsRef = useRef(expandedDirs)
  expandedDirsRef.current = expandedDirs
  const rootInputRef = useRef<HTMLInputElement>(null)
  const prevSessionKeyRef = useRef<string>(`${sessionId}\u0000${store.cacheKey ?? ''}`)
  const boundCacheKeyRef = useRef<string | null>(store.cacheKey)
  const prevCwdRef = useRef<string | undefined>(cwd)
  const rootPathRef = useRef<string>(rootPath)
  rootPathRef.current = rootPath
  const hasSavedExplorerRef = useRef<boolean>(initialExplorer !== undefined)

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
    const res = await store.listDirectory(target)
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
      }
      return
    }
    setDirCache((prev) => ({
      ...prev,
      [target]: { entries: [], error: res.error, loading: false },
    }))
  }, [store])

  // Restore saved Explorer state when switching sessions on a mounted FilesTab; adopt a newly resolved cwd only if untouched.
  useEffect(() => {
    const sessionKey = `${sessionId}\u0000${store.cacheKey ?? ''}`
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey
      sessionGenRef.current += 1
      rootSeqRef.current += 1
      dirSeqRef.current.clear()
      boundCacheKeyRef.current = store.cacheKey
      prevCwdRef.current = cwd
      const saved = readSessionInspectorUi(store.cacheKey).explorer
      hasSavedExplorerRef.current = saved !== undefined
      const nextRoot = saved?.rootPath || cwd || '.'
      setRootPath(nextRoot)
      setRootDraft(nextRoot)
      setEditingRoot(false)
      setFilterQuery(saved?.filterQuery ?? '')
      setShowDotfiles(saved?.showDotfiles ?? true)
      setExpandedDirs(new Set(saved?.expandedDirs ?? []))
      setDirCache(saved?.dirCache ?? {})
      setViewMode(saved?.viewMode ?? 'tree')
      setDeliveredOpen(saved?.deliveredOpen ?? true)
      setOpenEditorsOpen(saved?.openEditorsOpen ?? true)
      return
    }
    if (prevCwdRef.current !== cwd) {
      const prevDefault = prevCwdRef.current || '.'
      prevCwdRef.current = cwd
      const nextRoot = cwd || '.'
      if (rootPathRef.current === '.' || rootPathRef.current === prevDefault) {
        sessionGenRef.current += 1
        rootSeqRef.current += 1
        dirSeqRef.current.clear()
        setRootPath(nextRoot)
        setRootDraft(nextRoot)
        setEditingRoot(false)
        setExpandedDirs(new Set())
        setDirCache({})
      }
    }
  }, [sessionId, store.cacheKey, cwd])

  // Persist non-default Explorer state (plus in-memory dirCache) per session so switching tabs or sessions restores it.
  useEffect(() => {
    if (boundCacheKeyRef.current !== store.cacheKey) return
    const defaultRoot = cwd || '.'
    const isCustomized =
      viewMode !== 'tree'
      || (rootPath !== defaultRoot && rootPath !== '.')
      || filterQuery !== ''
      || !showDotfiles
      || expandedDirs.size > 0
      || !deliveredOpen
      || !openEditorsOpen
    if (!isCustomized && !hasSavedExplorerRef.current && Object.keys(dirCache).length === 0) return
    if (isCustomized) hasSavedExplorerRef.current = true
    patchSessionInspectorUi(store.cacheKey, {
      explorer: {
        viewMode,
        ...(rootPath && rootPath !== '.' ? { rootPath } : {}),
        filterQuery,
        showDotfiles,
        expandedDirs: [...expandedDirs],
        deliveredOpen,
        openEditorsOpen,
        dirCache,
      },
    })
  }, [store.cacheKey, cwd, viewMode, rootPath, filterQuery, showDotfiles, expandedDirs, deliveredOpen, openEditorsOpen, dirCache])

  // Auto-load root directory and any restored expanded subdirectories when Explorer becomes visible.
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

  const latestPresented = useMemo(() => {
    const byKey = new Map<string, (typeof store.presented)[number]>()
    for (const item of store.presented) {
      const k = openFileKey(item)
      const prev = byKey.get(k)
      if (!prev || item.at >= prev.at) byKey.set(k, item)
    }
    return [...byKey.values()]
  }, [store.presented])

  const jumpToRoot = useCallback((nextPath: string) => {
    const cleaned = nextPath.trim()
    if (!cleaned) return
    setEditingRoot(false)
    setRootPath(cleaned)
    setRootDraft(cleaned)
    setExpandedDirs(new Set())
    setViewMode('tree')
    void loadDir(cleaned, { setAsRoot: true })
  }, [loadDir])

  const lastPendingDirId = useRef(store.pendingDir?.id ?? 0)
  useEffect(() => {
    if (store.pendingDir && store.pendingDir.id > lastPendingDirId.current) {
      lastPendingDirId.current = store.pendingDir.id
      jumpToRoot(store.pendingDir.path)
    }
  }, [store.pendingDir, jumpToRoot])

  const handleToggleDir = useCallback((dirPath: string) => {
    const willExpand = !expandedDirsRef.current.has(dirPath)
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
    if (willExpand && (!dirCache[dirPath] || dirCache[dirPath]?.error)) {
      void loadDir(dirPath)
    }
  }, [dirCache, loadDir])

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

  // Flatten expandable tree rows recursively for crisp Orca rendering.
  const query = filterQuery.trim().toLowerCase()
  const treeRows = useMemo(
    () => buildFileTreeRows({ dirCache, expandedDirs, rootPath, showDotfiles, query }),
    [dirCache, expandedDirs, rootPath, showDotfiles, query],
  )

  const filteredPresented = useMemo(() => {
    if (!query) return latestPresented
    return latestPresented.filter((item) =>
      item.path.toLowerCase().includes(query)
      || (item.title?.toLowerCase().includes(query) ?? false)
      || (item.deviceName?.toLowerCase().includes(query) ?? false)
      || (item.description?.toLowerCase().includes(query) ?? false),
    )
  }, [latestPresented, query])

  // If a file is actively selected in preview, show the clean Orca File Preview pane.
  const activeFile = store.activePath ? store.files.find((file) => openFileKey(file) === store.activePath) : undefined
  if (activeFile) {
    return <OrcaFilePreviewPane store={store} file={activeFile} />
  }

  const rootCache = dirCache[rootPath]
  const rootLabel = rootPath === '.' ? t('wb.fe.workspace') : rootPath === '/' ? '/' : baseName(rootPath)
  const canGoUp = rootPath !== '' && rootPath !== '/' && rootPath !== '.'

  return (
    <div className="orca-fe-shell" data-testid="inspector-explorer">
      {/* Orca FileExplorerToolbar (32px) */}
      <div className="orca-pane-toolbar orca-fe-toolbar">
        {editingRoot ? (
          <form
            className="orca-fe-root-form"
            onSubmit={(e) => {
              e.preventDefault()
              if (rootDraft.trim()) jumpToRoot(rootDraft)
              else setEditingRoot(false)
            }}
          >
            <button
              type="button"
              className="orca-icon-btn"
              disabled={!canGoUp}
              title={t('insp.files.browser.up')}
              aria-label={t('insp.files.browser.up')}
              onClick={() => jumpToRoot(parentDirOf(rootPath))}
            >
              <ArrowUp size={13} aria-hidden />
            </button>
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
        ) : (
          <>
            <button
              type="button"
              className="orca-fe-root-btn"
              title={`${rootPath} — ${t('wb.fe.goToPath')}`}
              onClick={() => { setRootDraft(rootPath === '.' ? '' : rootPath); setEditingRoot(true) }}
            >
              <span className="orca-fe-root-name">{rootLabel}</span>
            </button>
            <div className="orca-pane-actions">
              <button
                type="button"
                className="orca-icon-btn"
                title={t('wb.fe.goToPath')}
                aria-label={t('wb.fe.goToPath')}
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
            </div>
          </>
        )}
      </div>

      {/* Orca FileExplorerQueryStrip: segmented Files / Delivered toggle + Orca NameFilter */}
      <div className="orca-fe-query">
        {latestPresented.length > 0 && (
          <div className="orca-seg-switch" role="tablist" aria-label={t('wb.fe.viewSwitch')}>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'tree'}
              className={cx('orca-seg-btn', viewMode === 'tree' && 'is-active')}
              onClick={() => setViewMode('tree')}
            >
              {t('insp.tab.files')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'delivered'}
              className={cx('orca-seg-btn', viewMode === 'delivered' && 'is-active')}
              onClick={() => setViewMode('delivered')}
            >
              <span>{t('wb.start.deliverables')}</span>
              <span className="orca-seg-count">{latestPresented.length}</span>
            </button>
          </div>
        )}

        <form
          className="orca-fe-filter"
          onSubmit={(e) => {
            e.preventDefault()
            const trimmed = filterQuery.trim()
            if (trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
              setFilterQuery('')
              jumpToRoot(trimmed)
            }
          }}
        >
          <ListFilter size={13} className="orca-fe-filter-ic" aria-hidden />
          <input
            type="text"
            data-explorer-query-input="files"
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
              <X size={12} aria-hidden />
            </button>
          )}
        </form>
      </div>

      {/* Scrollable Explorer Body */}
      <div className="orca-fe-scroll">
        {/* Agent-presented deliverables section (always visible in Delivered mode, or pinned collapsible at top) */}
        {latestPresented.length > 0 && (viewMode === 'delivered' || deliveredOpen || !query) && (
          <section className="orca-fe-section" data-testid="inspector-presented">
            {viewMode === 'tree' && (
              <button
                type="button"
                className="orca-fe-sec-head"
                aria-expanded={deliveredOpen}
                onClick={() => setDeliveredOpen((v) => !v)}
              >
                {deliveredOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                <PackageCheck size={12} aria-hidden />
                <span>{t('insp.files.presented')}</span>
                <span className="orca-pane-count">{filteredPresented.length}</span>
              </button>
            )}
            {(viewMode === 'delivered' || deliveredOpen) && (
              <ul className="orca-fe-delivered-list" role="list">
                {filteredPresented.map((item) => {
                  const itemKey = openFileKey(item)
                  const name = item.title?.trim() || baseName(item.path)
                  const pathHint = item.deviceName ? `${item.deviceName} · ${item.path}` : item.path
                  return (
                    <li key={`${item.toolId}:${itemKey}`}>
                      <button
                        type="button"
                        className="orca-fe-delivered-row"
                        title={pathHint}
                        onClick={() => store.openPresented(itemKey)}
                      >
                        <FileTypeIcon name={baseName(item.path)} size={14} />
                        <span className="orca-fe-delivered-main">
                          <span className="orca-fe-delivered-name">{name}</span>
                          <span className="orca-fe-delivered-path">{pathHint}</span>
                          {item.description !== undefined && (
                            <span className="orca-fe-delivered-desc">{item.description}</span>
                          )}
                        </span>
                      </button>
                    </li>
                  )
                })}
                {filteredPresented.length === 0 && (
                  <li className="orca-fe-tree-note">{t('wb.fe.noMatch')}</li>
                )}
              </ul>
            )}
          </section>
        )}

        {/* Open files quick strip when user navigated back to Explorer tree */}
        {viewMode === 'tree' && store.files.length > 0 && (
          <section className="orca-fe-section">
            <button
              type="button"
              className="orca-fe-sec-head"
              aria-expanded={openEditorsOpen}
              onClick={() => setOpenEditorsOpen((v) => !v)}
            >
              {openEditorsOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
              <span>{t('insp.files.list')}</span>
              <span className="orca-pane-count">{store.files.length}</span>
            </button>
            {openEditorsOpen && (
              <ul className="orca-fe-open-list" role="list">
                {store.files.map((item) => {
                  const itemKey = openFileKey(item)
                  const name = item.title?.trim() || baseName(item.path)
                  const pathHint = item.deviceName ? `${item.deviceName} · ${item.path}` : item.path
                  return (
                    <li key={itemKey} className="orca-fe-open-item">
                      <button
                        type="button"
                        className="orca-fe-open-row"
                        title={pathHint}
                        onClick={() => store.setActiveFile(itemKey)}
                      >
                        <FileTypeIcon name={baseName(item.path)} size={14} />
                        <span className="orca-fe-row-name">{name}</span>
                        <span className="orca-fe-row-hint">{pathHint}</span>
                      </button>
                      <button
                        type="button"
                        className="orca-fe-open-close"
                        aria-label={t('insp.files.close', { name })}
                        onClick={() => store.closeFile(itemKey)}
                      >
                        <X size={11} aria-hidden />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )}

        {/* Expandable Multi-Level Workspace File Tree (Orca FileExplorerFilesTreePane) */}
        {viewMode === 'tree' && (
          <div className="orca-fe-tree" data-testid="inspector-file-tree" role="tree" aria-label={t('wb.act.explorer')}>
            {rootCache?.loading && treeRows.length === 0 && (
              <div className="orca-fe-tree-note">
                <Loader2 size={13} className="cx-spin" aria-hidden />
                <span>{t('insp.files.loading')}</span>
              </div>
            )}
            {!rootCache?.loading && rootCache?.error && (
              <div className="orca-fe-tree-note is-error">
                <span>{t('insp.files.browser.error', { code: rootCache.error })}</span>
                <button type="button" className="orca-fe-retry" onClick={() => { void loadDir(rootPath) }}>
                  {t('insp.terminal.retry')}
                </button>
              </div>
            )}
            {!rootCache?.loading && !rootCache?.error && treeRows.length === 0 && (
              <div className="orca-fe-tree-empty">
                <p>{query ? t('wb.fe.noMatch') : t('insp.files.browser.empty')}</p>
                {!query && (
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
            {treeRows.map((row) => {
              const isDir = row.kind === 'dir'
              const status = resolveFileRowChangeStatus(changeByPath, rootPath, row)
              return (
                <div key={row.path} className="orca-fe-row-wrap">
                  <button
                    type="button"
                    role="treeitem"
                    aria-expanded={isDir ? row.isExpanded : undefined}
                    data-file-explorer-row=""
                    data-kind={row.kind}
                    title={row.path}
                    className={cx('orca-fe-row', isDir && 'is-dir', status && `has-status-${status.toLowerCase()}`)}
                    style={{ paddingLeft: `${row.depth * 16 + 8}px` }}
                    onClick={() => {
                      if (isDir) handleToggleDir(row.path)
                      else store.openFile({ path: row.path })
                    }}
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
                  {isDir && row.isExpanded && row.error && (
                    <div className="orca-fe-row-err" style={{ paddingLeft: `${(row.depth + 1) * 16 + 8}px` }}>
                      {t('insp.files.browser.error', { code: row.error })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
