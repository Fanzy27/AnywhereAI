/** Device-local directory picker: editable full-path bar + OK pill + parent (`..`) and subdirectory list.
 *  A directory is a fact of ONE device: every request carries the target deviceId and never falls back to
 *  another device. Shows all directories (including hidden dot-directories) up to the filesystem root `/`
 *  unless `minRootPath` locks browsing inside a Project root. */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { FolderPlus, Loader2 } from 'lucide-react'
import { ArrowUp, Folder } from '../../ui/icons'
import { Overlay, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { isPathWithinRoot, sameWorkspacePath } from '../../lib/api/projects'
import './workspace.css'

/** `node.workspace.browse` result: one level of the device's filesystem (directories only). */
export interface WorkspaceListing {
  path: string
  home?: string
  parent?: string
  crumbs: { name: string; path: string }[]
  entries: { name: string; path: string; hidden?: boolean }[]
}

const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]$/
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)[^/\\]+[\\/][^/\\]+/

/** Display a directory path with a trailing separator (except roots `/` and `C:/` which already end with one). */
export function formatDirInput(path: string): string {
  if (!path) return ''
  if (path === '/' || WIN_DRIVE_ROOT_RE.test(path)) return path
  const sep = path.includes('\\') && !path.includes('/') ? '\\' : '/'
  return path.endsWith('/') || path.endsWith('\\') ? path : `${path}${sep}`
}

/** Remove trailing path separators while preserving filesystem roots (`/` and `C:/` / `C:\`). */
export function stripTrailingSep(path: string): string {
  if (!path) return ''
  if (/^\/+$/.test(path)) return '/'
  if (WIN_DRIVE_ROOT_RE.test(path)) return path
  let out = path
  while (out.length > 1 && (out.endsWith('/') || out.endsWith('\\'))) {
    if (WIN_DRIVE_ROOT_RE.test(out)) break
    out = out.slice(0, -1)
  }
  return out
}

/**
 * Split user-entered path text into:
 *  - `dir`: directory to browse on the device (or null if text is not an absolute path / contains `..`)
 *  - `filter`: trailing segment used to filter subdirectories in `dir`
 *  - `targetPath`: normalized path confirmed if the user clicks OK
 */
export function splitDirInput(
  raw: string,
  home?: string,
): { dir: string | null; filter: string; targetPath: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) return { dir: null, filter: '', targetPath: null }

  let s = trimmed
  if (home && home !== '~') {
    if (s === '~') {
      const cleanHome = stripTrailingSep(home)
      return { dir: cleanHome, filter: '', targetPath: cleanHome }
    }
    if (s.startsWith('~/') || s.startsWith('~\\')) {
      const sep = home.includes('\\') && !home.includes('/') ? '\\' : '/'
      s = `${stripTrailingSep(home)}${sep}${s.slice(2)}`
    }
  }

  if (/^\/+$/.test(s)) return { dir: '/', filter: '', targetPath: '/' }
  if (WIN_DRIVE_ROOT_RE.test(s)) return { dir: s, filter: '', targetPath: s }
  if (s === '~' || s === '~/' || s === '~\\') return { dir: '~', filter: '', targetPath: '~' }

  const isAbs = s.startsWith('/') || WIN_DRIVE_PREFIX_RE.test(s) || UNC_PREFIX_RE.test(s) || s.startsWith('~/') || s.startsWith('~\\')
  if (!isAbs) return { dir: null, filter: s, targetPath: null }

  if (s.split(/[\\/]+/).includes('..')) return { dir: null, filter: '', targetPath: null }

  const endsWithSep = s.endsWith('/') || s.endsWith('\\')
  const clean = stripTrailingSep(s)
  if (endsWithSep) {
    return { dir: clean, filter: '', targetPath: clean }
  }

  if (UNC_PREFIX_RE.test(s)) {
    const rest = s.slice(2).split(/[\\/]+/).filter(Boolean)
    if (rest.length <= 2) return { dir: clean, filter: '', targetPath: clean }
  }

  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  if (cut < 0) return { dir: null, filter: s, targetPath: null }

  const filter = s.slice(cut + 1)
  let dir = s.slice(0, cut + 1)
  if (dir === '~/' || dir === '~\\') {
    dir = '~'
  } else if (dir !== '/' && !WIN_DRIVE_ROOT_RE.test(dir)) {
    dir = stripTrailingSep(dir)
  }
  return { dir, filter, targetPath: clean }
}

/** Case-insensitive directory filter with prefix matches ranked ahead of substring matches. */
export function filterDirEntries<T extends { name: string }>(entries: readonly T[], filter: string): T[] {
  const q = filter.trim().toLowerCase()
  if (!q) return [...entries]
  const prefix: T[] = []
  const sub: T[] = []
  for (const entry of entries) {
    const lower = entry.name.toLowerCase()
    if (lower.startsWith(q)) prefix.push(entry)
    else if (lower.includes(q)) sub.push(entry)
  }
  return [...prefix, ...sub]
}

