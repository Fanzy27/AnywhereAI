// Building blocks for the docs page: Feishu-style tree, search, rows, outline+info panel, editor.
import { forwardRef, useCallback, useDeferredValue, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { BookOpen, Briefcase, FileCode2, FilePlus2, FileQuestion, FolderOpen, Heart, History, ListChecks, Loader2, MoreHorizontal, RefreshCw, RotateCcw, ScrollText, Scale, SearchX, Undo2, UserRound, WifiOff, type LucideIcon } from 'lucide-react'
import { CalendarDays, ChevronDown, ChevronRight, FileText, Folder, Lock, Plus, Search, Settings, AiMark, X } from '../../ui/icons'
import type { DocNode, ProjectView, Session } from '../../data/types'
import { sessionTitle } from '../../features/chat/sessionTitle'
import { isNonNormalPrivacy } from '../../features/chat/sessionPreview'
import { NOW } from '../../lib/clock'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, EmptyState, Kbd, Pill, Segmented, SelectField, createImeGuard, cx } from '../../ui'
import { useListLongPress } from '../../ui/useLongPress'
import { formatShortcut } from '../../lib/platform'
import { Markdown, type MdCtx } from './markdown'
import type { Revision } from './data'
import type { CleanupBatchRecord } from '../../features/docs/docsCleanupModel'
import { activeCleanupBatches } from '../../features/docs/docsCleanupModel'
import type { DocAudience, DocDisplayTier } from './docsLayering'
import { DocDiffView } from './DocDiffView'
import { parseSnippetSegments, type AgentAccess, type DocSearchMode } from '../../lib/api/docBackend'
import { useLiveMode } from '../../lib/api/hub'
import { fetchReportWorkers, openWorkerDrawer, type ReportKind, type ReportWorkerSummary } from '../../lib/api/reports'
import { validate, type Issue } from './validate'
import { isFenceClose, parseFenceOpen } from './liveEdit'
import { extractHtmlHeadings, isHtmlDocPath } from './docMedia'

/* ---------- shared helpers ---------- */
export interface Flat { node: DocNode; trail: DocNode[] }
export const flatten = (nodes: DocNode[], trail: DocNode[] = []): Flat[] =>
  nodes.flatMap((n) => [{ node: n, trail }, ...(n.children ? flatten(n.children, [...trail, n]) : [])])

/** Store timestamps are local `YYYY-MM-DDTHH:mm:ss` strings (no zone). */
export const parseStamp = (s?: string) => (s ? new Date(s) : undefined)
export const agoMin = (s?: string) => { const d = parseStamp(s); return d ? Math.max(0, Math.round((NOW.getTime() - d.getTime()) / 60000)) : 0 }
export const isoAgo = (min: number) => new Date(NOW.getTime() - min * 60000).toISOString()

const TYPE_ICON: Record<string, LucideIcon> = { folder: Folder, project: Briefcase, 'project-log': ScrollText, 'project-decisions': Scale, daily: CalendarDays, 'review-week': CalendarDays, 'review-month': CalendarDays, memory: AiMark, 'bot-org': Settings, 'bot-profile': UserRound, 'bot-memory': AiMark, person: UserRound, paper: BookOpen, tasks: ListChecks, area: Heart, system: ScrollText, html: FileCode2, note: FileText }
export const typeIcon = (type: string) => TYPE_ICON[type] ?? FileText
export const typeLabel = (t: TFn, type: string) => { const k = `docs.type.${type}`; const s = t(k); return s === k ? type : s }

const CORE_ROOT_LOCKED = new Set(['inbox', 'journal', 'calendar', 'projects', 'people', 'system', 'memory'])

export function ZoneMark({ zone, size = 12 }: { zone: DocNode['zone']; size?: number }) {
  const t = useT()
  if (zone === 'personal') return <Lock size={size} className="docs-zone-ic" role="img" aria-label={t('docs.zone.personal')} />
  if (zone === 'system') return <Settings size={size} className="docs-zone-ic" role="img" aria-label={t('docs.zone.system')} />
  if (zone === 'sealed') return <Lock size={size} className="docs-zone-ic" role="img" aria-label={t('docs.zone.sealed')} />
  return null
}

/* ---------- search box ---------- */
export const SearchBox = forwardRef<HTMLInputElement, {
  value: string
  onChange: (v: string) => void
  onNavigate?: (action: 'down' | 'up' | 'enter') => void
}>(function SearchBox({ value, onChange, onNavigate }, ref) {
  const t = useT()
  const inner = useRef<HTMLInputElement>(null)
  const imeRef = useRef(createImeGuard())
  useImperativeHandle(ref, () => inner.current!)
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (imeRef.current.shouldIgnore(e)) return
    if (e.key === 'Escape') { onChange(''); inner.current?.blur(); return }
    if (!value.trim() || !onNavigate) return
    if (e.key === 'ArrowDown') { e.preventDefault(); onNavigate('down'); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); onNavigate('up'); return }
    if (e.key === 'Enter') { e.preventDefault(); onNavigate('enter') }
  }
  return (
    <div className="docs-search">
      <Search size={15} aria-hidden />
      <input
        ref={inner}
        className="docs-search-in"
        type="search"
        value={value}
        placeholder={t('docs.search.ph')}
        aria-label={t('docs.search.label')}
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={(e) => imeRef.current.onCompositionStart(e.currentTarget)}
        onCompositionEnd={() => imeRef.current.onCompositionEnd()}
        onKeyDown={handleKeyDown}
      />
      {value ? <button className="docs-search-x" onClick={() => { onChange(''); inner.current?.focus() }} aria-label={t('docs.search.clear')}><X size={13} aria-hidden /></button> : <Kbd>/</Kbd>}
    </div>
  )
})

/* ---------- inline tree input (rename & new folder) ---------- */
function InlineTreeInput({ value, placeholder, onChange, onCommit, onCancel }: {
  value: string; placeholder: string; onChange: (v: string) => void; onCommit: () => void; onCancel: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const doneRef = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.select()
  }, [])
  return (
    <input
      ref={ref}
      type="text"
      className="docs-tinline"
      value={value}
      placeholder={placeholder}
      aria-label={placeholder}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); doneRef.current = true; onCommit() }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); doneRef.current = true; onCancel() }
      }}
      onBlur={() => {
        if (doneRef.current) return
        doneRef.current = true
        if (value.trim()) onCommit(); else onCancel()
      }}
    />
  )
}

/* ---------- Real-filesystem sidebar tree (folders are folders, documents are leaves) ---------- */
export interface TreeRenameTarget {
  path: string
  isFolder: boolean
}

export const DOC_TREE_DRAG_MIME = 'application/x-anywhereai-doc-node'
export interface DocTreeDragPayload { path: string; isFolder: boolean }

export function parseDocTreeDragData(dt: DataTransfer | null | undefined, fallback: DocTreeDragPayload | null): DocTreeDragPayload | null {
  if (fallback) return fallback
  if (!dt) return null
  try {
    const raw = dt.getData(DOC_TREE_DRAG_MIME)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.path === 'string' && typeof parsed.isFolder === 'boolean') {
        return { path: parsed.path, isFolder: parsed.isFolder }
      }
    }
  } catch { /* ignore */ }
  const plain = dt.getData('text/plain')
  return plain ? { path: plain, isFolder: false } : null
}

