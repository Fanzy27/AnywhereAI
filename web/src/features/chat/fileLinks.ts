/**
 * Chat file-link normalization, path resolution, and inline-code file mention recognition.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/shared/native-chat/file-access/native-chat-href-routing.ts`,
 * `src/shared/file-links/explicit-file-link-target.ts`, and
 * `src/renderer/src/components/native-chat/links/actions/native-chat-file-link.ts`.
 */
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'

const KNOWN_FILE_EXTS = new Set([
  '.md', '.markdown', '.mdx', '.mdown', '.mkd', '.txt', '.log', '.rst', '.adoc',
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.tif', '.tiff',
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.flac', '.opus',
  '.mp4', '.m4v', '.mov', '.webm', '.ogv',
  '.csv', '.tsv', '.ipynb', '.mmd', '.mermaid', '.html', '.htm', '.xml', '.xhtml',
  '.json', '.jsonl', '.geojson', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.properties',
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.sass', '.less',
  '.py', '.pyi', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.rs', '.go', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.java', '.kt', '.kts', '.scala', '.swift', '.m', '.mm',
  '.rb', '.php', '.pl', '.lua', '.r', '.jl', '.dart', '.zig', '.nim', '.ex', '.exs', '.erl', '.hs', '.ml', '.clj',
  '.sql', '.graphql', '.gql', '.proto', '.prisma', '.tf', '.tfvars', '.hcl', '.nix', '.cmake', '.mk',
  '.tex', '.bib', '.sty', '.cls', '.diff', '.patch', '.lock', '.gradle', '.plist', '.xcconfig',
  '.docx', '.xlsx', '.pptx', '.zip', '.tar', '.gz', '.tgz', '.parquet',
])

const KNOWN_BARE_FILES = /^(?:readme|license|licence|makefile|dockerfile|procfile|gemfile|rakefile|justfile|changelog|notice|authors|vagrantfile|cmakelists\.txt|cargo\.toml|package\.json|pyproject\.toml|go\.mod|tsconfig\.json)$/i

