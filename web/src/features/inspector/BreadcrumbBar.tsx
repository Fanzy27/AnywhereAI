/**
 * Stable path breadcrumb bar with clickable 1:1 sibling directory/file dropdown menus.
 *
 * - Always displays every level from the stable `projectRoot` down to the current file/dir
 *   (or full path from `/`, `~`, or `C:\` when outside the project), never fluctuating levels
 *   on resize or subdirectory browsing.
 * - Clicking any segment opens a portaled floating dropdown card listing sibling folders &
 *   files (folders first, crisp file-type icons, highlighted active row), supporting keyboard
 *   navigation (`ArrowUp`/`ArrowDown`/`Home`/`End`/`Enter`/`Escape`), outside-click dismiss,
 *   and strict viewport clamping.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Loader2 } from 'lucide-react'
import { ChevronRight } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { isImeEvent } from '../../ui/ime'
import {
  buildFileBreadcrumbs,
  joinDirChild,
  normalizeComparablePath,
  parentPathOf,
  type BreadcrumbSegment,
} from './fileBreadcrumb'
import { FileTypeIcon, FolderTypeIcon } from './fileIcons'
import { baseName } from './model'
import type { DirEntry, DirListResult } from './useInspector'
import { fileReadErrorText } from '../live/errors'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

function sortSiblingEntries(entries: readonly DirEntry[]): DirEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.kind === 'dir' ? 0 : 1
    const bDir = b.kind === 'dir' ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}

function sameDirEntries(a: readonly DirEntry[], b: readonly DirEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.name !== b[i]!.name || a[i]!.kind !== b[i]!.kind) return false
  }
  return true
}

/**
 * Rebase `activeItemPath` onto a canonicalized `resolvedDir` (e.g. macOS `/tmp` -> `/private/tmp`,
 * `~` -> `/Users/alice`, or symlinked workspaces) so the active sibling row stays highlighted.
 */
function rebaseActiveItemPath(
  requestedDir: string,
  resolvedDir: string,
  activeItemPath: string,
): string {
  if (!activeItemPath || !resolvedDir) return activeItemPath
  if (normalizeComparablePath(requestedDir) === normalizeComparablePath(resolvedDir)) {
    return activeItemPath
  }
  const activeParent = parentPathOf(activeItemPath)
  if (activeParent && normalizeComparablePath(activeParent) === normalizeComparablePath(requestedDir)) {
    const name = baseName(activeItemPath)
    if (name) return joinDirChild(resolvedDir, name)
  }
  return activeItemPath
}

export interface BreadcrumbDirCacheEntry {
  entries: readonly DirEntry[]
  error: string | null
  errorDetails?: Record<string, unknown>
  errorMessage?: string
  loading: boolean
}

export interface BreadcrumbBarProps {
  /** Concrete path of the current file or directory. */
  path: string
  /** Optional display title override for the trailing item. */
  title?: string
  /** Stable project root directory (anchors in-project trails from project root to current item). */
  projectRoot?: string
  /** Optional canonical/symlink aliases of `projectRoot`. */
  projectRootAliases?: readonly string[]
  /** True when `path` is itself a directory (renders folder icon on trailing segment). */
  isDir?: boolean
  /** Optional line suffix (e.g. `:42`) for file previews. */
  line?: number
  deviceName?: string
  deviceId?: string
  attachmentId?: string
  sizeText?: string
  /** Disables dropdown navigation (e.g. attachment-only or foreign-device previews). */
  disabled?: boolean
  /** Visual density (`file` for main preview header, `tree` for directory browser sub-bar). */
  variant?: 'file' | 'tree'
  /** Whether dotfiles are shown in sibling dropdowns (defaults to true). */
  showDotfiles?: boolean
  /** Optional existing directory cache to open dropdowns without loading flash. */
  dirCache?: Record<string, BreadcrumbDirCacheEntry>
  /** Fetcher for sibling directory listings. */
  listDirectory?: (dirPath: string) => Promise<DirListResult>
  /** Called when the user picks a directory in a sibling dropdown. */
  onSelectDir?: (dirPath: string) => void
  /** Called when the user picks a file in a sibling dropdown. */
  onSelectFile?: (filePath: string, opts?: { newTab?: boolean }) => void
  /** Optional hook to warm parent `dirCache` when a directory listing completes. */
  onDirLoaded?: (requestedPath: string, resolvedPath: string, entries: DirEntry[]) => void
  /** Optional test id for the `<nav>` element (defaults to `'files-breadcrumbs'`). */
  testId?: string
}