export interface TreeProps {
  nodes: DocNode[]
  current?: string
  docPaths?: ReadonlySet<string>
  open: Set<string>
  toggle: (p: string) => void
  onOpen: (p: string) => void
  onContextMenu?: (e: React.MouseEvent, n: DocNode) => void
  onLongPress?: (x: number, y: number, n: DocNode) => void
  onQuickCreate?: (n: DocNode) => void
  onQuickMenu?: (e: React.MouseEvent, n: DocNode) => void
  renamingTarget?: TreeRenameTarget | null
  renameValue?: string
  onRenameChange?: (v: string) => void
  onRenameCommit?: () => void
  onRenameCancel?: () => void
  creatingFolderIn?: string | null
  newFolderName?: string
  onNewFolderChange?: (v: string) => void
  onNewFolderCommit?: () => void
  onNewFolderCancel?: () => void
  onDropMove?: (srcPath: string, srcIsFolder: boolean, targetPath: string, targetIsFolder: boolean, pos: 'into' | 'before' | 'after') => void
  /** Shared across mainTreeNodes & footerTreeNodes + root drop zone so cross-section dragging works seamlessly. */
  sharedDragRef?: React.MutableRefObject<DocTreeDragPayload | null>
  onDragStateChange?: (payload: DocTreeDragPayload | null) => void
  recentAgent: (n: DocNode) => boolean
  iconOf?: (n: DocNode) => LucideIcon | undefined
  ariaLabel?: string
}

export function Tree({
  nodes, current, docPaths, open, toggle, onOpen, onContextMenu, onLongPress, onQuickCreate, onQuickMenu,
  renamingTarget, renameValue = '', onRenameChange, onRenameCommit, onRenameCancel,
  creatingFolderIn, newFolderName = '', onNewFolderChange, onNewFolderCommit, onNewFolderCancel,
  onDropMove, sharedDragRef, onDragStateChange, recentAgent, iconOf, ariaLabel,
}: TreeProps) {
  const t = useT()
  const visible = nodes.filter((n) => n.zone !== 'sealed')
  const [dragging, setDragging] = useState<DocTreeDragPayload | null>(null)
  const [drop, setDrop] = useState<{ key: string; pos: 'into' | 'before' | 'after' } | null>(null)
  const localDragSrcRef = useRef<DocTreeDragPayload | null>(null)
  const dragSrcRef = sharedDragRef ?? localDragSrcRef
  const expandTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const longPressHandlers = useListLongPress<DocNode>(
    (n, pt) => { if (!n.virtual) onLongPress?.(pt.x, pt.y, n) },
    { disabled: !onLongPress },
  )

  useEffect(() => () => { if (expandTimer.current) clearTimeout(expandTimer.current) }, [])

  const clearDrag = () => {
    dragSrcRef.current = null
    setDragging(null)
    setDrop(null)
    onDragStateChange?.(null)
    if (expandTimer.current) { clearTimeout(expandTimer.current); expandTimer.current = undefined }
  }

  const isBeingRenamed = (n: DocNode): boolean =>
    Boolean(renamingTarget && renamingTarget.path === n.path && renamingTarget.isFolder === (n.type === 'folder'))

  const canDrag = (n: DocNode): boolean =>
    Boolean(onDropMove) && !n.virtual && n.zone !== 'system' && !CORE_ROOT_LOCKED.has(n.path) && !n.path.startsWith('system/') && !isBeingRenamed(n)

  const canQuickAdd = (n: DocNode): boolean => {
    // Real filesystem: only directories can have files created inside them
    if (n.type !== 'folder') return false
    if (!onQuickCreate || n.virtual || n.zone === 'system' || n.path === 'system' || n.path.startsWith('system/')) return false
    if (n.path === 'memory' || n.path === 'calendar' || n.path.startsWith('calendar/') || n.path.startsWith('journal/')) return false
    return true
  }

  const canDropInto = (src: { path: string; isFolder: boolean }, target: DocNode): boolean => {
    // Real filesystem: only directories accept items dropped into them
    if (target.type !== 'folder') return false
    if (target.virtual || target.zone === 'system' || target.path === 'system' || target.path.startsWith('system/')) return false
    if (target.path === 'memory' || target.path === 'calendar' || target.path.startsWith('calendar/') || target.path.startsWith('journal/')) return false
    if (src.isFolder && (target.path === src.path || target.path.startsWith(src.path + '/'))) return false
    return true
  }

  const hasAgent = (n: DocNode): boolean => recentAgent(n) || (n.type === 'folder' && !!n.children?.some(hasAgent))

  const newFolderRow = (depth: number): ReactNode => (
    <li key="__new_folder__" role="none">
      <div className="docs-trow is-inline-edit" style={{ ['--depth' as string]: depth }}>
        <span className="docs-tchev docs-tchev-0" aria-hidden />
        <span className="docs-tlabel-in">
          <Folder size={14} strokeWidth={1.8} aria-hidden />
          <InlineTreeInput
            value={newFolderName}
            placeholder={t('docs.tree.newFolderPh')}
            onChange={(v) => onNewFolderChange?.(v)}
            onCommit={() => onNewFolderCommit?.()}
            onCancel={() => onNewFolderCancel?.()}
          />
        </span>
      </div>
    </li>
  )

  const row = (n: DocNode, depth: number): ReactNode => {
    const isFolder = n.type === 'folder'
    const nodeKey = `${isFolder ? 'd' : 'f'}:${n.path}`
    const kids = isFolder ? (n.children ?? []).filter((c) => c.zone !== 'sealed') : []
    const creatingHere = isFolder && creatingFolderIn === n.path
    const hasKids = isFolder && (kids.length > 0 || creatingHere)
    const expanded = isFolder && (open.has(n.path) || creatingHere)
    const isRenaming = isBeingRenamed(n)
    const Ic = isFolder ? (iconOf?.(n) ?? (expanded ? FolderOpen : Folder)) : (iconOf?.(n) ?? typeIcon(n.type))
    const dot = isFolder ? (!expanded && hasAgent(n)) : recentAgent(n)
    const isDropHere = drop?.key === nodeKey ? drop.pos : null
    const draggable = canDrag(n)
    const isCur = current === n.path && (!isFolder || !docPaths?.has(n.path))
    const isDraggingThis = Boolean(dragging && dragging.path === n.path && dragging.isFolder === isFolder)

    const onDragOver = (e: React.DragEvent<HTMLDivElement>) => {
      const src = dragSrcRef.current
      if (!onDropMove || !src) return
      if (src.path === n.path && src.isFolder === isFolder) return
      if (src.isFolder && n.path.startsWith(src.path + '/')) return
      if (n.zone === 'system' || n.path === 'system' || n.path.startsWith('system/') || n.virtual) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      const rect = e.currentTarget.getBoundingClientRect()
      const ratio = (e.clientY - rect.top) / Math.max(1, rect.height)
      let pos: 'into' | 'before' | 'after'
      if (canDropInto(src, n) && (ratio >= 0.22 && ratio <= 0.78 || CORE_ROOT_LOCKED.has(n.path))) {
        pos = 'into'
      } else if (ratio < 0.5) {
        pos = 'before'
      } else {
        pos = 'after'
      }

      setDrop((prev) => (prev?.key === nodeKey && prev.pos === pos ? prev : { key: nodeKey, pos }))
      if (pos === 'into' && isFolder && !expanded) {
        if (!expandTimer.current) {
          expandTimer.current = setTimeout(() => {
            expandTimer.current = undefined
            toggle(n.path)
          }, 550)
        }
      } else if (expandTimer.current) {
        clearTimeout(expandTimer.current)
        expandTimer.current = undefined
      }
    }

    const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.stopPropagation()
      const src = parseDocTreeDragData(e.dataTransfer, dragSrcRef.current)
      const pos = drop?.key === nodeKey ? drop.pos : (isFolder ? 'into' : 'after')
      clearDrag()
      if (!src) return
      if (src.path === n.path && src.isFolder === isFolder) return
      if (src.isFolder && n.path.startsWith(src.path + '/')) return
      onDropMove?.(src.path, src.isFolder, n.path, isFolder, isFolder ? pos : (pos === 'into' ? 'after' : pos))
    }

    const rowLp = !n.virtual && !isRenaming && onLongPress ? longPressHandlers.bind(n) : {}

    return (
      <li key={n.id} role="none" className="docs-tnode">
        <div
          className={cx(
            'docs-trow',
            isFolder && 'is-folder',
            isCur && 'is-cur',
            isRenaming && 'is-inline-edit',
            isDraggingThis && 'is-dragging',
            isDropHere === 'into' && 'is-drop-into',
            isDropHere === 'before' && 'is-drop-before',
            isDropHere === 'after' && 'is-drop-after',
          )}
          style={{ ['--depth' as string]: depth }}
          data-tree-path={n.path}
          data-tree-kind={isFolder ? 'folder' : 'doc'}
          draggable={draggable}
          onDragStart={(e) => {
            if (!draggable) return
            const payload = { path: n.path, isFolder }
            dragSrcRef.current = payload
            setDragging(payload)
            onDragStateChange?.(payload)
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData(DOC_TREE_DRAG_MIME, JSON.stringify(payload))
            e.dataTransfer.setData('text/plain', n.path)
          }}
          onDragEnd={clearDrag}
          onDragOver={onDragOver}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDrop((prev) => (prev?.key === nodeKey ? null : prev))
              if (expandTimer.current) { clearTimeout(expandTimer.current); expandTimer.current = undefined }
            }
          }}
          onDrop={onDrop}
          onContextMenu={onContextMenu && !n.virtual ? (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(e, n) } : undefined}
          {...rowLp}
        >
          {isFolder ? (
            <button type="button" className={cx('docs-tchev', !hasKids && 'is-empty')} onClick={(e) => { e.stopPropagation(); toggle(n.path) }}
              aria-label={t(expanded ? 'docs.tree.collapse' : 'docs.tree.expand', { name: n.title })} aria-expanded={expanded}>
              {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            </button>
          ) : <span className="docs-tchev docs-tchev-0" aria-hidden />}

          {isRenaming ? (
            <span className="docs-tlabel-in">
              <Ic size={14} strokeWidth={1.8} aria-hidden />
              <InlineTreeInput
                value={renameValue}
                placeholder={t('docs.tree.renamePh')}
                onChange={(v) => onRenameChange?.(v)}
                onCommit={() => onRenameCommit?.()}
                onCancel={() => onRenameCancel?.()}
              />
            </span>
          ) : (
            <button type="button" className="docs-tlabel" role="treeitem" aria-selected={isCur}
              aria-current={isCur ? 'page' : undefined} aria-expanded={isFolder ? expanded : undefined}
              onClick={() => {
                if (isFolder) { toggle(n.path); return }
                onOpen(n.path)
              }}>
              <Ic size={14} strokeWidth={1.8} aria-hidden />
              <span className="clamp-1">{n.title}</span>
              <ZoneMark zone={n.zone} />
              {dot && <span className="docs-adot" role="img" aria-label={t('docs.tree.agentDot')} />}
            </button>
          )}

          {!isRenaming && !n.virtual && (
            <span className="docs-tact" onClick={(e) => e.stopPropagation()}>
              {canQuickAdd(n) && (
                <button type="button" className="docs-tact-btn"
                  title={t('docs.tree.quickNew', { name: n.title })}
                  aria-label={t('docs.tree.quickNew', { name: n.title })}
                  onClick={(e) => { e.stopPropagation(); onQuickCreate?.(n) }}>
                  <Plus size={13} aria-hidden />
                </button>
              )}
              {onQuickMenu && (
                <button type="button" className="docs-tact-btn"
                  title={t('docs.tree.more')} aria-label={t('docs.tree.more')}
                  onClick={(e) => { e.stopPropagation(); onQuickMenu(e, n) }}>
                  <MoreHorizontal size={13} aria-hidden />
                </button>
              )}
            </span>
          )}
        </div>

        {isFolder && hasKids && expanded && (
          <ul role="group" className="docs-tlist docs-tgroup" style={{ ['--depth' as string]: depth }}>
            {creatingHere && newFolderRow(depth + 1)}
            {kids.map((c) => row(c, depth + 1))}
          </ul>
        )}
      </li>
    )
  }

  return (
    <ul role="tree" aria-label={ariaLabel ?? t('docs.tree.label')} className="docs-tlist docs-troot">
      {creatingFolderIn === '' && newFolderRow(0)}
      {visible.map((n) => row(n, 0))}
    </ul>
  )
}