const BARE_FILE_WITH_LINE = /^([^\s:/\\?#]+\.[A-Za-z0-9_+-]{1,12})(:\d+(?::\d+|-\d+)?)$/
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/
const WINDOWS_ABS = /^[A-Za-z]:[\\/]/
const WINDOWS_URI_PATH = /^\/([A-Za-z]:[\\/].*)$/
const UNC_OR_DEVICE_PREFIX = /^[\\/]{2}/

export interface ParsedFileRef {
  path: string
  line?: number
}

function parseLineFragment(hash: string): number | undefined {
  if (!hash) return undefined
  let decoded = hash
  try { decoded = decodeURIComponent(hash) } catch { /* keep raw */ }
  const m = /^(?:L|line-?)([1-9]\d*)(?:-(?:L|line-?)?[1-9]\d*)?$/i.exec(decoded)
  if (!m) return undefined
  const n = Number.parseInt(m[1]!, 10)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

/** Convert a `file://` URL (with optional `#L12` or `:12` suffix) into a local path + optional line number. */
export function parseFileUri(href: string): ParsedFileRef | undefined {
  const trimmed = href.trim()
  if (!/^file:/i.test(trimmed)) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'file:') return undefined
  // Reject non-local hostnames except empty / localhost.
  if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return undefined
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return undefined
  }
  if (!pathname || /[\u0000-\u001f\u007f]/.test(pathname) || UNC_OR_DEVICE_PREFIX.test(pathname)) return undefined
  const winMatch = WINDOWS_URI_PATH.exec(pathname)
  if (winMatch) pathname = winMatch[1]!
  let line = parseLineFragment(url.hash.slice(1))
  if (line === undefined) {
    const colon = /:(\d+)(?::\d+|-\d+)?$/.exec(pathname)
    if (colon) {
      const n = Number.parseInt(colon[1]!, 10)
      if (Number.isSafeInteger(n) && n >= 1) {
        line = n
        pathname = pathname.slice(0, -colon[0].length)
      }
    }
  }
  if (!pathname) return undefined
  return line !== undefined ? { path: pathname, line } : { path: pathname }
}

/** Rewrite a single Markdown link destination if it is a `file://` URI or a bare `file.ext:line` target. */
function rewriteMarkdownDestination(rawDest: string): string {
  const dest = rawDest.trim()
  if (!dest) return rawDest
  if (/^file:/i.test(dest)) {
    const parsed = parseFileUri(dest)
    if (!parsed) return rawDest
    // Re-encode whitespace and parens so Markdown link syntax stays valid and `parseFileLink` decodes cleanly.
    const encodedPath = parsed.path
      .split('/')
      .map((seg) => seg.replace(/[\s()%#?]/g, (ch) => encodeURIComponent(ch)))
      .join('/')
    return parsed.line !== undefined ? `${encodedPath}#L${String(parsed.line)}` : encodedPath
  }
  // Bare `README.md:42` looks like a URL scheme to `URL.canParse`; prefix `./` so `parseFileLink` handles it as a file.
  if (BARE_FILE_WITH_LINE.test(dest)) {
    return `./${dest}`
  }
  return rawDest
}

/**
 * Rewrite `file://` Markdown links and bare `file.ext:line` links outside code fences/spans into local file destinations
 * so `MarkdownText` renders semantic file icons (instead of globe URL icons) and dispatches `MarkdownDelegate.openFile`.
 */
export function normalizeMarkdownFileLinks(text: string): string {
  if (!text.includes('](') && !text.includes('<file:')) return text
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      const inlineParts = part.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((seg, i) => {
          if (i % 2 === 1) return seg
          // Autolinks `<file:///path/to/file>` -> `[file](/path/to/file)`
          let out = seg.replace(/<(file:\/\/[^>\s]+)>/gi, (full, uri: string) => {
            const parsed = parseFileUri(uri)
            if (!parsed) return full
            const label = parsed.path.split(/[\\/]/).filter(Boolean).pop() ?? parsed.path
            const rewritten = rewriteMarkdownDestination(uri)
            return `[${label}](${rewritten})`
          })
          // Standard Markdown links `[label](destination)` (supports optional `<...>` destination and title).
          out = out.replace(
            /(!?\[(?:[^\]\\]|\\.)*\])\((<[^>\n]+>|[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\)/g,
            (full, labelPart: string, rawDest: string, titlePart: string) => {
              if (labelPart.startsWith('!')) return full
              const unwrapped = rawDest.startsWith('<') && rawDest.endsWith('>') ? rawDest.slice(1, -1) : rawDest
              const nextDest = rewriteMarkdownDestination(unwrapped)
              if (nextDest === unwrapped) return full
              return `${labelPart}(${nextDest}${titlePart})`
            },
          )
          return out
        })
        .join('')
    })
    .join('')
}

/** Parse any clicked `<a href>` that represents a local file (fallback when an anchor bypasses `MarkdownFileLink`). */
export function parseFileHrefFallback(href: string | null): ParsedFileRef | undefined {
  if (!href) return undefined
  const trimmed = href.trim()
  if (!trimmed || trimmed.startsWith('#') || UNC_OR_DEVICE_PREFIX.test(trimmed)) return undefined
  if (/^file:/i.test(trimmed)) return parseFileUri(trimmed)
  if (/^(?:https?|mailto|tel|javascript|data|blob):/i.test(trimmed)) return undefined
  if (!WINDOWS_ABS.test(trimmed) && !BARE_FILE_WITH_LINE.test(trimmed) && SCHEME_PREFIX.test(trimmed)) return undefined
  const hashIdx = trimmed.indexOf('#')
  const rawPath = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
  if (!rawPath || rawPath.includes('?')) return undefined
  let decoded: string
  try { decoded = decodeURIComponent(rawPath) } catch { decoded = rawPath }
  let line = hashIdx >= 0 ? parseLineFragment(trimmed.slice(hashIdx + 1)) : undefined
  if (line === undefined) {
    const colon = /:(\d+)(?::\d+|-\d+)?$/.exec(decoded)
    if (colon) {
      const n = Number.parseInt(colon[1]!, 10)
      if (Number.isSafeInteger(n) && n >= 1) {
        line = n
        decoded = decoded.slice(0, -colon[0].length)
      }
    }
  }
  if (!decoded) return undefined
  return line !== undefined ? { path: decoded, line } : { path: decoded }
}

function normalizePosix(p: string): string {
  const isAbs = p.startsWith('/')
  const parts = p.split('/')
  const out: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!isAbs) out.push('..')
    } else {
      out.push(seg)
    }
  }
  return (isAbs ? '/' : '') + out.join('/')
}

