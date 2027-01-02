/**
 * Pure, zero-React path breadcrumb builder and directory navigation history helpers
 * for the right-sidebar File Explorer & File Preview header.
 *
 * Stability contract:
 * - When a file or directory is inside (or equal to) the stable `projectRoot`, ALWAYS
 *   emit every level from the project root directory name down to the current item
 *   (never silently dropping/collapsing levels as the viewport resizes or the explorer
 *   browses subdirectories).
 * - When outside `projectRoot`, ALWAYS emit the full path from filesystem/home/drive
 *   root (`/`, `~`, or `C:\`) down to the current item.
 * - Every navigable segment carries both its concrete `path` and its `parentPath` so
 *   clicking any breadcrumb segment can display its sibling directory & file menu.
 * - Optional `maxAncestors` remains opt-in for callers that explicitly request ellipsis
 *   truncation, but defaults to unbounded (no dynamic level-count fluctuation).
 */
import type { DesktopRevealOs } from '../../lib/fileRevealModel.ts'
import type { ViewerKind } from './viewers/fileKind.ts'

export interface BreadcrumbSegment {
  id: string
  label: string
  /** Concrete path of this segment (directory or file; empty when non-navigable). */
  path: string
  /**
   * Concrete parent directory path whose listing yields this segment's siblings
   * (empty when this segment is a filesystem/home/drive root or non-navigable).
   */
  parentPath: string
  isEllipsis?: boolean
  /** True when this segment is the stable project root anchor (e.g. `paper workshop`). */
  isProjectRoot?: boolean
  /** True when this segment is a filesystem/home/drive root (`/`, `~`, `C:\`). */
  isFsRoot?: boolean
  /** True when this segment is the trailing active file or directory. */
  isCurrent?: boolean
  clickable: boolean
}

export interface FileBreadcrumbModel {
  /** Ancestor segments preceding the current file or directory. */
  ancestors: BreadcrumbSegment[]
  /** Trailing current file or directory segment (also last item of `segments`). */
  current: BreadcrumbSegment | null
  /** Full ordered segment list `[...ancestors, ...(current ? [current] : [])]`. */
  segments: BreadcrumbSegment[]
  /** Display label of the trailing file or directory. */
  fileName: string
  fullPath: string
  /** True when the target lies inside (or equals) the project root. */
  inProject: boolean
  /** True when the target itself represents a directory. */
  isDir: boolean
}

// Exactly two leading slashes (`//host/share`) or Windows UNC (`\\host\share`) fail closed;
// three or more POSIX slashes (`///tmp/a`) collapse to POSIX root `/` per IEEE 1003.1.
const UNC_PREFIX_RE = /^(?:\\\\|\/\/(?!\/))/
const WIN_DRIVE_ROOT_RE = /^([A-Za-z]:)(?:[\\/]|$)/

function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[A-Za-z]:$/.test(p) || (p.includes('\\') && !p.includes('/'))
}

/** Lexically resolve `.` and `..` segments; for rooted paths never pop above root, for relative paths preserve leading `..`. */
function normalizeSegments(rawParts: readonly string[], rooted: boolean): string[] {
  const out: string[] = []
  for (const part of rawParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop()
      } else if (!rooted) {
        out.push('..')
      }
      continue
    }
    out.push(part)
  }
  return out
}

interface ParsedPath {
  /** Normalized root prefix (`'/'`, `'~'`, `'C:\\'`, or `''` for relative / UNC). */
  prefix: string
  sep: '/' | '\\'
  parts: string[]
  isUnc: boolean
  isWindows: boolean
}