/* ---------- doc rows (home / folder) ---------- */
export function DocRow({ flat, by, ago, agent, onOpen }: { flat: Flat; by: 'human' | 'agent'; ago: number; agent?: string; onOpen: () => void }) {
  const t = useT(); const lang = useLang()
  const n = flat.node; const Ic = typeIcon(n.type)
  const crumb = flat.trail.length ? flat.trail.map((x) => x.title).join(' / ') : typeLabel(t, n.type)
  return (
    <button className="list-row docs-row" onClick={onOpen}>
      <span className={cx('tile tile-md', by === 'agent' && 'tile-agent')}><Ic size={18} strokeWidth={1.75} aria-hidden /></span>
      <span className="grow"><span className="clamp-1 docs-row-t">{n.title}<ZoneMark zone={n.zone} /></span><span className="sub clamp-1">{crumb}</span></span>
      <span className="docs-row-meta">
        {by === 'agent' ? <span className="agent-mark"><AiMark size={12} aria-hidden />{agent ?? t('common.agent')}</span> : <span className="muted"><UserRound size={12} aria-hidden /> {t('common.you')}</span>}
        <span className="faint">{relTime(isoAgo(ago), lang)}</span>
      </span>
    </button>
  )
}

export function ZoneGuide() {
  const t = useT()
  const rows: { z: 'open' | 'personal' | 'system'; ic: ReactNode }[] = [
    { z: 'open', ic: <Folder size={18} aria-hidden /> }, { z: 'personal', ic: <Lock size={18} aria-hidden /> }, { z: 'system', ic: <Settings size={18} aria-hidden /> },
  ]
  return (
    <ul className="docs-zones">
      {rows.map((r) => (
        <li key={r.z}><span className="tile tile-md">{r.ic}</span>
          <span><strong>{t(`docs.zone.${r.z}`)}</strong><span className="muted docs-zone-d">{t(`docs.zone.${r.z}.desc`)}</span></span></li>
      ))}
    </ul>
  )
}