export function dirnameOfPath(filePath: string): string | undefined {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (slash < 0) return undefined
  if (slash === 0) return '/'
  return trimmed.slice(0, slash)
}

function stripLeadingDotSlash(p: string): string {
  return p.replace(/^(?:\.\/)+/, '').replace(/^(?:\.\\)+/, '')
}

/**
 * Resolve a clicked chat file path into a concrete device path:
 * 1. `file://` URIs are decoded to their absolute path.
 * 2. Absolute paths (`/foo`, `C:/foo`) and `~/...` paths are normalized directly.
 * 3. Relative paths (`experiments/memory/README.md`, `textworld_env_cache.py`) first match against `knownPaths`
 *    (session tool calls / edits / deliverables, preferring exact `cwd`-joined matches then suffix matches), then join `cwd`.
 */
export function resolveChatFilePath(
  rawPath: string,
  opts: { cwd?: string; baseDir?: string; knownPaths?: readonly string[] } = {},
): ParsedFileRef {
  const trimmed = rawPath.trim()
  if (/^file:/i.test(trimmed)) {
    const uri = parseFileUri(trimmed)
    if (uri) return { path: normalizePosix(uri.path), ...(uri.line !== undefined ? { line: uri.line } : {}) }
  }

  let path = trimmed
  let line: number | undefined
  const hashIdx = path.indexOf('#')
  if (hashIdx > 0) {
    const parsedLine = parseLineFragment(path.slice(hashIdx + 1))
    if (parsedLine !== undefined) {
      line = parsedLine
      path = path.slice(0, hashIdx)
    }
  }
  if (line === undefined) {
    const colon = /:(\d+)(?::\d+|-\d+)?$/.exec(path)
    if (colon) {
      const n = Number.parseInt(colon[1]!, 10)
      if (Number.isSafeInteger(n) && n >= 1) {
        line = n
        path = path.slice(0, -colon[0].length)
      }
    }
  }

  // Preserve UNC / Windows device-namespace prefixes untouched so downstream path guards reject them fail-closed
  // instead of collapsing `//host/share` into `/host/share` or joining `\\host\share` under `cwd`.
  if (UNC_OR_DEVICE_PREFIX.test(path)) {
    return { path, ...(line !== undefined ? { line } : {}) }
  }
  // Absolute POSIX path
  if (path.startsWith('/')) {
    return { path: normalizePosix(path), ...(line !== undefined ? { line } : {}) }
  }
  // Windows absolute path
  if (WINDOWS_ABS.test(path)) {
    return { path, ...(line !== undefined ? { line } : {}) }
  }
  // Home-relative path (`~/...`) — device backend expands `~/` against its own home directory.
  if (path === '~' || path.startsWith('~/')) {
    return { path, ...(line !== undefined ? { line } : {}) }
  }

  const cleanRel = stripLeadingDotSlash(path).replace(/\\/g, '/')
  const base = opts.baseDir?.trim() || opts.cwd?.trim()
  const joinedWithBase = base && base !== '.'
    ? normalizePosix(`${base.replace(/\/+$/, '')}/${cleanRel}`)
    : undefined

  // Check session-known paths (most recently seen first) to resolve bare/partial references like `textworld_env_cache.py`.
  const known = opts.knownPaths ?? []
  if (known.length > 0 && cleanRel) {
    // 1) Exact match against `joinedWithBase` or raw relative path
    for (let i = known.length - 1; i >= 0; i--) {
      const candidate = known[i]!.trim()
      if (!candidate) continue
      const norm = candidate.startsWith('/') ? normalizePosix(candidate) : stripLeadingDotSlash(candidate)
      if (joinedWithBase && norm === joinedWithBase) {
        return { path: norm, ...(line !== undefined ? { line } : {}) }
      }
      if (norm === cleanRel) {
        return {
          path: norm.startsWith('/') ? norm : (joinedWithBase ?? norm),
          ...(line !== undefined ? { line } : {}),
        }
      }
    }
    // 2) Suffix match (e.g. `textworld_env_cache.py` -> `/home/.../src/textworld_env_cache.py`)
    const suffix = `/${cleanRel}`
    for (let i = known.length - 1; i >= 0; i--) {
      const candidate = known[i]!.trim()
      if (!candidate) continue
      const norm = candidate.startsWith('/') ? normalizePosix(candidate) : stripLeadingDotSlash(candidate)
      if (norm.endsWith(suffix)) {
        return {
          path: norm.startsWith('/') ? norm : (base && base !== '.' ? normalizePosix(`${base.replace(/\/+$/, '')}/${norm}`) : norm),
          ...(line !== undefined ? { line } : {}),
        }
      }
    }
  }

  if (joinedWithBase) {
    return { path: joinedWithBase, ...(line !== undefined ? { line } : {}) }
  }
  return { path: cleanRel || path, ...(line !== undefined ? { line } : {}) }
}