function parseNormalizedPath(raw: string): ParsedPath {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { prefix: '', sep: '/', parts: [], isUnc: false, isWindows: false }
  }
  if (UNC_PREFIX_RE.test(trimmed)) {
    const win = trimmed.startsWith('\\\\') || (trimmed.includes('\\') && !trimmed.includes('/'))
    const sep: '/' | '\\' = win ? '\\' : '/'
    const rest = trimmed.replace(/^[\\/]+/, '')
    const parts = normalizeSegments(rest ? rest.split(/[\\/]+/) : [], true)
    return { prefix: '', sep, parts, isUnc: true, isWindows: win }
  }
  const driveMatch = trimmed.match(WIN_DRIVE_ROOT_RE)
  if (driveMatch) {
    const drive = driveMatch[1]!
    const rest = trimmed.slice(drive.length).replace(/^[\\/]+/, '')
    const parts = normalizeSegments(rest ? rest.split(/[\\/]+/) : [], true)
    return { prefix: `${drive}\\`, sep: '\\', parts, isUnc: false, isWindows: true }
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const win = trimmed.startsWith('~\\') && !trimmed.includes('/')
    const sep: '/' | '\\' = win ? '\\' : '/'
    const rest = trimmed.slice(1).replace(/^[\\/]+/, '')
    const parts = normalizeSegments(rest ? rest.split(/[\\/]+/) : [], true)
    return { prefix: '~', sep, parts, isUnc: false, isWindows: win }
  }
  if (trimmed.startsWith('/')) {
    const rest = trimmed.replace(/^\/+/, '')
    const parts = normalizeSegments(rest ? rest.split(/\/+/) : [], true)
    return { prefix: '/', sep: '/', parts, isUnc: false, isWindows: false }
  }
  const win = isWindowsPath(trimmed)
  const sep: '/' | '\\' = win ? '\\' : '/'
  const parts = normalizeSegments(trimmed.split(/[\\/]+/), false)
  return { prefix: '', sep, parts, isUnc: false, isWindows: win }
}

function joinWithPrefix(prefix: string, sep: '/' | '\\', parts: readonly string[]): string {
  if (!prefix) return parts.join(sep)
  if (prefix === '/') return `/${parts.join('/')}`
  if (prefix === '~') return parts.length > 0 ? `~${sep}${parts.join(sep)}` : '~'
  return parts.length > 0 ? `${prefix}${parts.join(sep)}` : prefix
}

function parentPathOfParsed(prefix: string, sep: '/' | '\\', parts: readonly string[]): string {
  if (!prefix) return ''
  if (parts.length === 0) return ''
  return joinWithPrefix(prefix, sep, parts.slice(0, -1))
}

/**
 * Normalize a path for reliable equality comparisons (dropdown active-item highlight,
 * directory history deduplication). Preserves POSIX case sensitivity and treats Windows
 * paths case-insensitively with uniform `\` separators.
 */
export function normalizeComparablePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed === '.') return '.'
  const parsed = parseNormalizedPath(trimmed)
  if (parsed.isUnc) {
    const joined = `${parsed.sep}${parsed.sep}${parsed.parts.join(parsed.sep)}`
    return parsed.isWindows ? joined.toLowerCase() : joined
  }
  const joined = joinWithPrefix(parsed.prefix, parsed.sep, parsed.parts)
  if (!joined) return '.'
  return parsed.isWindows ? joined.toLowerCase() : joined
}

/**
 * Compute the parent directory path across POSIX (`/`), home (`~/`), and Windows (`C:\`) paths.
 * Returns the root itself when already at filesystem/home/drive root, or `''` for UNC paths.
 */
export function parentPathOf(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '.') return trimmed || '.'
  const parsed = parseNormalizedPath(trimmed)
  if (parsed.isUnc) return ''
  if (!parsed.prefix) {
    if (parsed.parts.length <= 1) return '.'
    return parsed.parts.slice(0, -1).join(parsed.sep)
  }
  if (parsed.parts.length === 0) return parsed.prefix
  return joinWithPrefix(parsed.prefix, parsed.sep, parsed.parts.slice(0, -1))
}

/** True when `rawPath` has a distinct navigable parent directory above it. */
export function canNavigateUpPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '.') return false
  const parsed = parseNormalizedPath(trimmed)
  if (parsed.isUnc || !parsed.prefix) return false
  return parsed.parts.length > 0
}

/** Join a directory path and child entry name cleanly across POSIX and Windows separators. */
export function joinDirChild(dirPath: string, childName: string): string {
  const dir = dirPath.trim()
  if (!dir || dir === '.') return childName
  if (dir.endsWith('/') || dir.endsWith('\\')) return `${dir}${childName}`
  const sep = dir.includes('\\') || (isWindowsPath(dir) && !dir.includes('/')) ? '\\' : '/'
  return `${dir}${sep}${childName}`
}

/**
 * True when `ancestorPath` equals `descendantPath` or is a strict directory ancestor of it,
 * comparing full path segments (immune to prefix collisions such as `/a/proj` vs `/a/proj-2`).
 */