/* ---------- search results ---------- */
export interface Hit {
  path: string
  title: string
  type: string
  zone: DocNode['zone']
  audience?: DocAudience
  displayTier?: DocDisplayTier
  inTitle: boolean
  snippet?: { pre: string; hit: string; post: string }
  rawSnippet?: string
  line?: number
  matchedBy?: ('vector' | 'fts' | 'substring')[]
  score?: number
}
export function SearchResults({
  q,
  hits,
  hiddenHits = [],
  showHidden = false,
  onToggleHidden,
  mode,
  degradedReason,
  loading,
  activeIdx = 0,
  onActiveIdxChange,
  onOpen,
  onClear,
}: {
  q: string
  hits: Hit[]
  hiddenHits?: Hit[]
  showHidden?: boolean
  onToggleHidden?: () => void
  mode?: DocSearchMode
  degradedReason?: string
  loading?: boolean
  activeIdx?: number
  onActiveIdxChange?: (idx: number) => void
  onOpen: (p: string, line?: number, query?: string) => void
  onClear: () => void
}) {
  const t = useT()
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([])
  const visibleHits = useMemo(() => (showHidden ? [...hits, ...hiddenHits] : hits), [hits, hiddenHits, showHidden])
  const safeIdx = visibleHits.length > 0 ? Math.max(0, Math.min(activeIdx, visibleHits.length - 1)) : -1

  useEffect(() => {
    if (safeIdx >= 0) rowRefs.current[safeIdx]?.scrollIntoView({ block: 'nearest' })
  }, [safeIdx])

  if (loading && !hits.length && !hiddenHits.length) {
    return <p className="faint docs-results-n" role="status" aria-live="polite">{t('docs.search.searching')}</p>
  }
  if (!hits.length && !hiddenHits.length) {
    return <EmptyState icon={SearchX} title={t('docs.search.none', { q })} body={t('docs.search.noneBody')} action={<Button onClick={onClear}>{t('docs.search.clear')}</Button>} />
  }
  const mark = (s: string) => { const i = s.toLowerCase().indexOf(q.trim().toLowerCase()); return i < 0 ? s : <>{s.slice(0, i)}<mark className="docs-mark">{s.slice(i, i + q.trim().length)}</mark>{s.slice(i + q.trim().length)}</> }

  const renderHitRow = (h: Hit, idx: number, hiddenTier = false) => {
    const Ic = typeIcon(h.type)
    const segments = h.rawSnippet ? parseSnippetSegments(h.rawSnippet, q) : null
    const active = idx === safeIdx
    return (
      <button
        key={h.path}
        ref={(el) => { rowRefs.current[idx] = el }}
        type="button"
        role="option"
        aria-selected={active}
        className={cx('list-row docs-hit', active && 'is-active', hiddenTier && 'is-hidden-tier')}
        onMouseEnter={() => onActiveIdxChange?.(idx)}
        onClick={() => onOpen(h.path, h.line, q.trim())}
      >
        <span className="tile tile-md"><Ic size={18} strokeWidth={1.75} aria-hidden /></span>
        <span className="grow">
          <span className="docs-row-t clamp-1">{mark(h.title)}<ZoneMark zone={h.zone} /></span>
          {segments && segments.length > 0 ? (
            <span className="docs-snip clamp-2">
              {segments.map((seg, si) => (seg.hit ? <mark key={si} className="docs-mark">{seg.text}</mark> : <span key={si}>{seg.text}</span>))}
            </span>
          ) : h.snippet && (
            <span className="docs-snip clamp-2">{h.snippet.pre}<mark className="docs-mark">{h.snippet.hit}</mark>{h.snippet.post}</span>
          )}
          <span className="faint docs-hit-p row gap-2 wrap">
            <span>{h.path}{h.line ? ` · ${t('docs.line', { n: h.line })}` : ''}</span>
            {hiddenTier && <span className="docs-hit-tag is-agent-tier">{t('docs.search.hiddenTag')}</span>}
            {h.matchedBy?.includes('vector') && <span className="docs-hit-tag">{t('docs.search.matchVector')}</span>}
            {h.matchedBy?.includes('fts') && <span className="docs-hit-tag">{t('docs.search.matchFts')}</span>}
          </span>
        </span>
      </button>
    )
  }

  return (
    <div className="docs-results">
      <div className="docs-search-bar">
        <p className="faint docs-results-n" aria-live="polite">
          {hits.length > 0
            ? t('docs.search.count', { n: hits.length, q })
            : t('docs.search.noneMain', { q })}
        </p>
        {mode && (
          <Pill tone={mode === 'hybrid' ? 'accent' : undefined}>
            {t(`docs.search.mode.${mode}`)}
          </Pill>
        )}
        {loading && <span className="faint docs-search-busy">{t('docs.search.searching')}</span>}
      </div>
      {degradedReason && mode && mode !== 'hybrid' && (
        <p className="faint docs-search-degraded">{t('docs.search.mode.degraded')}</p>
      )}
      {hits.length > 0 && (
        <div className="list docs-flat" role="listbox" aria-label={t('docs.search.label')}>
          {hits.map((h, idx) => renderHitRow(h, idx, false))}
        </div>
      )}
      {hiddenHits.length > 0 && (
        <div className="docs-search-hidden-wrap" data-testid="docs-search-hidden-banner">
          {!showHidden ? (
            <div className="docs-search-hidden-bar" role="status" aria-live="polite">
              <span>{t('docs.search.hiddenMore', { n: hiddenHits.length })}</span>
              <span aria-hidden>·</span>
              <button
                type="button"
                className="docs-search-hidden-btn"
                data-testid="docs-search-reveal-hidden"
                onClick={onToggleHidden}
              >
                {t('docs.search.hiddenShow')}
              </button>
            </div>
          ) : (
            <>
              <div className="docs-search-hidden-head">
                <span className="eyebrow">{t('docs.search.hiddenHeading', { n: hiddenHits.length })}</span>
                <button
                  type="button"
                  className="docs-search-hidden-btn"
                  data-testid="docs-search-hide-hidden"
                  onClick={onToggleHidden}
                >
                  {t('docs.search.hiddenHide')}
                </button>
              </div>
              <div className="list docs-flat" role="listbox" aria-label={t('docs.search.hiddenHeading', { n: hiddenHits.length })}>
                {hiddenHits.map((h, idx) => renderHitRow(h, hits.length + idx, true))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

export type NotFoundReason = 'loading' | 'not_found' | 'forbidden' | 'offline' | 'error'

export function NotFound({
  path,
  reason = 'not_found',
  onHome,
  onRetry,
  onCreate,
}: {
  path: string
  reason?: NotFoundReason
  onHome: () => void
  onRetry?: () => void
  onCreate?: () => void
}) {
  const t = useT()
  if (reason === 'loading') {
    return (
      <EmptyState
        icon={Loader2}
        title={t('docs.nf.loading')}
        body={path}
      />
    )
  }
  const icon = reason === 'forbidden' ? Lock : reason === 'offline' ? WifiOff : FileQuestion
  const title = reason === 'forbidden'
    ? t('docs.nf.forbiddenTitle')
    : reason === 'offline'
      ? t('docs.nf.offlineTitle')
      : reason === 'error'
        ? t('docs.nf.errorTitle')
        : t('docs.nf.title')
  const body = reason === 'forbidden'
    ? t('docs.nf.forbiddenBody', { path })
    : reason === 'offline'
      ? t('docs.nf.offlineBody', { path })
      : reason === 'error'
        ? t('docs.nf.errorBody', { path })
        : t('docs.nf.body', { path })
  return (
    <EmptyState
      icon={icon}
      title={title}
      body={body}
      action={
        <div className="row gap-2 wrap" data-testid="docs-not-found" data-reason={reason}>
          {reason === 'not_found' && onCreate && (
            <Button variant="primary" icon={FilePlus2} onClick={onCreate} data-testid="docs-not-found-create">
              {t('docs.notFound.create')}
            </Button>
          )}
          {onRetry && <Button variant="secondary" icon={RefreshCw} onClick={onRetry}>{t('docs.nf.retry')}</Button>}
          <Button variant={reason === 'not_found' && onCreate ? 'secondary' : 'primary'} onClick={onHome}>{t('docs.nf.home')}</Button>
        </div>
      }
    />
  )
}

/* ---------- outline helper ---------- */
export interface OutlineHeading { level: 2 | 3 | 4; text: string; line: number; id?: string }
export function extractHeadings(body: string, path?: string): OutlineHeading[] {
  if (path && isHtmlDocPath(path)) {
    return extractHtmlHeadings(body).map((h, idx) => ({ level: h.level, text: h.text, line: idx, id: h.id || `aa-heading-${idx}` }))
  }
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  if (lines[0]?.trim() === '---') {
    i = 1
    while (i < lines.length && lines[i]!.trim() !== '---') i++
    if (i < lines.length) i++
  }
  const out: OutlineHeading[] = []
  let fence: { ch: '`' | '~'; len: number } | null = null
  for (; i < lines.length; i++) {
    const line = lines[i]!
    if (fence !== null) {
      if (isFenceClose(line, fence.ch, fence.len)) fence = null
      continue
    }
    const fo = parseFenceOpen(line)
    if (fo) { fence = { ch: fo.ch, len: fo.len }; continue }
    const hm = /^(#{2,4})\s+(.+?)\s*#*$/.exec(line)
    if (!hm) continue
    const text = hm[2]!
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/[*`~]/g, '')
      .trim()
    if (text) out.push({ level: hm[1]!.length as 2 | 3 | 4, text, line: i })
  }
  return out
}

const REPORT_KIND_I18N: Record<ReportKind, string> = {
  morning_brief: 'cx.hub.type.morning_brief',
  evening_brief: 'cx.hub.type.evening_brief',
  daily_digest: 'cx.hub.type.daily_digest',
  weekly_review: 'cx.hub.type.weekly_review',
  monthly_review: 'cx.hub.type.monthly_review',
}

function isReportLinkedDoc(node: DocNode): boolean {
  if (node.type === 'daily' || node.type === 'review-week' || node.type === 'review-month') return true
  if (node.type === 'project' || node.type === 'project-log' || node.type === 'project-decisions') return true
  return node.path.startsWith('journal/') || node.path.startsWith('projects/')
}

export function jumpToHeadingLine(line: number, container?: HTMLElement | null) {
  const scope: ParentNode = container ?? document
  const el = scope.querySelector<HTMLElement>(`[data-heading-line="${line}"]`)
    ?? scope.querySelector<HTMLElement>('.docs-live-ed')
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  el.classList.add('is-flash')
  window.setTimeout(() => el.classList.remove('is-flash'), 900)
}

/** Scoped IntersectionObserver + scroll fallback tracking the active Markdown heading inside `.docs-center`. */
function useOutlineScrollSpy(
  headings: OutlineHeading[],
  scrollContainerRef?: RefObject<HTMLElement | null>,
  enabled = true,
): [number | null, (line: number | null) => void] {
  const [activeLine, setActiveLine] = useState<number | null>(() => headings[0]?.line ?? null)
  const lockedUntilRef = useRef(0)

  useEffect(() => {
    setActiveLine(headings[0]?.line ?? null)
  }, [headings])

  const setManual = useCallback((line: number | null) => {
    lockedUntilRef.current = Date.now() + 500
    setActiveLine(line)
  }, [])

  useEffect(() => {
    const root = scrollContainerRef?.current
    if (!enabled || !root || headings.length === 0) return

    const trackedLines = new Set(headings.map((h) => h.line))
    const getTrackedNodes = () =>
      Array.from(root.querySelectorAll<HTMLElement>('[data-heading-line]')).filter((el) =>
        trackedLines.has(Number(el.dataset.headingLine)),
      )

    const resolveActiveByScroll = () => {
      if (Date.now() < lockedUntilRef.current) return
      const nodes = getTrackedNodes()
      if (nodes.length === 0) return
      const atBottom = root.scrollHeight > root.clientHeight + 2 && root.scrollTop + root.clientHeight >= root.scrollHeight - 4
      if (atBottom) {
        const lastLine = Number(nodes[nodes.length - 1]!.dataset.headingLine)
        if (Number.isFinite(lastLine)) setActiveLine((cur) => (cur === lastLine ? cur : lastLine))
        return
      }
      const rootTop = root.getBoundingClientRect().top
      let bestLine = Number(nodes[0]!.dataset.headingLine)
      for (const el of nodes) {
        const relTop = el.getBoundingClientRect().top - rootTop
        if (relTop <= 110) {
          bestLine = Number(el.dataset.headingLine)
        } else {
          break
        }
      }
      if (Number.isFinite(bestLine)) {
        setActiveLine((cur) => (cur === bestLine ? cur : bestLine))
      }
    }

    let io: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        () => resolveActiveByScroll(),
        { root, rootMargin: '-8% 0px -72% 0px', threshold: [0, 1] },
      )
      for (const el of getTrackedNodes()) {
        io.observe(el)
      }
    }

    let rafId = 0
    const onScroll = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        resolveActiveByScroll()
      })
    }
    root.addEventListener('scroll', onScroll, { passive: true })
    resolveActiveByScroll()

    return () => {
      io?.disconnect()
      root.removeEventListener('scroll', onScroll)
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [enabled, headings, scrollContainerRef])

  return [activeLine, setManual]
}

/* ---------- Feishu-style whisper-quiet floating TOC rail ---------- */
export function FloatingToc({
  body,
  path,
  scrollContainerRef,
  onJumpHeading,
}: {
  body: string
  path?: string
  scrollContainerRef?: RefObject<HTMLElement | null>
  onJumpHeading?: (h: OutlineHeading) => void
}) {
  const t = useT()
  const headings = useMemo(() => extractHeadings(body, path), [body, path])
  const isHtml = Boolean(path && isHtmlDocPath(path))
  const [activeLine, setActiveLine] = useOutlineScrollSpy(headings, scrollContainerRef, !isHtml)

  if (headings.length === 0) return null

  return (
    <aside className="docs-float-toc" aria-label={t('docs.toc.floating')} data-testid="docs-floating-toc">
      <div className="docs-float-toc-bars" aria-hidden>
        {headings.slice(0, 18).map((h) => (
          <span
            key={`${h.line}:${h.text}`}
            className={cx('docs-float-toc-bar', `l${h.level}`, activeLine === h.line && 'is-on')}
          />
        ))}
      </div>
      <nav className="docs-float-toc-pop" aria-label={t('docs.toc.floating')}>
        <div className="docs-float-toc-h">{t('docs.toc.floating')}</div>
        <ul className="docs-float-toc-list">
          {headings.map((h) => (
            <li key={`${h.line}:${h.text}`} className={`docs-outline-l${h.level}`}>
              <button
                type="button"
                className={cx('docs-outline-btn', activeLine === h.line && 'is-active')}
                onClick={() => {
                  setActiveLine(h.line)
                  if (onJumpHeading) onJumpHeading(h)
                  else jumpToHeadingLine(h.line, scrollContainerRef?.current)
                }}
              >
                <span className="clamp-1">{h.text}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  )
}

/* ---------- about + outline + backlinks panel (3-tab integrated drawer) ---------- */
export function AboutPanel({
  node,
  body = '',
  zone,
  backlinks,
  revs,
  access,
  onAccessChange,
  onOpen,
  hideTitle,
  linkedProject,
  projectSessions = [],
  onOpenSession,
  onRevertChangeset,
  onFetchRevisionBody,
  onRestoreRevision,
  canRestore = true,
  scrollContainerRef,
  onJumpHeading,
  cleanupHistory = [],
  onUndoCleanup,
}: {
  node: DocNode; body?: string; zone: DocNode['zone']; backlinks: Flat[]; revs: Revision[]; access?: AgentAccess; onAccessChange?: (a: AgentAccess) => void; onOpen: (p: string) => void; hideTitle?: boolean
  linkedProject?: ProjectView
  projectSessions?: Session[]
  onOpenSession?: (sessionId: string) => void
  onRevertChangeset?: (changesetId: string) => void
  onFetchRevisionBody?: (rev: Revision) => Promise<string | null>
  onRestoreRevision?: (body: string, rev: Revision) => Promise<void>
  canRestore?: boolean
  scrollContainerRef?: RefObject<HTMLElement | null>
  onJumpHeading?: (h: OutlineHeading) => void
  cleanupHistory?: readonly CleanupBatchRecord[]
  onUndoCleanup?: (record: CleanupBatchRecord) => Promise<void>
}) {
  const t = useT(); const lang = useLang()
  const live = useLiveMode()
  const headings = useMemo(() => extractHeadings(body, node.path), [body, node.path])
  const isHtml = isHtmlDocPath(node.path)
  const [activeHeadingLine, setActiveHeadingLine] = useOutlineScrollSpy(headings, scrollContainerRef, !isHtml)
  const [tab, setTab] = useState<'outline' | 'links' | 'info'>(() => (headings.length > 0 ? 'outline' : 'info'))
  const authors = useMemo(() => { const seen = new Map<string, boolean>(); revs.forEach((r) => { if (!seen.has(r.by)) seen.set(r.by, r.agent) }); return [...seen.entries()].slice(0, 4) }, [revs])
  const [workers, setWorkers] = useState<ReportWorkerSummary[]>([])
  const [openRevKey, setOpenRevKey] = useState<string | null>(null)
  const [revBodies, setRevBodies] = useState<Record<string, { status: 'loading' | 'ready' | 'error'; body?: string }>>({})
  const [restoringKey, setRestoringKey] = useState<string | null>(null)
  const [undoingCleanupId, setUndoingCleanupId] = useState<string | null>(null)
  const activeCleanups = useMemo(
    () => activeCleanupBatches(cleanupHistory).filter((rec) => rec.paths.includes(node.path)),
    [cleanupHistory, node.path],
  )

  useEffect(() => {
    setOpenRevKey(null)
    setRevBodies({})
    setRestoringKey(null)
  }, [node.path])

  const loadRevBody = useCallback(async (key: string, r: Revision) => {
    if (r.body !== undefined) {
      setRevBodies((prev) => ({ ...prev, [key]: { status: 'ready', body: r.body } }))
      return
    }
    if (!onFetchRevisionBody) {
      setRevBodies((prev) => ({ ...prev, [key]: { status: 'error' } }))
      return
    }
    setRevBodies((prev) => ({ ...prev, [key]: { status: 'loading' } }))
    try {
      const fetched = await onFetchRevisionBody(r)
      if (fetched === null) {
        setRevBodies((prev) => ({ ...prev, [key]: { status: 'error' } }))
      } else {
        setRevBodies((prev) => ({ ...prev, [key]: { status: 'ready', body: fetched } }))
      }
    } catch {
      setRevBodies((prev) => ({ ...prev, [key]: { status: 'error' } }))
    }
  }, [onFetchRevisionBody])

  const toggleRevCompare = (key: string, r: Revision) => {
    if (openRevKey === key) {
      setOpenRevKey(null)
      return
    }
    setOpenRevKey(key)
    const cached = revBodies[key]
    if (!cached || cached.status === 'error') {
      void loadRevBody(key, r)
    }
  }

  const handleJump = (h: OutlineHeading) => {
    setActiveHeadingLine(h.line)
    if (onJumpHeading) onJumpHeading(h)
    else jumpToHeadingLine(h.line, scrollContainerRef?.current)
  }

  useEffect(() => {
    if (!live || !isReportLinkedDoc(node)) { setWorkers([]); return }
    let alive = true
    void fetchReportWorkers({ docPath: node.path, limit: 10 })
      .then((list) => { if (alive) setWorkers(list) })
      .catch(() => { if (alive) setWorkers([]) })
    return () => { alive = false }
  }, [live, node.path, node.type])

  const openReportWorker = (w: ReportWorkerSummary) => {
    const scopeLabel = t(`reports.scope.${w.scopeKind}`)
    openWorkerDrawer(w.sessionId, {
      title: `${scopeLabel} · ${w.periodLabel}`,
      scopeKind: w.scopeKind,
      periodLabel: w.periodLabel,
      reportsIncluded: w.reportsIncluded,
      targetDocPath: w.targetDocPath,
      workerState: w.state,
    })
  }

  const workersSection = workers.length > 0 ? (
    <section aria-label={t('docs.about.reportWorkers')}>
      <div className="eyebrow row gap-1"><AiMark size={12} aria-hidden /> {t('docs.about.reportWorkers')}</div>
      <ul className="docs-worker-list">
        {workers.map((w) => {
          const phases = w.reportsIncluded
            .map((k) => {
              const key = REPORT_KIND_I18N[k as ReportKind]
              return key ? t(key) : k
            })
            .join(' · ')
          const latestHeadline = [...w.runs].reverse().find((r) => r.headline)?.headline
          return (
            <li key={w.scopeKey}>
              <button type="button" className="docs-worker-btn" onClick={() => openReportWorker(w)}>
                <span className="docs-worker-top">
                  <span className="clamp-1">{t(`reports.scope.${w.scopeKind}`)} · {w.periodLabel}</span>
                  <ChevronRight size={13} aria-hidden />
                </span>
                {phases && <span className="docs-worker-sub clamp-1">{phases}</span>}
                {latestHeadline && <span className="docs-worker-sub clamp-1">{latestHeadline}</span>}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  ) : null

  const backlinksBlock = (
    <section aria-label={t('docs.about.backlinks')}>
      <div className="eyebrow">{t('docs.about.backlinks')}</div>
      {backlinks.length ? (
        <ul className="docs-bl-cards">
          {backlinks.map((b) => (
            <li key={b.node.path}>
              <button type="button" className="docs-bl-card" onClick={() => onOpen(b.node.path)}>
                <span className="docs-bl-card-t clamp-1">{b.node.title}</span>
                <span className="docs-bl-card-p clamp-1">{b.trail.map((x) => x.title).join(' / ') || b.node.path}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="faint docs-about-b">{t('docs.about.noBacklinks')}</p>}
    </section>
  )

  return (
    <div className="stack gap-4 docs-about-in">
      {!hideTitle && (
        <div className="docs-rtabs" role="tablist" aria-label={t('docs.about.title')}>
          {([
            ['outline', t('docs.about.tabOutline')],
            ['links', backlinks.length > 0 ? t('docs.about.tabLinksCount', { n: backlinks.length }) : t('docs.about.tabLinks')],
            ['info', t('docs.about.tabHistory')],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={cx('docs-rtab', tab === key && 'is-active')}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {tab === 'outline' && !hideTitle ? (
        <div className="stack gap-5">
          <nav aria-label={t('docs.about.tabOutline')} className="docs-outline">
            {headings.length > 0 ? (
              <ul className="docs-outline-list">
                {headings.map((h) => (
                  <li key={`${h.line}:${h.text}`} className={`docs-outline-l${h.level}`}>
                    <button type="button" className={cx('docs-outline-btn', activeHeadingLine === h.line && 'is-active')} onClick={() => handleJump(h)}>
                      <span className="clamp-1">{h.text}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="faint docs-about-b">{t('docs.about.noOutline')}</p>
            )}
          </nav>
          {workersSection}
        </div>
      ) : tab === 'links' && !hideTitle ? (
        <div className="stack gap-5">
          {backlinksBlock}
        </div>
      ) : (
        <div className="stack gap-5">
          {hideTitle && headings.length > 0 && (
            <section aria-label={t('docs.about.tabOutline')}>
              <div className="eyebrow">{t('docs.about.tabOutline')}</div>
              <ul className="docs-outline-list docs-about-b">
                {headings.map((h) => (
                  <li key={`${h.line}:${h.text}`} className={`docs-outline-l${h.level}`}>
                    <button type="button" className={cx('docs-outline-btn', activeHeadingLine === h.line && 'is-active')} onClick={() => handleJump(h)}>
                      <span className="clamp-1">{h.text}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {workersSection}
          {linkedProject && (
            <section aria-label={t('projects.docs.aboutWorkdir')}>
              <div className="eyebrow row gap-1"><Folder size={12} aria-hidden /> {t('projects.docs.aboutWorkdir')}</div>
              <div className="docs-about-b stack gap-2">
                <div className="docs-proj-about-meta">
                  <strong>{linkedProject.name}</strong>
                  <span className="faint">{linkedProject.deviceName ?? linkedProject.deviceId}</span>
                </div>
                <code className="docs-proj-about-root">{linkedProject.rootPath}</code>
                <div className="eyebrow" style={{ marginTop: 4 }}>{t('projects.docs.aboutSessions', { n: projectSessions.length })}</div>
                {projectSessions.length > 0 ? (
                  <ul className="docs-about-list">
                    {projectSessions.slice(0, 6).map((s) => (
                      <li key={s.id}>
                        <button type="button" className="docs-wl docs-bl" onClick={() => onOpenSession?.(s.id)}>
                          {isNonNormalPrivacy(s.privacy) ? t('inbox.extract.confirm.privateTitle') : sessionTitle(s.title, t)}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="faint" style={{ margin: 0, fontSize: 'var(--fs-xs)' }}>{t('projects.docs.aboutNoSessions')}</p>
                )}
              </div>
            </section>
          )}
          <section aria-label={t('docs.about.zone')}>
            <div className="eyebrow">{t('docs.about.zone')}</div>
            <div className="docs-about-b">
              <div className="row gap-2">{zone === 'personal' ? <Lock size={14} aria-hidden /> : zone === 'system' ? <Settings size={14} aria-hidden /> : <Folder size={14} aria-hidden />}<strong>{t(`docs.zone.${zone}`)}</strong></div>
              <p className="muted">{t(`docs.perm.${zone}`)}</p>
              <div className="stack gap-1 docs-agent-access">
                <span className="faint">{t('docs.about.agentAccess')}</span>
                <SelectField
                  value={access ?? 'open'}
                  ariaLabel={t('docs.about.agentAccess')}
                  sheetTitle={t('docs.about.agentAccess')}
                  options={[
                    { value: 'open', label: t('docs.about.agentAccess.open') },
                    { value: 'read', label: t('docs.about.agentAccess.read') },
                  ]}
                  onChange={(v) => onAccessChange?.(v as AgentAccess)}
                />
                <span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>{t('docs.about.agentAccessHint')}</span>
              </div>
            </div>
          </section>
          <section aria-label={t('docs.about.authors')}>
            <div className="eyebrow">{t('docs.about.authors')}</div>
            <div className="row gap-2 wrap docs-about-b">
              {authors.map(([name, agent]) => <span key={name} className={cx('docs-about-who', agent && 'is-agent')}>{agent ? <AiMark size={12} aria-hidden /> : <UserRound size={12} aria-hidden />}{name}</span>)}
            </div>
          </section>
          {hideTitle && backlinksBlock}
          <section aria-label={t('docs.about.history')}>
            <div className="eyebrow row gap-1"><History size={12} aria-hidden /> {t('docs.about.history')}</div>
            {activeCleanups.length > 0 && onUndoCleanup && (
              <div className="docs-about-cleanup" data-testid="docs-about-cleanup-undo">
                {activeCleanups.slice(0, 2).map((rec) => (
                  <div key={rec.id} className="docs-about-cleanup-row">
                    <span className="docs-about-cleanup-meta">
                      <strong>{t('docs.cleanup.histSummary', { n: rec.itemCount })}</strong>
                      <span className="faint">{relTime(new Date(rec.appliedAt).toISOString(), lang)}</span>
                    </span>
                    <button
                      type="button"
                      className="docs-rev-undo"
                      disabled={undoingCleanupId === rec.id}
                      onClick={() => {
                        setUndoingCleanupId(rec.id)
                        void onUndoCleanup(rec).finally(() => setUndoingCleanupId(null))
                      }}
                    >
                      <Undo2 size={11} aria-hidden />
                      {t('docs.cleanup.undoAction')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            <ol className="docs-rev">
              {revs.map((r, i) => {
                const revKey = `${r.revision ?? 'idx'}:${i}:${r.changesetId ?? r.ago}`
                const canInspect = r.body !== undefined || (r.revision !== undefined && Boolean(onFetchRevisionBody))
                const isOpen = openRevKey === revKey
                const state = revBodies[revKey]
                const diffSame = state?.status === 'ready' && state.body === body
                const revLabel = r.revision !== undefined ? t('docs.hist.versionLabel', { rev: r.revision }) : r.summary
                return (
                  <li key={revKey} className={cx(r.agent && 'is-agent')}>
                    <span className="docs-rev-t"><span className={r.agent ? 'agent-mark' : 'muted'}>{r.by}</span> <span className="faint">· {relTime(r.at ?? isoAgo(r.ago), lang)}</span></span>
                    <span className="docs-rev-s">
                      <span>{r.summary}</span>
                      <span className="docs-rev-acts">
                        {canInspect && (
                          <button
                            type="button"
                            className="docs-rev-btn"
                            aria-expanded={isOpen}
                            onClick={() => toggleRevCompare(revKey, r)}
                          >
                            {t(isOpen ? 'docs.hist.hideCompare' : 'docs.hist.compare')}
                          </button>
                        )}
                        {i === 0 && r.agent && r.changesetId && onRevertChangeset && (
                          <button type="button" className="docs-rev-undo" onClick={() => onRevertChangeset(r.changesetId!)}>
                            <Undo2 size={11} aria-hidden />{t('common.undo')}
                          </button>
                        )}
                      </span>
                    </span>
                    {isOpen && (
                      <div className="docs-rev-detail">
                        {state?.status === 'loading' && (
                          <div className="docs-rev-loading"><Loader2 size={12} className="spin" aria-hidden /><span>{t('docs.hist.loadingBody')}</span></div>
                        )}
                        {state?.status === 'error' && (
                          <div className="docs-rev-err">
                            <span>{t('docs.hist.loadFailed')}</span>
                            <button type="button" className="docs-rev-btn" onClick={() => { void loadRevBody(revKey, r) }}>{t('common.retry')}</button>
                          </div>
                        )}
                        {state?.status === 'ready' && state.body !== undefined && (
                          <>
                            {diffSame ? (
                              <div className="docs-rev-same">{t('docs.hist.noDiff')}</div>
                            ) : (
                              <>
                                <DocDiffView
                                  leftText={state.body}
                                  rightText={body}
                                  leftLabel={revLabel}
                                  rightLabel={t('docs.hist.currentLabel')}
                                  compact
                                  maxHeight={200}
                                />
                                {canRestore && onRestoreRevision && (
                                  <div className="docs-rev-restore-row">
                                    <button
                                      type="button"
                                      className="docs-rev-restore"
                                      disabled={restoringKey === revKey}
                                      onClick={() => {
                                        setRestoringKey(revKey)
                                        void onRestoreRevision(state.body!, r).finally(() => setRestoringKey(null))
                                      }}
                                    >
                                      <RotateCcw size={11} aria-hidden />
                                      <span>{restoringKey === revKey ? t('docs.hist.restoring') : t('docs.hist.restore')}</span>
                                    </button>
                                  </div>
                                )}
                              </>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
          </section>
        </div>
      )}
    </div>
  )
}

/* ---------- editor ---------- */
/** How long typing may run ahead of the page-level draft (validation, dirty flags) before it is pushed up. */
const DRAFT_PUSH_MS = 250

/**
 * Raw Markdown editor. The text lives in local state so a keystroke re-renders only this component; it is pushed to the
 * page (`setDraft`) after a short pause, and flushed before save/discard and on unmount. The split preview renders a
 * deferred copy, and the line-number gutter is rebuilt only when the line count or error lines change.
 */
export function Editor({ phone, title, body, draft: draftProp, setDraft, attempted, issues, onSave, onDiscard, ctx, dirty: _dirtyProp }: {
  phone: boolean; title: string; body: string; draft: string; setDraft: (v: string) => void; attempted: boolean; issues: Issue[]; onSave: (latest: string) => void; onDiscard: (latest: string) => void; ctx: MdCtx; dirty: boolean
}) {
  const t = useT()
  const ta = useRef<HTMLTextAreaElement>(null)
  const gut = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<'edit' | 'preview'>('edit')
  const [draft, setLocal] = useState(draftProp)
  const pushed = useRef(draftProp)
  const latest = useRef(draftProp)
  const setDraftRef = useRef(setDraft)
  setDraftRef.current = setDraft
  const timer = useRef<number | undefined>(undefined)
  // Adopt an outside change of the page draft (anything other than our own push).
  if (draftProp !== pushed.current) { pushed.current = draftProp; latest.current = draftProp; if (draft !== draftProp) setLocal(draftProp) }
  const flush = useCallback(() => {
    if (timer.current !== undefined) { window.clearTimeout(timer.current); timer.current = undefined }
    if (latest.current !== pushed.current) { pushed.current = latest.current; setDraftRef.current(latest.current) }
    return latest.current
  }, [])
  useEffect(() => () => { flush() }, [flush])
  const change = (v: string) => {
    latest.current = v
    setLocal(v)
    if (timer.current !== undefined) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, DRAFT_PUSH_MS)
  }
  const save = () => onSave(flush())
  const dirty = draft !== body
  const lineCount = useMemo(() => { let n = 1; for (let i = draft.indexOf('\n'); i !== -1; i = draft.indexOf('\n', i + 1)) n++; return n }, [draft])
  const errLines = useMemo(() => new Set(issues.map((i) => i.line)), [issues])
  const gutter = useMemo(() => <div>{Array.from({ length: lineCount }, (_, i) => <span key={i} className={cx(errLines.has(i + 1) && 'is-err')}>{i + 1}</span>)}</div>, [lineCount, errLines])
  const previewBody = useDeferredValue(draft)
  const jump = (line: number) => {
    const go = () => {
      const el = ta.current; if (!el) return
      const ls = draft.split('\n'); const start = ls.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0)
      el.focus(); el.setSelectionRange(start, start + (ls[line - 1]?.length ?? 0))
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 21
      el.scrollTop = Math.max(0, (line - 3) * lh)
    }
    if (tab !== 'edit') { setTab('edit'); window.setTimeout(go, 30) } else go()
  }
  useEffect(() => { ta.current?.focus() }, [])
  const ed = (
    <div className="docs-ed">
      <div className="docs-gutter" ref={gut} aria-hidden>{gutter}</div>
      <textarea ref={ta} className="docs-ta" value={draft} spellCheck={false} wrap="off" aria-label={t('docs.ed.label')} aria-invalid={issues.length > 0}
        onChange={(e) => change(e.target.value)}
        onBlur={flush}
        onScroll={(e) => { const g = gut.current?.firstElementChild as HTMLElement | null; if (g) g.style.transform = `translateY(${-e.currentTarget.scrollTop}px)` }}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save() } }} />
    </div>
  )
  const preview = <div className="docs-prev scroll-y" aria-label={t('docs.ed.preview')} role="region" tabIndex={0}><Markdown body={previewBody} ctx={ctx} /></div>
  return (
    <div className="docs-editor">
      <div className="docs-edbar">
        <h3 className="clamp-1 grow">{t('docs.ed.title', { title })}</h3>
        {phone && <Segmented<'edit' | 'preview'> label={t('docs.ed.tabs')} value={tab} onChange={setTab} options={[{ value: 'edit', label: t('docs.ed.tabEdit') }, { value: 'preview', label: t('docs.ed.tabPreview') }]} />}
      </div>
      <div className={cx('docs-edbody', !phone && 'is-split')}>
        {phone ? (tab === 'edit' ? ed : preview) : <>{ed}{preview}</>}
      </div>
      {attempted && issues.length > 0 && (
        <div className="docs-issues" role="alert">
          <div className="docs-issues-h"><strong>{t('docs.err.head', { n: issues.length })}</strong><span className="muted">{t('docs.err.sub')}</span></div>
          <ol className="docs-issues-l">
            {issues.map((i, k) => (
              <li key={k}>
                <button className="docs-issue" onClick={() => jump(i.line)} aria-label={`${i.code} · ${t('docs.line', { n: i.line })} · ${t(`docs.err.${i.code}.msg`, i.params)}`}>
                  <span className="docs-issue-top"><span className="docs-ecode">{i.code}</span><span className="docs-eline">{t('docs.line', { n: i.line })}</span><span className="docs-ejump">{t('docs.err.jump')}</span></span>
                  <span className="docs-emsg">{t(`docs.err.${i.code}.msg`, i.params)}</span>
                  <span className="docs-eexp"><b>{t('docs.err.expect')}</b> {t(`docs.err.${i.code}.expect`, i.params)}</span>
                  <span className="docs-efix"><b>{t('docs.err.fix')}</b> {t(`docs.err.${i.code}.fix`, i.params)}</span>
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="docs-edact">
        <span className="faint docs-edstat" aria-live="polite">{attempted && issues.length === 0 ? t('docs.ed.valid') : dirty ? t('docs.ed.dirty') : t('docs.ed.clean')}</span>
        <Button variant="ghost" onClick={() => onDiscard(flush())}>{t('docs.ed.discard')}</Button>
        <Button variant="primary" onClick={save} disabled={!dirty}>{t('docs.ed.save')} <Kbd>{formatShortcut('Mod+S')}</Kbd></Button>
      </div>
    </div>
  )
}

export { validate }