/** Parse an inline-code token if it clearly names a workspace/session file (never matches arbitrary code expressions). */
export function parseInlineCodeFileToken(
  token: string,
  knownPaths: readonly string[] = [],
): ParsedFileRef | undefined {
  const trimmed = token.trim()
  if (!trimmed || trimmed.length > 260) return undefined
  if (/[\s"'`<>|*?;&$()[\]{}]/.test(trimmed)) return undefined
  if (trimmed.includes('://')) {
    return /^file:/i.test(trimmed) ? parseFileUri(trimmed) : undefined
  }

  let path = trimmed
  let line: number | undefined
  const hashIdx = path.indexOf('#')
  if (hashIdx > 0) {
    line = parseLineFragment(path.slice(hashIdx + 1))
    if (line === undefined) return undefined
    path = path.slice(0, hashIdx)
  } else {
    const colon = /:(\d+)(?::\d+|-\d+)?$/.exec(path)
    if (colon) {
      const n = Number.parseInt(colon[1]!, 10)
      if (Number.isSafeInteger(n) && n >= 1) {
        line = n
        path = path.slice(0, -colon[0].length)
      }
    }
  }
  if (!path || path === '.' || path === '..' || path.endsWith('/') || UNC_OR_DEVICE_PREFIX.test(path)) return undefined

  // Known session file match (allows bare filenames like `project_handoff.md`, `frozen_act_er.json`, `textworld_env_cache.py`)
  const cleanRel = stripLeadingDotSlash(path).replace(/\\/g, '/')
  for (let i = knownPaths.length - 1; i >= 0; i--) {
    const k = knownPaths[i]!
    if (k === path || k === cleanRel || k.endsWith(`/${cleanRel}`)) {
      return line !== undefined ? { path, line } : { path }
    }
  }

  const base = path.split(/[\\/]/).pop() ?? path
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : ''
  const hasKnownExt = ext !== '' && KNOWN_FILE_EXTS.has(ext)
  const isKnownBare = KNOWN_BARE_FILES.test(base)
  if (!hasKnownExt && !isKnownBare) return undefined

  // Explicit path with separator (`experiments/memory/README.md`, `/abs/main.pdf`, `./foo.py`, `~/a.md`)
  if (path.includes('/') || path.includes('\\')) {
    return line !== undefined ? { path, line } : { path }
  }
  // Bare filename with unambiguous file extension (must not look like `module.attr` — only known doc/code/data/media extensions
  // that are unlikely to be Python/JS attribute chains: require 2+ char extension or known filename).
  if (isKnownBare || (hasKnownExt && ext.length >= 3 && !/^[A-Z]/.test(path.split('.')[0] ?? '') && !path.startsWith('self.'))) {
    return line !== undefined ? { path, line } : { path }
  }
  return undefined
}

/**
 * Extract all file references (Markdown links, `<file://...>` autolinks, and inline-code file mentions)
 * outside fenced code blocks in an assistant message.
 */
export function extractMarkdownFileRefs(
  text: string,
  knownPaths: readonly string[] = [],
): ParsedFileRef[] {
  if (!text) return []
  const out: ParsedFileRef[] = []
  const seen = new Set<string>()
  const push = (ref: ParsedFileRef | undefined) => {
    if (!ref || !ref.path) return
    const p = ref.path.trim()
    if (!p || p.endsWith('/') || p.endsWith('\\')) return
    // Exclude internal wikilink / doc / worker / session / plugin schemes.
    if (/^(?:doc|worker|session|paper|worktree|mailto|tel|javascript|data|blob|https?):/i.test(p)) return
    if (p.startsWith('#/')) return
    if (!seen.has(p)) {
      seen.add(p)
      out.push(ref.line !== undefined ? { path: p, line: ref.line } : { path: p })
    }
  }

  const fenceParts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g)
  for (let i = 0; i < fenceParts.length; i++) {
    if (i % 2 === 1) continue
    const part = fenceParts[i]!
    const inlineParts = part.split(/(`[^`\n]+`)/g)
    for (let j = 0; j < inlineParts.length; j++) {
      const seg = inlineParts[j]!
      if (j % 2 === 1) {
        const inner = seg.slice(1, -1)
        push(parseInlineCodeFileToken(inner, knownPaths))
        continue
      }
      // Collect autolinks `<file:///...>` and Markdown links `[label](dest)` in exact appearance order.
      const hits: Array<{ index: number; ref: ParsedFileRef }> = []
      for (const m of seg.matchAll(/<(file:\/\/[^>\s]+)>/gi)) {
        const parsed = parseFileUri(m[1]!)
        if (parsed) hits.push({ index: m.index ?? 0, ref: parsed })
      }
      for (const m of seg.matchAll(/(!?\[(?:[^\]\\]|\\.)*\])\((<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g)) {
        const labelPart = m[1]!
        if (labelPart.startsWith('!')) continue
        const rawDest = m[2]!
        const unwrapped = rawDest.startsWith('<') && rawDest.endsWith('>') ? rawDest.slice(1, -1) : rawDest
        const parsed = parseFileHrefFallback(unwrapped)
        if (parsed) {
          const p = parsed.path
          const base = p.split(/[\\/]/).pop() ?? p
          const dot = base.lastIndexOf('.')
          const ext = dot > 0 ? base.slice(dot).toLowerCase() : ''
          const hasPathSep = p.includes('/') || p.includes('\\')
          if (hasPathSep || KNOWN_FILE_EXTS.has(ext) || KNOWN_BARE_FILES.test(base)) {
            hits.push({ index: m.index ?? 0, ref: parsed })
          }
        }
      }
      hits.sort((a, b) => a.index - b.index)
      for (const h of hits) push(h.ref)
    }
  }
  return out
}

/** Build a `MarkdownText` `fileMentions` resolver so inline-code file references also open in the sidebar on click and support right-click menus. */
export function createChatFileMentions(
  opts: {
    cwd?: string
    knownPaths: readonly string[]
    onOpenFile: (req: { path: string; line?: number }) => void
    onContextMenuFile?: (req: { path: string; line?: number }, ev: ReactMouseEvent<HTMLElement>) => void
  },
): MarkdownFileMentions {
  const { cwd, knownPaths, onOpenFile, onContextMenuFile } = opts
  return {
    resolve(value: string) {
      const parsed = parseInlineCodeFileToken(value, knownPaths)
      if (!parsed) return undefined
      const resolved = resolveChatFilePath(parsed.path, { cwd, knownPaths })
      const line = parsed.line ?? resolved.line
      const req = { path: resolved.path, ...(line !== undefined ? { line } : {}) }
      return {
        title: line !== undefined ? `${resolved.path}:${String(line)}` : resolved.path,
        label: resolved.path,
        open: () => onOpenFile(req),
        ...(onContextMenuFile
          ? {
              contextMenuProps: {
                onContextMenu: (ev: ReactMouseEvent<HTMLElement>) => {
                  ev.preventDefault()
                  ev.stopPropagation()
                  onContextMenuFile(req, ev)
                },
              },
            }
          : {}),
      }
    },
  }
}
