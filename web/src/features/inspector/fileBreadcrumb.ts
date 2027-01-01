/**
 * Pure, zero-React path breadcrumb builder for the right-sidebar File Preview header.
 *
 * Splits POSIX (`/`), Windows (`C:\`), tilde (`~/`), and relative file paths into
 * clickable ancestor folder segments + highlighted current filename, collapsing deep
 * leading/middle segments cleanly with an ellipsis segment for narrow sidebars and mobile.
 */
import type { DesktopRevealOs } from '../../lib/fileRevealModel.ts'
import type { ViewerKind } from './viewers/fileKind.ts'

export interface BreadcrumbSegment {
  id: string
  label: string
  /** Concrete directory path to jump to when clicked (empty when not navigable). */
  path: string
  isEllipsis?: boolean
  clickable: boolean
}

export interface FileBreadcrumbModel {
  ancestors: BreadcrumbSegment[]
  fileName: string
  fullPath: string
}

const UNC_PREFIX_RE = /^[\\/]{2}/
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

function matchesRootPrefix(
  parsedFull: ParsedPath,
  rawRootPath: string,
): { rootParts: string[]; relParts: string[]; prefix: string; sep: '/' | '\\'; rootLabel: string; rootConcretePath: string } | null {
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
  if (parsedFull.parts.length <= parsedRoot.parts.length) return null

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
  const rootLabel = canonicalRootParts[canonicalRootParts.length - 1] ?? canonicalPrefix
  return {
    rootParts: canonicalRootParts,
    relParts,
    prefix: canonicalPrefix,
    sep,
    rootLabel,
    rootConcretePath,
  }
}

/**
 * Build a compact single-line breadcrumb model for the file preview header.
 *
 * Examples:
 * - Rooted (`/Users/u/ideas` + `/Users/u/ideas/hica_v2/hica_paper/acl_latex.pdf`):
 *   ancestors: `ideas` -> `hica_v2` -> `hica_paper`, fileName: `acl_latex.pdf`
 * - Deep unrooted (`/Users/u/a/b/c/d/e/file.ts`, maxAncestors=3):
 *   ancestors: `…` -> `c` -> `d` -> `e`, fileName: `file.ts`
 */
export function buildFileBreadcrumbs(
  rawPath: string,
  opts: {
    rootPath?: string
    title?: string
    maxAncestors?: number
    attachmentOnly?: boolean
  } = {},
): FileBreadcrumbModel {
  const fullPath = rawPath.trim()
  const maxAncestors = Math.max(1, opts.maxAncestors ?? 3)
  const clickable = !opts.attachmentOnly

  if (!fullPath) {
    return {
      ancestors: [],
      fileName: opts.title?.trim() || '',
      fullPath: '',
    }
  }

  let parsed = parseNormalizedPath(fullPath)
  // Resolve clean relative paths (without leading `..` escape) against a concrete rootPath when not attachment-only.
  if (!parsed.prefix && !parsed.isUnc && clickable && opts.rootPath) {
    const trimmedRoot = opts.rootPath.trim()
    if (trimmedRoot && trimmedRoot !== '.' && trimmedRoot !== '/' && parsed.parts.length > 0 && parsed.parts[0] !== '..') {
      const parsedRoot = parseNormalizedPath(trimmedRoot)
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

  const rooted = opts.rootPath ? matchesRootPrefix(parsed, opts.rootPath) : null
  if (rooted) {
    const fileName = opts.title?.trim() || rooted.relParts[rooted.relParts.length - 1] || fullPath
    const dirRelParts = rooted.relParts.slice(0, -1)
    const allAncestors: BreadcrumbSegment[] = [
      {
        id: `root:${rooted.rootConcretePath}`,
        label: rooted.rootLabel,
        path: rooted.rootConcretePath,
        clickable,
      },
    ]
    for (let i = 0; i < dirRelParts.length; i += 1) {
      const seg = dirRelParts[i]!
      const segPath = joinWithPrefix(rooted.prefix, rooted.sep, [...rooted.rootParts, ...dirRelParts.slice(0, i + 1)])
      allAncestors.push({
        id: `seg:${i}:${segPath}`,
        label: seg,
        path: segPath,
        clickable,
      })
    }

    if (allAncestors.length <= maxAncestors) {
      return { ancestors: allAncestors, fileName, fullPath }
    }
    if (maxAncestors === 1) {
      const leaf = allAncestors[allAncestors.length - 1]!
      const collapsedSeg = allAncestors[allAncestors.length - 2]!
      return {
        ancestors: [
          {
            id: `ellipsis:${collapsedSeg.path}`,
            label: '…',
            path: collapsedSeg.path,
            isEllipsis: true,
            clickable,
          },
          leaf,
        ],
        fileName,
        fullPath,
      }
    }
    const rootSeg = allAncestors[0]!
    const tailCount = Math.max(1, maxAncestors - 1)
    const tail = allAncestors.slice(-tailCount)
    const collapsedIdx = allAncestors.length - tailCount - 1
    const collapsedSeg = allAncestors[Math.max(1, collapsedIdx)]!
    return {
      ancestors: [
        rootSeg,
        {
          id: `ellipsis:${collapsedSeg.path}`,
          label: '…',
          path: collapsedSeg.path,
          isEllipsis: true,
          clickable,
        },
        ...tail,
      ],
      fileName,
      fullPath,
    }
  }

  const { prefix, sep, parts, isUnc } = parsed
  if (parts.length === 0) {
    return {
      ancestors: [],
      fileName: opts.title?.trim() || fullPath,
      fullPath,
    }
  }
  const fileName = opts.title?.trim() || parts[parts.length - 1]!
  const dirParts = parts.slice(0, -1)
  const canNavigate = clickable && !isUnc && Boolean(prefix)

  // File directly at filesystem/drive/home root (e.g. `/acl.pdf`, `C:\acl.pdf`, `~/acl.pdf`): keep clickable root crumb.
  if (dirParts.length === 0 && prefix && !isUnc) {
    return {
      ancestors: [
        {
          id: `root:${prefix}`,
          label: prefix,
          path: prefix,
          clickable: canNavigate,
        },
      ],
      fileName,
      fullPath,
    }
  }

  const allAncestors: BreadcrumbSegment[] = dirParts.map((seg, i) => {
    const segPath = isUnc ? '' : joinWithPrefix(prefix, sep, dirParts.slice(0, i + 1))
    return {
      id: `seg:${i}:${segPath || seg}`,
      label: seg,
      path: segPath,
      clickable: canNavigate,
    }
  })

  if (allAncestors.length <= maxAncestors) {
    return { ancestors: allAncestors, fileName, fullPath }
  }
  const tail = allAncestors.slice(-maxAncestors)
  const collapsedTarget = allAncestors[allAncestors.length - maxAncestors - 1]!
  return {
    ancestors: [
      {
        id: `ellipsis:${collapsedTarget.path || collapsedTarget.label}`,
        label: '…',
        path: collapsedTarget.path,
        isEllipsis: true,
        clickable: collapsedTarget.clickable,
      },
      ...tail,
    ],
    fileName,
    fullPath,
  }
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