export function isSameOrAncestorPath(ancestorPath: string, descendantPath: string): boolean {
  const aTrim = ancestorPath.trim()
  const dTrim = descendantPath.trim()
  if (!aTrim || !dTrim) return false
  const a = parseNormalizedPath(aTrim)
  const d = parseNormalizedPath(dTrim)
  if (a.isUnc || d.isUnc || !a.prefix || !d.prefix) return false
  const win = a.isWindows || d.isWindows
  const aPrefix = win ? a.prefix.toLowerCase() : a.prefix
  const dPrefix = win ? d.prefix.toLowerCase() : d.prefix
  if (aPrefix !== dPrefix) return false
  if (a.parts.length > d.parts.length) return false
  for (let i = 0; i < a.parts.length; i += 1) {
    const ap = win ? a.parts[i]!.toLowerCase() : a.parts[i]!
    const dp = win ? d.parts[i]!.toLowerCase() : d.parts[i]!
    if (ap !== dp) return false
  }
  return true
}

interface RootMatch {
  rootParts: string[]
  relParts: string[]
  prefix: string
  sep: '/' | '\\'
  rootLabel: string
  rootConcretePath: string
  rootParentPath: string
  isRootFsRoot: boolean
}

function matchesRootPrefix(
  parsedFull: ParsedPath,
  rawRootPath: string,
  displayLabelOverride?: string,
): RootMatch | null {
  const trimmedRoot = rawRootPath.trim()
  if (!trimmedRoot || trimmedRoot === '.' || trimmedRoot === '/') return null
  const parsedRoot = parseNormalizedPath(trimmedRoot)
  if (parsedRoot.isUnc || !parsedRoot.prefix) return null
  if (parsedFull.isUnc || !parsedFull.prefix) return null

  const win = parsedFull.isWindows || parsedRoot.isWindows
  const sep: '/' | '\\' = win ? '\\' : '/'
  const fullPrefixCmp = win ? parsedFull.prefix.toLowerCase() : parsedFull.prefix
  const rootPrefixCmp = win ? parsedRoot.prefix.toLowerCase() : parsedRoot.prefix
  if (fullPrefixCmp !== rootPrefixCmp) return null
  if (parsedFull.parts.length < parsedRoot.parts.length) return null

  for (let i = 0; i < parsedRoot.parts.length; i += 1) {
    const a = win ? parsedFull.parts[i]!.toLowerCase() : parsedFull.parts[i]!
    const b = win ? parsedRoot.parts[i]!.toLowerCase() : parsedRoot.parts[i]!
    if (a !== b) return null
  }

  // Preserve the file's canonical casing & separator style for Windows paths (never mix `/` and `\`).
  const canonicalPrefix = win ? parsedFull.prefix : parsedRoot.prefix
  const canonicalRootParts = parsedFull.parts.slice(0, parsedRoot.parts.length)
  const relParts = parsedFull.parts.slice(parsedRoot.parts.length)
  const rootConcretePath = joinWithPrefix(canonicalPrefix, sep, canonicalRootParts)
  const isRootFsRoot = canonicalRootParts.length === 0
  const rootLabel = displayLabelOverride?.trim() || canonicalRootParts[canonicalRootParts.length - 1] || canonicalPrefix
  const rootParentPath = parentPathOfParsed(canonicalPrefix, sep, canonicalRootParts)
  return {
    rootParts: canonicalRootParts,
    relParts,
    prefix: canonicalPrefix,
    sep,
    rootLabel,
    rootConcretePath,
    rootParentPath,
    isRootFsRoot,
  }
}

function collapseAncestors(
  allAncestors: BreadcrumbSegment[],
  maxAncestors: number | undefined,
  keepLeadingRoot: boolean,
): BreadcrumbSegment[] {
  if (maxAncestors === undefined || !Number.isFinite(maxAncestors)) return allAncestors
  const cap = Math.max(1, Math.floor(maxAncestors))
  if (allAncestors.length <= cap) return allAncestors

  if (keepLeadingRoot && cap >= 2) {
    const rootSeg = allAncestors[0]!
    const tailCount = Math.max(1, cap - 1)
    const tail = allAncestors.slice(-tailCount)
    const collapsedIdx = allAncestors.length - tailCount - 1
    const collapsedSeg = allAncestors[Math.max(1, collapsedIdx)]!
    return [
      rootSeg,
      {
        id: `ellipsis:${collapsedSeg.path || collapsedSeg.label}`,
        label: '…',
        path: collapsedSeg.path,
        parentPath: collapsedSeg.parentPath,
        isEllipsis: true,
        clickable: collapsedSeg.clickable,
      },
      ...tail,
    ]
  }

  const tail = allAncestors.slice(-cap)
  const collapsedTarget = allAncestors[allAncestors.length - cap - 1]!
  return [
    {
      id: `ellipsis:${collapsedTarget.path || collapsedTarget.label}`,
      label: '…',
      path: collapsedTarget.path,
      parentPath: collapsedTarget.parentPath,
      isEllipsis: true,
      clickable: collapsedTarget.clickable,
    },
    ...tail,
  ]
}