interface OpenSiblingDropdown {
  segmentId: string
  segment: BreadcrumbSegment
  anchorEl: HTMLButtonElement
  anchorRect: DOMRect
  /** Directory currently being listed. */
  dirPath: string
  /** Path that should receive the highlighted `is-current` row style. */
  activeItemPath: string
  /** Optional fallback listing when `parentPath` is unreadable (e.g. project root outside sandbox). */
  fallbackDirPath?: string
  fallbackActiveItemPath?: string
  loading: boolean
  error: string | null
  errorDetails?: Record<string, unknown>
  errorMessage?: string
  entries: DirEntry[]
}

export function BreadcrumbBar({
  path,
  title,
  projectRoot,
  projectRootAliases,
  isDir = false,
  line,
  deviceName,
  deviceId,
  attachmentId,
  sizeText,
  disabled = false,
  variant = 'file',
  showDotfiles = true,
  dirCache,
  listDirectory,
  onSelectDir,
  onSelectFile,
  onDirLoaded,
  testId = 'files-breadcrumbs',
}: BreadcrumbBarProps) {
  const t = useT()
  const navRef = useRef<HTMLElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const reqSeqRef = useRef(0)
  const [openMenu, setOpenMenu] = useState<OpenSiblingDropdown | null>(null)
  const openMenuRef = useRef<OpenSiblingDropdown | null>(null)
  openMenuRef.current = openMenu
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; maxHeight: number }>({
    left: 0,
    top: 0,
    maxHeight: 340,
  })

  const attachmentOnly = Boolean(attachmentId && !deviceId)
  const interactive = !disabled && !attachmentOnly && Boolean(listDirectory || onSelectDir)

  const model = useMemo(
    () => buildFileBreadcrumbs(path, {
      projectRoot,
      projectRootAliases,
      title,
      isDir,
      attachmentOnly: disabled || attachmentOnly,
    }),
    [path, projectRoot, projectRootAliases, title, isDir, disabled, attachmentOnly],
  )

  const lineSuffix = !model.isDir && line !== undefined ? `:${line}` : ''
  const fullTip = [
    deviceName,
    sizeText ? `${model.fileName}${lineSuffix} (${sizeText})` : undefined,
    path,
  ].filter(Boolean).join(' · ')

  const closeMenu = useCallback((restoreFocus = false) => {
    reqSeqRef.current += 1
    setOpenMenu((prev) => {
      if (restoreFocus && prev?.anchorEl && prev.anchorEl.isConnected) {
        window.requestAnimationFrame(() => prev.anchorEl.focus())
      }
      return null
    })
  }, [])

  // Auto-close dropdown whenever the displayed path, root, or interactivity changes.
  useEffect(() => {
    reqSeqRef.current += 1
    setOpenMenu(null)
  }, [path, projectRoot, disabled])

  // Keep the trailing current file/folder scrolled into view on narrow sidebars (and on resize) without dropping any ancestor levels.
  useIsomorphicLayoutEffect(() => {
    const el = navRef.current
    if (!el) return
    el.scrollLeft = el.scrollWidth
  }, [path, projectRoot, model.segments.length])

  useEffect(() => {
    const el = navRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let lastWidth = el.clientWidth
    const obs = new ResizeObserver(() => {
      const nextWidth = el.clientWidth
      if (nextWidth > 0 && nextWidth !== lastWidth) {
        lastWidth = nextWidth
        if (!openMenuRef.current) {
          el.scrollLeft = el.scrollWidth
        }
      }
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const visibleEntries = useMemo(() => {
    if (!openMenu) return []
    const activeCmp = openMenu.activeItemPath ? normalizeComparablePath(openMenu.activeItemPath) : ''
    return openMenu.entries.filter((item) => {
      if (showDotfiles || !item.name.startsWith('.')) return true
      if (!activeCmp) return false
      const itemPath = joinDirChild(openMenu.dirPath, item.name)
      return normalizeComparablePath(itemPath) === activeCmp
    })
  }, [openMenu, showDotfiles])

  // Position & clamp the portaled sibling dropdown cleanly inside viewport bounds.
  useIsomorphicLayoutEffect(() => {
    if (!openMenu) return
    const pad = 8
    const gap = 6
    const el = menuRef.current
    const rect = openMenu.anchorEl.isConnected
      ? openMenu.anchorEl.getBoundingClientRect()
      : openMenu.anchorRect
    const vw = window.innerWidth
    const vh = window.innerHeight

    // Measure natural shrink-to-fit size unconstrained by any previous `left` / `maxHeight`
    // so switching from a right-edge narrow menu to a wider sibling list slides left cleanly instead of squeezing.
    if (el) {
      el.style.left = `${pad}px`
      el.style.maxHeight = ''
    }
    const measuredW = el?.offsetWidth || 244
    const measuredH = el?.offsetHeight || 220

    const desiredLeft = rect.left - 8
    const maxLeft = Math.max(pad, vw - measuredW - pad)
    const left = Math.min(Math.max(pad, desiredLeft), maxLeft)

    const spaceBelow = vh - rect.bottom - gap - pad
    const spaceAbove = rect.top - gap - pad
    const openAbove = spaceBelow < Math.min(measuredH, 180) && spaceAbove > spaceBelow
    const hostBar = openMenu.anchorEl.isConnected
      ? openMenu.anchorEl.closest<HTMLElement>('.aa-files-bar, .aa-fe-tree-pathbar')
      : null
    const hostBarRect = hostBar?.getBoundingClientRect()
    const belowTop = hostBarRect ? Math.max(rect.bottom + gap, hostBarRect.bottom + 4) : rect.bottom + gap
    const aboveBottom = hostBarRect ? Math.min(rect.top - gap, hostBarRect.top - 4) : rect.top - gap
    const availBelow = Math.max(120, vh - belowTop - pad)
    const availAbove = Math.max(120, aboveBottom - pad)
    const maxHeight = Math.max(120, Math.min(360, openAbove ? availAbove : availBelow))
    const renderedH = Math.min(measuredH, maxHeight)
    const top = openAbove
      ? Math.max(pad, aboveBottom - renderedH)
      : Math.min(Math.max(pad, belowTop), Math.max(pad, vh - renderedH - pad))

    if (el) {
      el.style.left = `${left}px`
      el.style.top = `${top}px`
      el.style.maxHeight = `${maxHeight}px`
    }
    setMenuPos({ left, top, maxHeight })
  }, [openMenu, visibleEntries.length])

  // Scroll the highlighted current row into view when a dropdown opens or finishes loading.
  useEffect(() => {
    if (!openMenu || openMenu.loading) return
    const raf = window.requestAnimationFrame(() => {
      const currentEl = menuRef.current?.querySelector<HTMLElement>('.aa-crumb-dropdown-item.is-current')
      currentEl?.scrollIntoView({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [openMenu?.segmentId, openMenu?.loading, openMenu?.entries.length])

  // Global dismiss & keyboard navigation (`ArrowUp`/`ArrowDown`/`Home`/`End`/`Escape`).
  useEffect(() => {
    if (!openMenu) return
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      if (target && openMenu.anchorEl.contains(target)) return
      closeMenu(false)
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (isImeEvent(ev)) return
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        ev.stopImmediatePropagation()
        closeMenu(true)
        return
      }
      if (ev.key === 'Tab') {
        closeMenu(false)
        return
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Home' || ev.key === 'End') {
        const btns = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
        if (btns.length === 0) return
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.key === 'Home') { btns[0]?.focus(); return }
        if (ev.key === 'End') { btns[btns.length - 1]?.focus(); return }
        const activeIdx = btns.indexOf(document.activeElement as HTMLButtonElement)
        if (activeIdx < 0) {
          const curIdx = btns.findIndex((b) => b.classList.contains('is-current'))
          if (curIdx >= 0) {
            const stepped = (curIdx + (ev.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length
            btns[stepped]?.focus()
          } else {
            btns[ev.key === 'ArrowDown' ? 0 : btns.length - 1]?.focus()
          }
          return
        }
        const nextIdx = (activeIdx + (ev.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length
        btns[nextIdx]?.focus()
      }
    }
    const onScroll = (ev: Event) => {
      const target = ev.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      if (target && navRef.current?.contains(target)) return
      closeMenu(false)
    }
    const onDismiss = () => closeMenu(false)

    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onDismiss)
    window.addEventListener('blur', onDismiss)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onDismiss)
      window.removeEventListener('blur', onDismiss)
    }
  }, [openMenu, closeMenu])

  const openSegmentDropdown = useCallback((
    seg: BreadcrumbSegment,
    segIdx: number,
    anchorEl: HTMLButtonElement,
  ) => {
    if (!interactive || !seg.clickable) return

    // Toggle closed when clicking the already-open segment.
    if (openMenu && openMenu.segmentId === seg.id) {
      closeMenu(false)
      return
    }

    // Fallback: if no `listDirectory` callback was supplied, jump directly to directory segments.
    if (!listDirectory) {
      if (onSelectDir && seg.path && (!seg.isCurrent || model.isDir)) {
        onSelectDir(seg.path)
      }
      return
    }

    const nextSeg = model.segments[segIdx + 1]
    const hasParent = Boolean(seg.parentPath)
    const dirPath = hasParent ? seg.parentPath : seg.path
    const activeItemPath = hasParent ? seg.path : (nextSeg?.path ?? '')
    const canFallbackToSelf = hasParent && (!seg.isCurrent || model.isDir) && Boolean(seg.path)
    const fallbackDirPath = canFallbackToSelf ? seg.path : undefined
    const fallbackActiveItemPath = canFallbackToSelf ? (nextSeg?.path ?? '') : undefined

    if (!dirPath) return

    const cached = dirCache?.[dirPath]
    const hasWarmEntries = Boolean(cached && !cached.loading && !cached.error)
    const anchorRect = anchorEl.getBoundingClientRect()
    const seq = ++reqSeqRef.current

    const warmSorted = hasWarmEntries ? sortSiblingEntries(cached!.entries) : []

    setOpenMenu({
      segmentId: seg.id,
      segment: seg,
      anchorEl,
      anchorRect,
      dirPath,
      activeItemPath,
      fallbackDirPath,
      fallbackActiveItemPath,
      loading: !hasWarmEntries,
      error: null,
      entries: warmSorted,
    })

    // Fetch fresh entries (even when warm cache rendered instantaneously, silently revalidate so
    // newly created/deleted files appear without flash and never lose keyboard focus when unchanged).
    void (async () => {
      let res: DirListResult
      try {
        res = await listDirectory(dirPath)
      } catch {
        if (reqSeqRef.current !== seq) return
        if (!hasWarmEntries) {
          setOpenMenu((prev) => (prev && prev.segmentId === seg.id
            ? { ...prev, loading: false, error: 'E_FILE_UNREADABLE', entries: [] }
            : prev))
        }
        return
      }
      if (reqSeqRef.current !== seq) return
      if (res.ok) {
        const resolved = res.path || dirPath
        const rebasedActive = rebaseActiveItemPath(dirPath, resolved, activeItemPath)
        const sorted = sortSiblingEntries(res.entries)
        onDirLoaded?.(dirPath, resolved, sorted)
        setOpenMenu((prev) => {
          if (!prev || prev.segmentId !== seg.id) return prev
          if (
            !prev.loading
            && prev.error === null
            && prev.dirPath === resolved
            && prev.activeItemPath === rebasedActive
            && sameDirEntries(prev.entries, sorted)
          ) {
            return prev
          }
          return { ...prev, dirPath: resolved, activeItemPath: rebasedActive, loading: false, error: null, entries: sorted }
        })
        return
      }
      // If warm cache already displayed entries and revalidation merely hit offline/transient network, keep warm entries.
      if (hasWarmEntries && res.error !== 'E_NOT_FOUND' && res.error !== 'E_FORBIDDEN') {
        return
      }
      // If parent directory is inaccessible (e.g. clicking project root above sandbox), fall back cleanly to listing the segment itself.
      if (fallbackDirPath && fallbackDirPath !== dirPath) {
        const fbCached = dirCache?.[fallbackDirPath]
        if (fbCached && !fbCached.loading && !fbCached.error) {
          const sorted = sortSiblingEntries(fbCached.entries)
          setOpenMenu((prev) => (prev && prev.segmentId === seg.id
            ? {
                ...prev,
                dirPath: fallbackDirPath,
                activeItemPath: fallbackActiveItemPath ?? '',
                loading: false,
                error: null,
                entries: sorted,
              }
            : prev))
          return
        }
        let fbRes: DirListResult
        try {
          fbRes = await listDirectory(fallbackDirPath)
        } catch {
          if (reqSeqRef.current !== seq) return
          setOpenMenu((prev) => (prev && prev.segmentId === seg.id
            ? { ...prev, loading: false, error: res.error, errorDetails: res.errorDetails, errorMessage: res.errorMessage, entries: [] }
            : prev))
          return
        }
        if (reqSeqRef.current !== seq) return
        if (fbRes.ok) {
          const resolved = fbRes.path || fallbackDirPath
          const rebasedFbActive = rebaseActiveItemPath(fallbackDirPath, resolved, fallbackActiveItemPath ?? '')
          const sorted = sortSiblingEntries(fbRes.entries)
          onDirLoaded?.(fallbackDirPath, resolved, sorted)
          setOpenMenu((prev) => (prev && prev.segmentId === seg.id
            ? {
                ...prev,
                dirPath: resolved,
                activeItemPath: rebasedFbActive,
                loading: false,
                error: null,
                entries: sorted,
              }
            : prev))
          return
        }
      }
      setOpenMenu((prev) => (prev && prev.segmentId === seg.id
        ? {
            ...prev,
            loading: false,
            error: res.error,
            errorDetails: res.errorDetails,
            errorMessage: res.errorMessage,
            entries: [],
          }
        : prev))
    })()
  }, [interactive, openMenu, closeMenu, listDirectory, onSelectDir, model.segments, model.isDir, dirCache, onDirLoaded])

  const handleNavWheel = useCallback((ev: ReactWheelEvent<HTMLElement>) => {
    const el = navRef.current
    if (!el || el.scrollWidth <= el.clientWidth) return
    if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX) && ev.deltaY !== 0) {
      el.scrollLeft += ev.deltaY
    }
  }, [])

  const handlePickEntry = useCallback((item: DirEntry, ev: ReactMouseEvent<HTMLButtonElement>) => {
    if (!openMenu) return
    const itemPath = joinDirChild(openMenu.dirPath, item.name)
    closeMenu(false)
    if (item.kind === 'dir') {
      onSelectDir?.(itemPath)
    } else {
      onSelectFile?.(itemPath, { newTab: Boolean(ev.metaKey || ev.ctrlKey) })
    }
  }, [openMenu, closeMenu, onSelectDir, onSelectFile])

  const activeComparable = openMenu?.activeItemPath ? normalizeComparablePath(openMenu.activeItemPath) : ''

  return (
    <>
      <nav
        ref={navRef}
        className={cx('aa-files-breadcrumbs', variant === 'tree' && 'is-tree-variant')}
        aria-label={t('wb.fe.breadcrumbs')}
        data-testid={testId}
        data-in-project={model.inProject ? 'true' : 'false'}
        onWheel={handleNavWheel}
      >
        {deviceName && (
          <span className="orca-fe-size-pill aa-files-crumb-badge" title={deviceId}>{deviceName}</span>
        )}
        {attachmentId && (
          <span className="orca-fe-size-pill aa-files-crumb-badge" title={attachmentId}>{t('wb.preview.hubHosted')}</span>
        )}
        {model.ancestors.map((seg, idx) => {
          const isOpen = openMenu?.segmentId === seg.id
          return (
            <span key={seg.id} className={cx('aa-files-crumb-group', seg.isEllipsis && 'is-ellipsis-group')}>
              {seg.clickable && interactive ? (
                <button
                  type="button"
                  className={cx(
                    'aa-files-crumb-seg',
                    seg.isEllipsis && 'is-ellipsis',
                    seg.isFsRoot && 'is-fs-root',
                    isOpen && 'is-open',
                  )}
                  title={seg.path || seg.label}
                  aria-haspopup="menu"
                  aria-expanded={isOpen}
                  data-testid={seg.isEllipsis ? 'files-breadcrumb-ellipsis' : 'files-breadcrumb-seg'}
                  data-crumb-path={seg.path}
                  onClick={(ev) => openSegmentDropdown(seg, idx, ev.currentTarget)}
                >
                  {seg.label}
                </button>
              ) : (
                <span
                  className={cx('aa-files-crumb-seg is-static', seg.isEllipsis && 'is-ellipsis')}
                  title={seg.path || seg.label}
                >
                  {seg.label}
                </span>
              )}
              <ChevronRight size={11} strokeWidth={1.75} className="aa-files-crumb-sep" aria-hidden />
            </span>
          )
        })}

        {model.current && (() => {
          const curSeg = model.current
          const curIdx = model.segments.length - 1
          const isOpen = openMenu?.segmentId === curSeg.id
          const icon = model.isDir
            ? <FolderTypeIcon open={false} size={variant === 'tree' ? 13 : 14} className="aa-files-crumb-icon" />
            : <FileTypeIcon name={baseName(path)} size={variant === 'tree' ? 13 : 14} className="aa-files-crumb-icon" />
          const labelNode = (
            <span className="aa-files-crumb-name">
              {curSeg.label}
              {lineSuffix}
            </span>
          )
          if (curSeg.clickable && interactive) {
            return (
              <button
                type="button"
                className={cx('aa-files-crumb-file is-interactive', isOpen && 'is-open')}
                title={fullTip}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                data-testid="files-breadcrumb-current"
                data-crumb-path={curSeg.path}
                onClick={(ev) => openSegmentDropdown(curSeg, curIdx, ev.currentTarget)}
              >
                {icon}
                {labelNode}
              </button>
            )
          }
          return (
            <span className="aa-files-crumb-file" title={fullTip} data-testid="files-breadcrumb-current">
              {icon}
              {labelNode}
            </span>
          )
        })()}
      </nav>

      {openMenu && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('wb.fe.siblingsMenu')}
          className="aa-crumb-dropdown"
          data-testid="breadcrumb-sibling-menu"
          data-dir-path={openMenu.dirPath}
          style={{
            left: `${menuPos.left}px`,
            top: `${menuPos.top}px`,
            maxHeight: `${menuPos.maxHeight}px`,
          }}
          onContextMenu={(ev) => ev.preventDefault()}
        >
          {openMenu.loading ? (
            <div className="aa-crumb-dropdown-status">
              <Loader2 size={13} className="cx-spin" aria-hidden />
              <span>{t('insp.files.loading')}</span>
            </div>
          ) : openMenu.error ? (
            <div className="aa-crumb-dropdown-status is-error">
              <span>{t('insp.files.browser.error', { code: fileReadErrorText(t, openMenu.error, openMenu.errorDetails, openMenu.errorMessage) })}</span>
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="aa-crumb-dropdown-status">
              <span>{t('insp.files.browser.empty')}</span>
            </div>
          ) : (
            visibleEntries.map((item) => {
              const itemPath = joinDirChild(openMenu.dirPath, item.name)
              const isCurrent = Boolean(activeComparable) && normalizeComparablePath(itemPath) === activeComparable
              return (
                <button
                  key={`${item.kind}:${item.name}`}
                  type="button"
                  role="menuitem"
                  aria-current={isCurrent ? 'true' : undefined}
                  data-testid="breadcrumb-sibling-item"
                  data-entry-kind={item.kind}
                  data-entry-name={item.name}
                  data-current={isCurrent ? 'true' : 'false'}
                  className={cx('aa-crumb-dropdown-item', isCurrent && 'is-current')}
                  title={itemPath}
                  onClick={(ev) => handlePickEntry(item, ev)}
                >
                  <span className="aa-crumb-dropdown-ic" aria-hidden>
                    {item.kind === 'dir'
                      ? <FolderTypeIcon open={false} size={15} />
                      : <FileTypeIcon name={item.name} size={15} />}
                  </span>
                  <span className="aa-crumb-dropdown-label">{item.name}</span>
                </button>
              )
            })
          )}
        </div>,
        document.body,
      )}
    </>
  )
}