export function DirectoryBrowser({ open, deviceId, startPath, minRootPath, onClose, onOpen, source }: {
  open: boolean
  /** The target device; absent = the dialog asks nothing and shows the device-unavailable state. */
  deviceId?: string
  /** Where to start browsing (e.g. current workspace or project path); absent = device default workspace. */
  startPath?: string
  /** Optional project root boundary: prevents navigating above or confirming outside this directory. */
  minRootPath?: string
  onClose: () => void
  /** The operator adopted a directory. */
  onOpen: (path: string) => void
  /** Offline listing (demo). When set, the dialog does not call the device. */
  source?: (path?: string) => Promise<WorkspaceListing>
}) {
  const t = useT()
  const [listing, setListing] = useState<WorkspaceListing>()
  const [pathInput, setPathInput] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [activeIndex, setActiveIndex] = useState(-1)
  const [newFolder, setNewFolder] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string>()

  // A browse request may land after a newer one: only the newest mutates the view.
  const seq = useRef(0)
  const debounceTimer = useRef<number | undefined>(undefined)
  const pathInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)

  const clearDebounce = useCallback(() => {
    if (debounceTimer.current !== undefined) {
      window.clearTimeout(debounceTimer.current)
      debounceTimer.current = undefined
    }
  }, [])

  const focusPathEnd = useCallback(() => {
    window.setTimeout(() => {
      const el = pathInputRef.current
      if (!el) return
      el.focus()
      const len = el.value.length
      try { el.setSelectionRange(len, len) } catch { /* ignore */ }
    }, 0)
  }, [])

  const load = useCallback(async (
    path?: string,
    opts?: { syncInput?: boolean; allowDefaultFallback?: boolean },
  ) => {
    if (!deviceId && !source) return
    const mine = ++seq.current
    setLoading(true)
    setError(undefined)
    setCreateError(undefined)
    try {
      const r = source
        ? await source(path)
        : await hubClient.get<WorkspaceListing>(
          `/api/v1/devices/${encodeURIComponent(deviceId!)}/workspaces/browse`,
          { query: { ...(path ? { path } : {}), showHidden: '1' } },
        )
      if (mine !== seq.current) return
      setListing(r)
      if (opts?.syncInput !== false) {
        setPathInput(null)
        setActiveIndex(-1)
      }
    } catch (e) {
      if (mine !== seq.current) return
      if (opts?.allowDefaultFallback && path && isApiError(e) && e.code === 'E_VALIDATION') {
        void load(undefined, { syncInput: true })
        return
      }
      setError(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [deviceId, source, t])

  // Each open starts clean; closing invalidates in-flight listings and timers.
  useEffect(() => {
    clearDebounce()
    if (!open) { seq.current++; setLoading(false); return }
    setListing(undefined)
    setPathInput(startPath ? formatDirInput(startPath) : null)
    setError(undefined)
    setActiveIndex(-1)
    setNewFolder(false)
    setFolderName('')
    setCreateError(undefined)
    setCreating(false)
    void load(startPath, { syncInput: true, allowDefaultFallback: Boolean(startPath && !minRootPath) })
    focusPathEnd()
    return clearDebounce
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const displayInput = pathInput !== null ? pathInput : (listing ? formatDirInput(listing.path) : (startPath ? formatDirInput(startPath) : ''))
  const parsed = useMemo(() => splitDirInput(displayInput, listing?.home), [displayInput, listing?.home])

  const atMinRoot = Boolean(minRootPath && listing?.path && sameWorkspacePath(listing.path, minRootPath))
  const canGoUp = Boolean(
    listing?.parent
    && !atMinRoot
    && (!minRootPath || isPathWithinRoot(listing.parent, minRootPath)),
  )

  const filteredEntries = useMemo(
    () => filterDirEntries(listing?.entries ?? [], parsed.filter),
    [listing?.entries, parsed.filter],
  )

  const showParentRow = Boolean(canGoUp && listing?.parent && (!parsed.filter || '..'.includes(parsed.filter)))

  const rows = useMemo(() => {
    const out: Array<{ kind: 'parent' | 'dir'; name: string; path: string; hidden?: boolean }> = []
    if (showParentRow && listing?.parent) {
      out.push({ kind: 'parent', name: '..', path: listing.parent })
    }
    for (const entry of filteredEntries) {
      out.push({ kind: 'dir', name: entry.name, path: entry.path, hidden: entry.hidden })
    }
    return out
  }, [showParentRow, listing?.parent, filteredEntries])

  // Clamp activeIndex if filtered list shrinks.
  useEffect(() => {
    if (activeIndex >= rows.length) {
      setActiveIndex(rows.length > 0 ? rows.length - 1 : -1)
    }
  }, [activeIndex, rows.length])

  // Keep keyboard-selected row scrolled into view.
  useEffect(() => {
    if (activeIndex < 0 || !listRef.current) return
    const item = listRef.current.querySelector<HTMLElement>(`[data-dir-idx="${activeIndex}"]`)
    item?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const navigate = useCallback((path: string) => {
    if (minRootPath && !isPathWithinRoot(path, minRootPath)) return
    clearDebounce()
    setNewFolder(false)
    setFolderName('')
    setCreateError(undefined)
    setPathInput(formatDirInput(path))
    setActiveIndex(-1)
    void load(path, { syncInput: true })
    focusPathEnd()
  }, [clearDebounce, focusPathEnd, load, minRootPath])

  const handleInputChange = (nextValue: string) => {
    setPathInput(nextValue)
    setError(undefined)
    clearDebounce()
    const nextParsed = splitDirInput(nextValue, listing?.home)
    setActiveIndex(nextParsed.filter ? 0 : -1)
    if (!nextParsed.dir) return
    if (minRootPath && !isPathWithinRoot(nextParsed.dir, minRootPath)) return
    if (listing && sameWorkspacePath(nextParsed.dir, listing.path)) return

    const immediate = nextValue.endsWith('/') || nextValue.endsWith('\\') || nextParsed.dir === '/' || WIN_DRIVE_ROOT_RE.test(nextParsed.dir)
    const dirToLoad = nextParsed.dir
    if (immediate) {
      void load(dirToLoad, { syncInput: false })
    } else {
      debounceTimer.current = window.setTimeout(() => {
        debounceTimer.current = undefined
        void load(dirToLoad, { syncInput: false })
      }, 160)
    }
  }

  const confirmTarget = useMemo(() => {
    if (parsed.targetPath) {
      if (listing && sameWorkspacePath(parsed.targetPath, listing.path)) return listing.path
      return parsed.targetPath
    }
    if (pathInput === null && listing?.path) return listing.path
    return undefined
  }, [parsed.targetPath, pathInput, listing])

  const outsideMinRoot = Boolean(minRootPath && confirmTarget && !isPathWithinRoot(confirmTarget, minRootPath))
  const errorBlocksConfirm = Boolean(error && (!confirmTarget || !listing || !sameWorkspacePath(confirmTarget, listing.path)))
  const canConfirm = Boolean(confirmTarget && !outsideMinRoot && !errorBlocksConfirm && (deviceId || source))

  const confirm = () => {
    if (!canConfirm || !confirmTarget) return
    clearDebounce()
    onOpen(confirmTarget)
  }

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') {
      if (rows.length === 0) return
      e.preventDefault()
      setActiveIndex((idx) => (idx < 0 || idx >= rows.length - 1 ? 0 : idx + 1))
      return
    }
    if (e.key === 'ArrowUp') {
      if (rows.length === 0) return
      e.preventDefault()
      setActiveIndex((idx) => (idx <= 0 ? rows.length - 1 : idx - 1))
      return
    }
    if (e.key === 'Tab' && !e.shiftKey && rows.length > 0) {
      const candidate = activeIndex >= 0
        ? rows[activeIndex]
        : (rows.find((r) => r.kind === 'dir') ?? rows[0])
      if (candidate) {
        e.preventDefault()
        navigate(candidate.path)
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (activeIndex >= 0 && rows[activeIndex]) {
        navigate(rows[activeIndex]!.path)
        return
      }
      if (parsed.targetPath && (!listing || !sameWorkspacePath(parsed.targetPath, listing.path))) {
        if (!minRootPath || isPathWithinRoot(parsed.targetPath, minRootPath)) {
          navigate(parsed.targetPath)
        }
        return
      }
      confirm()
    }
  }

  const createFolder = async () => {
    const name = folderName.trim()
    if (!deviceId || !listing || !name || creating) return
    const parent = listing.path
    setCreating(true)
    setCreateError(undefined)
    try {
      const r = await hubClient.post<{ cwd: string }>(`/api/v1/devices/${encodeURIComponent(deviceId)}/workspaces`, { name, parent })
      setNewFolder(false)
      setFolderName('')
      setPathInput(formatDirInput(r.cwd))
      await load(r.cwd, { syncInput: true })
      focusPathEnd()
    } catch (e) {
      setCreateError(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Overlay
      open={open}
      onClose={onClose}
      ariaLabel={t('chat.dir.title')}
      phoneSheet={false}
      className="aa-dir-dialog"
      scrimClassName="aa-dir-scrim"
    >
      <div className="aa-dir">
        <div className="aa-dir-head">
          <input
            ref={pathInputRef}
            type="text"
            className="aa-dir-path-input"
            data-autofocus
            value={displayInput}
            placeholder="/"
            aria-label={t('chat.dir.crumbs')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
          />
          <div className="aa-dir-head-actions">
            {loading && <Loader2 size={15} className="aa-dir-spinner aa-spin" aria-hidden />}
            {deviceId && !source && listing && (
              <button
                type="button"
                className={cx('aa-dir-mkdir-btn', newFolder && 'is-open')}
                aria-label={t('chat.dir.newFolder')}
                aria-expanded={newFolder}
                title={t('chat.dir.newFolder')}
                onClick={() => {
                  setNewFolder((v) => {
                    const next = !v
                    setCreateError(undefined)
                    if (next) window.setTimeout(() => nameInputRef.current?.focus(), 0)
                    else { setFolderName(''); focusPathEnd() }
                    return next
                  })
                }}
              >
                <FolderPlus size={16} strokeWidth={1.7} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="aa-dir-ok"
              disabled={!canConfirm}
              aria-label={t('chat.dir.open')}
              onClick={confirm}
            >
              OK
            </button>
          </div>
        </div>

        {newFolder && (
          <div className="aa-dir-create-bar">
            <form className="aa-dir-create" onSubmit={(e) => { e.preventDefault(); void createFolder() }}>
              <FolderPlus size={16} className="aa-dir-create-ic" aria-hidden />
              <input
                ref={nameInputRef}
                type="text"
                className="aa-dir-create-input"
                value={folderName}
                placeholder={t('chat.dir.namePh')}
                aria-label={t('chat.dir.name')}
                disabled={creating}
                spellCheck={false}
                onChange={(e) => setFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setNewFolder(false)
                    setFolderName('')
                    setCreateError(undefined)
                    focusPathEnd()
                  }
                }}
              />
              <button type="submit" className="aa-dir-create-submit" disabled={creating || !folderName.trim()}>
                {creating ? t('chat.dir.creating') : t('chat.dir.create')}
              </button>
              <button
                type="button"
                className="aa-dir-create-cancel"
                disabled={creating}
                onClick={() => { setNewFolder(false); setFolderName(''); setCreateError(undefined); focusPathEnd() }}
              >
                {t('common.cancel')}
              </button>
            </form>
            {createError && <p className="aa-dir-error" role="alert">{t('chat.dir.createFailed')} · {createError}</p>}
          </div>
        )}

        <div
          ref={listRef}
          className="aa-dir-list"
          role="listbox"
          aria-label={t('chat.dir.list')}
          aria-busy={loading}
          onMouseLeave={() => { if (!parsed.filter) setActiveIndex(-1) }}
        >
          {!loading && !deviceId && !source && (
            <p className="aa-dir-state is-error" role="alert">{t('chat.workspace.noDevice')}</p>
          )}
          {outsideMinRoot && minRootPath && (
            <p className="aa-dir-state is-error" role="alert">{t('chat.dir.outsideRoot', { root: minRootPath })}</p>
          )}
          {!loading && (deviceId || source) && error && (
            <div className="aa-dir-state is-error" role="alert">
              <span>{t('chat.dir.failed')} · {error}</span>
              <button type="button" className="aa-dir-retry" onClick={() => void load(parsed.dir ?? listing?.path ?? startPath, { syncInput: false })}>
                {t('chat.dir.retry')}
              </button>
            </div>
          )}
          {loading && !listing && (
            <p className="aa-dir-state" role="status">
              <Loader2 size={15} className="aa-spin" aria-hidden />
              {t('chat.dir.loading')}
            </p>
          )}
          {rows.map((row, idx) => {
            const isActive = idx === activeIndex
            return (
              <button
                key={row.kind === 'parent' ? '__parent__' : row.path}
                type="button"
                role="option"
                aria-selected={isActive}
                data-dir-idx={idx}
                data-dir-parent={row.kind === 'parent' ? 'true' : undefined}
                className={cx('aa-dir-item', row.kind === 'parent' && 'aa-dir-parent', isActive && 'is-active')}
                title={row.path}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => navigate(row.path)}
              >
                {row.kind === 'parent'
                  ? <ArrowUp size={17} strokeWidth={1.75} aria-hidden />
                  : <Folder size={17} strokeWidth={1.65} aria-hidden />}
                <span className="aa-dir-item-name">{row.name}</span>
              </button>
            )
          })}
          {!loading && !error && listing && filteredEntries.length === 0 && (
            <p className="aa-dir-state">{parsed.filter ? t('chat.dir.noMatch') : t('chat.dir.empty')}</p>
          )}
        </div>
      </div>
    </Overlay>
  )
}