/**
 * Build a stable single-line breadcrumb model for the file preview & directory browser headers.
 *
 * Examples:
 * - Inside project (`/Users/u/paper workshop` + `/Users/u/paper workshop/evolving-rl/acl2027/main.pdf`):
 *   `paper workshop` › `evolving-rl` › `acl2027` › `main.pdf` (`inProject: true`)
 * - Project root itself (`/Users/u/paper workshop` + `/Users/u/paper workshop`):
 *   `paper workshop` (`inProject: true`, `isDir: true`)
 * - Outside project (`/Users/u/paper workshop` + `/etc/nginx/sites-enabled/default.conf`):
 *   `/` › `etc` › `nginx` › `sites-enabled` › `default.conf` (`inProject: false`)
 */
export function buildFileBreadcrumbs(
  rawPath: string,
  opts: {
    /** Stable project root directory (preferred over `rootPath`). */
    projectRoot?: string
    /** Backward-compatible alias for `projectRoot`. */
    rootPath?: string
    /** Optional canonical/symlink aliases of `projectRoot` that should still anchor as in-project. */
    projectRootAliases?: readonly string[]
    title?: string
    /** True when building breadcrumbs for a directory path (e.g. file tree root). */
    isDir?: boolean
    /** Optional cap on ancestor count; omitted/Infinity keeps all levels stably without collapsing. */
    maxAncestors?: number
    attachmentOnly?: boolean
  } = {},
): FileBreadcrumbModel {
  const fullPath = rawPath.trim()
  const clickable = !opts.attachmentOnly
  const primaryProjectRoot = (opts.projectRoot ?? opts.rootPath ?? '').trim()

  if (!fullPath) {
    const label = opts.title?.trim() || ''
    return {
      ancestors: [],
      current: null,
      segments: [],
      fileName: label,
      fullPath: '',
      inProject: false,
      isDir: Boolean(opts.isDir),
    }
  }

  let parsed = parseNormalizedPath(fullPath)
  // Resolve clean relative paths (without leading `..` escape) against the stable projectRoot when navigable.
  if (!parsed.prefix && !parsed.isUnc && clickable && primaryProjectRoot) {
    if (primaryProjectRoot !== '.' && primaryProjectRoot !== '/' && parsed.parts.length > 0 && parsed.parts[0] !== '..') {
      const parsedRoot = parseNormalizedPath(primaryProjectRoot)
      if (!parsedRoot.isUnc && parsedRoot.prefix) {
        parsed = {
          prefix: parsedRoot.prefix,
          sep: parsedRoot.sep,
          parts: [...parsedRoot.parts, ...parsed.parts],
          isUnc: false,
          isWindows: parsedRoot.isWindows,
        }
      }
    }
  }

  // Try primary projectRoot first, then any canonical/symlink aliases (preserving primary root display label).
  let rooted: RootMatch | null = primaryProjectRoot ? matchesRootPrefix(parsed, primaryProjectRoot) : null
  if (!rooted && opts.projectRootAliases && opts.projectRootAliases.length > 0) {
    const primaryParsed = primaryProjectRoot ? parseNormalizedPath(primaryProjectRoot) : null
    const primaryLabel = primaryParsed && primaryParsed.parts.length > 0
      ? primaryParsed.parts[primaryParsed.parts.length - 1]
      : undefined
    for (const alias of opts.projectRootAliases) {
      if (!alias || !alias.trim()) continue
      const match = matchesRootPrefix(parsed, alias, primaryLabel)
      if (match) {
        rooted = match
        break
      }
    }
  }

  if (rooted) {
    // Target equals the project root itself.
    if (rooted.relParts.length === 0) {
      const label = opts.title?.trim() || rooted.rootLabel
      const current: BreadcrumbSegment = {
        id: `root:${rooted.rootConcretePath}`,
        label,
        path: rooted.rootConcretePath,
        parentPath: clickable ? rooted.rootParentPath : '',
        isProjectRoot: true,
        isFsRoot: rooted.isRootFsRoot,
        isCurrent: true,
        clickable,
      }
      return {
        ancestors: [],
        current,
        segments: [current],
        fileName: label,
        fullPath,
        inProject: true,
        isDir: true,
      }
    }

    const fileName = opts.title?.trim() || rooted.relParts[rooted.relParts.length - 1] || fullPath
    const dirRelParts = rooted.relParts.slice(0, -1)
    const allAncestors: BreadcrumbSegment[] = [
      {
        id: `root:${rooted.rootConcretePath}`,
        label: rooted.rootLabel,
        path: rooted.rootConcretePath,
        parentPath: clickable ? rooted.rootParentPath : '',
        isProjectRoot: true,
        isFsRoot: rooted.isRootFsRoot,
        clickable,
      },
    ]
    for (let i = 0; i < dirRelParts.length; i += 1) {
      const seg = dirRelParts[i]!
      const fullParts = [...rooted.rootParts, ...dirRelParts.slice(0, i + 1)]
      const segPath = joinWithPrefix(rooted.prefix, rooted.sep, fullParts)
      const segParent = parentPathOfParsed(rooted.prefix, rooted.sep, fullParts)
      allAncestors.push({
        id: `seg:${i}:${segPath}`,
        label: seg,
        path: segPath,
        parentPath: clickable ? segParent : '',
        clickable,
      })
    }

    const currentFullParts = [...rooted.rootParts, ...rooted.relParts]
    const currentPath = joinWithPrefix(rooted.prefix, rooted.sep, currentFullParts)
    const currentParent = parentPathOfParsed(rooted.prefix, rooted.sep, currentFullParts)
    const current: BreadcrumbSegment = {
      id: `cur:${currentPath}`,
      label: fileName,
      path: clickable ? currentPath : '',
      parentPath: clickable ? currentParent : '',
      isCurrent: true,
      clickable,
    }

    const ancestors = collapseAncestors(allAncestors, opts.maxAncestors, true)
    return {
      ancestors,
      current,
      segments: [...ancestors, current],
      fileName,
      fullPath,
      inProject: true,
      isDir: Boolean(opts.isDir),
    }
  }

  // Outside project (or no projectRoot): emit the full path from filesystem/home/drive root.
  const { prefix, sep, parts, isUnc } = parsed
  const canNavigate = clickable && !isUnc && Boolean(prefix)

  // Path is the root itself (`/`, `~`, `C:\`).
  if (parts.length === 0) {
    const label = opts.title?.trim() || prefix || fullPath
    const current: BreadcrumbSegment = {
      id: `root:${prefix || fullPath}`,
      label,
      path: canNavigate ? prefix : '',
      parentPath: '',
      isFsRoot: Boolean(prefix && !isUnc),
      isCurrent: true,
      clickable: canNavigate,
    }
    return {
      ancestors: [],
      current,
      segments: [current],
      fileName: label,
      fullPath,
      inProject: false,
      isDir: Boolean(opts.isDir || (prefix && !isUnc)),
    }
  }

  const fileName = opts.title?.trim() || parts[parts.length - 1]!
  const dirParts = parts.slice(0, -1)
  const allAncestors: BreadcrumbSegment[] = []

  // Include explicit leading root segment (`/`, `~`, `C:\`) for absolute/home paths outside the project.
  if (prefix && !isUnc) {
    allAncestors.push({
      id: `root:${prefix}`,
      label: prefix,
      path: canNavigate ? prefix : '',
      parentPath: '',
      isFsRoot: true,
      clickable: canNavigate,
    })
  }

  for (let i = 0; i < dirParts.length; i += 1) {
    const seg = dirParts[i]!
    const segParts = dirParts.slice(0, i + 1)
    const segPath = canNavigate ? joinWithPrefix(prefix, sep, segParts) : ''
    const segParent = canNavigate ? parentPathOfParsed(prefix, sep, segParts) : ''
    allAncestors.push({
      id: `seg:${i}:${segPath || seg}`,
      label: seg,
      path: segPath,
      parentPath: segParent,
      clickable: canNavigate,
    })
  }

  const currentPath = canNavigate ? joinWithPrefix(prefix, sep, parts) : ''
  const currentParent = canNavigate ? parentPathOfParsed(prefix, sep, parts) : ''
  const current: BreadcrumbSegment = {
    id: `cur:${currentPath || fileName}`,
    label: fileName,
    path: currentPath,
    parentPath: currentParent,
    isCurrent: true,
    clickable: canNavigate,
  }

  const ancestors = collapseAncestors(allAncestors, opts.maxAncestors, false)
  return {
    ancestors,
    current,
    segments: [...ancestors, current],
    fileName,
    fullPath,
    inProject: false,
    isDir: Boolean(opts.isDir),
  }
}

/* ---------------- Per-Session Directory Browser Back/Forward History ---------------- */

export const MAX_DIR_HISTORY = 50

export interface DirHistoryState {
  stack: string[]
  index: number
}

export function createDirHistory(initialPath: string): DirHistoryState {
  const cleaned = initialPath.trim() || '.'
  return { stack: [cleaned], index: 0 }
}

export function pushDirHistory(state: DirHistoryState, nextPath: string): DirHistoryState {
  const cleaned = nextPath.trim() || '.'
  const current = state.stack[state.index]
  if (current !== undefined && normalizeComparablePath(current) === normalizeComparablePath(cleaned)) {
    return state
  }
  const nextStack = state.stack.slice(0, state.index + 1)
  nextStack.push(cleaned)
  if (nextStack.length > MAX_DIR_HISTORY) {
    const excess = nextStack.length - MAX_DIR_HISTORY
    nextStack.splice(0, excess)
  }
  return { stack: nextStack, index: nextStack.length - 1 }
}

export function replaceCurrentDirHistory(state: DirHistoryState, resolvedPath: string): DirHistoryState {
  const cleaned = resolvedPath.trim()
  if (!cleaned || state.stack.length === 0) return state
  const current = state.stack[state.index]
  if (current === cleaned) return state
  const nextStack = state.stack.slice()
  nextStack[state.index] = cleaned
  return { stack: nextStack, index: state.index }
}

export function stepDirHistory(state: DirHistoryState, delta: -1 | 1): { state: DirHistoryState; path: string | null } {
  const nextIndex = state.index + delta
  if (nextIndex < 0 || nextIndex >= state.stack.length) {
    return { state, path: null }
  }
  return {
    state: { stack: state.stack, index: nextIndex },
    path: state.stack[nextIndex] ?? null,
  }
}

export function canDirGoBack(state: DirHistoryState): boolean {
  return state.index > 0
}

export function canDirGoForward(state: DirHistoryState): boolean {
  return state.index >= 0 && state.index < state.stack.length - 1
}

export type PreviewSearchMode = 'pdf' | 'csv' | 'text' | 'text-via-source' | 'none'

/**
 * Determine how the preview `⋮` menu "Search" action behaves for the current file type & state.
 * Non-text formats (images, audio, video, binary archives, oversized/empty/unloaded PDFs) cleanly disable Search.
 */
export function resolvePreviewSearchMode(opts: {
  kind: ViewerKind
  viewMode: 'preview' | 'source'
  canToggleSource: boolean
  hasText: boolean
  hasPdfContent: boolean
  tooLarge?: boolean
  binaryText?: boolean
}): PreviewSearchMode {
  if (opts.tooLarge) return 'none'
  if (opts.kind === 'pdf') {
    return opts.hasPdfContent ? 'pdf' : 'none'
  }
  if (opts.kind === 'image' || opts.kind === 'audio' || opts.kind === 'video' || opts.kind === 'binary') {
    return 'none'
  }
  if (!opts.hasText || opts.binaryText) return 'none'
  if (opts.kind === 'csv') {
    return opts.viewMode === 'source' ? 'text' : 'csv'
  }
  if (opts.kind === 'code' || opts.kind === 'text' || opts.viewMode === 'source') {
    return 'text'
  }
  // Dual-mode text viewers (markdown, json, html, ipynb, mermaid, svg) switch to source view so line matches highlight & scroll cleanly.
  if (opts.canToggleSource) {
    return 'text-via-source'
  }
  return 'none'
}

/** Return the screenshot-matched "Show in Finder / Show in File Explorer / Show in File Manager" i18n key. */
export function showRevealLabelKeyForOs(
  os: DesktopRevealOs,
): 'wb.reveal.showMacos' | 'wb.reveal.showWindows' | 'wb.reveal.showLinux' {
  if (os === 'darwin') return 'wb.reveal.showMacos'
  if (os === 'win32') return 'wb.reveal.showWindows'
  return 'wb.reveal.showLinux'
}
