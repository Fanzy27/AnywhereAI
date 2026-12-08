/**
 * Atomic move / rename (`POST /api/v1/docs/move`). Own work.
 * Moves a document (and its owned directory `x/*` together so owner and children are never split) or a folder subtree
 * in ONE transaction + ONE changeset, rewriting all `[[wikilinks]]` / `![[embeds]]` across the vault and recording
 * `document_redirects` so old links keep resolving. Undoable in one click via `POST /api/v1/docs/revert/:changeset_id`.
 */
import {
  MAX_PROJECT_NESTING,
  MAX_SEGMENTS,
  MEMORY_PATH,
  isGuidePath,
  isHtmlDocPath,
  isImageAssetPath,
  projectNestingDepth,
  stripHtmlToText,
} from '@anywhereai/docs'
import { posix as posixPath } from 'node:path'
import { newId, sha256hex } from '../util/ids.ts'
import { emitAll, notifyDocAccessChanged, type DocDeps } from './commit.ts'
import { scrubMemoryAfterAccessRevoke } from './memory.ts'
import { ancestorDirs, isValidFolderPath, listFolders, notifyFolders } from './folders.ts'
import { CORE_ROOTS, agentLockOf, checkWriterPathPolicy, isSealedPath, type DocWriter } from './paths.ts'
import { isSafeDocPath, type DocWrittenEvent } from './types.ts'

const SQL_CHUNK = 250
const ftsTokensOf = (path: string, body: string, tokenize?: (s: string) => string): string => {
  const ftsText = isHtmlDocPath(path) ? stripHtmlToText(body) : body
  return tokenize?.(ftsText) ?? (isHtmlDocPath(path) ? ftsText.slice(0, 65_536) : '')
}

export interface MoveInput {
  from: string
  to: string
  kind?: 'auto' | 'doc' | 'folder' | undefined
  session: string
  source: 'human' | 'agent'
  writer?: DocWriter | undefined
  lang?: 'zh' | 'en' | undefined
  description?: string | undefined
}

export type MoveFailCode =
  | 'E_VALIDATION'
  | 'E_DOC_NOT_FOUND'
  | 'E_MOVE_EXISTS'
  | 'E_MOVE_CYCLE'
  | 'E_CORE_LOCKED'
  | 'E_TREE_DEPTH'

export type MoveResult =
  | {
      ok: true
      changeset_id?: string | undefined
      moved: { from: string; to: string }[]
      movedFolders: { from: string; to: string }[]
      updatedLinks: string[]
      folders: string[]
    }
  | { ok: false; code: MoveFailCode; message: string }

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)
const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const baseOf = (p: string): string => (p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p)

function frontmatterTypeOf(path: string, body: string): string {
  if (isHtmlDocPath(path)) return 'html'
  const norm = body.replace(/\r\n?/g, '\n')
  if (!norm.startsWith('---\n')) return 'note'
  const lines = norm.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '---') break
    const m = /^type\s*:\s*([\w-]+)/.exec(line)
    if (m) return m[1]!
  }
  return 'note'
}

export interface RewriteLinksOpts {
  /** Path of the document whose body is being rewritten (enables relative Markdown link rewriting). */
  fromDoc?: string | undefined
  /** Destination path if this document itself is being moved (updates relative Markdown links when directory changes). */
  nextDoc?: string | undefined
  /** Unique vault-wide basenames of moved docs -> destination path (enables safe Obsidian short-link rewriting). */
  uniqueBasenames?: ReadonlyMap<string, string> | undefined
  /** Skip rewriting inside `<!-- vault-atlas:start --> ... <!-- vault-atlas:end -->` in `memory.md`. */
  skipVaultAtlas?: boolean | undefined
}

function openCodeFence(line: string): { char: '`' | '~'; len: number } | null {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
  if (!m) return null
  const marker = m[1]!
  const char = marker[0] as '`' | '~'
  const info = m[2] ?? ''
  if (char === '`' && info.includes('`')) return null
  return { char, len: marker.length }
}

function closeCodeFence(line: string, fence: { char: '`' | '~'; len: number }): boolean {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
  return Boolean(m && m[1]![0] === fence.char && m[1]!.length >= fence.len)
}

/** Apply `fn` only to segments outside CommonMark inline code spans (matching exact backtick run lengths). */
function mapOutsideInlineCode(line: string, fn: (segment: string) => string): string {
  if (!line.includes('`')) return fn(line)
  let out = ''
  let segStart = 0
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') { i++; continue }
    let tickLen = 0
    while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen++
    // Search for matching closing run of exact length `tickLen`
    let j = i + tickLen
    let foundClose = -1
    while (j < line.length) {
      if (line[j] !== '`') { j++; continue }
      let closeLen = 0
      while (j + closeLen < line.length && line[j + closeLen] === '`') closeLen++
      if (closeLen === tickLen) { foundClose = j; break }
      j += closeLen
    }
    if (foundClose >= 0) {
      if (i > segStart) out += fn(line.slice(segStart, i))
      out += line.slice(i, foundClose + tickLen)
      i = foundClose + tickLen
      segStart = i
    } else {
      i += tickLen
    }
  }
  if (segStart < line.length) out += fn(line.slice(segStart))
  return out
}

function safeDecodeUriPath(raw: string): string {
  return raw
    .split('/')
    .map((seg) => {
      try { return decodeURIComponent(seg) } catch { return seg }
    })
    .join('/')
}

function normalizePosixNoEscape(raw: string): string | null {
  const parts: string[] = []
  for (const seg of raw.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return parts.length > 0 ? parts.join('/') : null
}

function stripMdLogical(p: string): { logical: string; hadMd: boolean } {
  if (/\.md$/i.test(p) && p !== 'AGENTS.md' && !p.endsWith('/AGENTS.md') && !p.endsWith('/_module.md') && p !== '_module.md') {
    return { logical: p.slice(0, -3), hadMd: true }
  }
  return { logical: p, hadMd: false }
}

const WIKILINK_RE = /(!?\[\[)((?:(?!\]\]|\\?\||#).)+?)((?:#(?:(?!\]\]|\\?\|).)*)?)((?:\\?\|(?:(?!\]\]).)*)?)(\]\])/g

function rewriteMarkdownLinksInSegment(
  segment: string,
  rewrites: ReadonlyMap<string, string>,
  opts: RewriteLinksOpts,
): string {
  if (!segment.includes('](')) return segment
  const fromDoc = opts.fromDoc
  const nextDoc = opts.nextDoc ?? opts.fromDoc
  const fromDir = fromDoc ? dirOf(fromDoc) : ''
  const nextDir = nextDoc ? dirOf(nextDoc) : fromDir
  const docDirChanged = Boolean(fromDoc && nextDoc && fromDir !== nextDir)

  let out = ''
  let i = 0
  while (i < segment.length) {
    const openBr = segment.indexOf('[', i)
    if (openBr < 0) { out += segment.slice(i); break }
    // Skip image links `![alt](src)`
    if (openBr > 0 && segment[openBr - 1] === '!') {
      out += segment.slice(i, openBr + 1)
      i = openBr + 1
      continue
    }
    const closeBr = segment.indexOf('](', openBr + 1)
    if (closeBr < 0) { out += segment.slice(i); break }
    const label = segment.slice(openBr + 1, closeBr)
    if (label.includes('\n') || label.includes('[')) {
      out += segment.slice(i, openBr + 1)
      i = openBr + 1
      continue
    }
    // Find closing `)` supporting `<...>` and one level of balanced parentheses or quoted title
    let j = closeBr + 2
    let depth = 0
    let inAngle = false
    let quote: '"' | "'" | null = null
    let closeParen = -1
    while (j < segment.length) {
      const ch = segment[j]!
      if (ch === '\n') break
      if (quote) {
        if (ch === '\\' && j + 1 < segment.length) { j += 2; continue }
        if (ch === quote) quote = null
        j++
        continue
      }
      if (inAngle) {
        if (ch === '>') inAngle = false
        j++
        continue
      }
      if (ch === '<' && j === closeBr + 2) { inAngle = true; j++; continue }
      if (ch === '"' || ch === "'") { quote = ch; j++; continue }
      if (ch === '(') { depth++; j++; continue }
      if (ch === ')') {
        if (depth === 0) { closeParen = j; break }
        depth--
      }
      j++
    }
    if (closeParen < 0) {
      out += segment.slice(i, closeBr + 2)
      i = closeBr + 2
      continue
    }

    const rawDest = segment.slice(closeBr + 2, closeParen)
    const fullMatch = segment.slice(openBr, closeParen + 1)
    let replaced = fullMatch

    const trimmed = rawDest.trim()
    let angle = false
    let rawTarget = trimmed
    let titleSuffix = ''
    if (trimmed.startsWith('<')) {
      const endAngle = trimmed.indexOf('>')
      if (endAngle > 1) {
        angle = true
        rawTarget = trimmed.slice(1, endAngle).trim()
        titleSuffix = trimmed.slice(endAngle + 1)
      }
    } else {
      const tm = /^(\S+)(\s+(?:"[^"]*"|'[^']*'))$/.exec(trimmed)
      if (tm) {
        rawTarget = tm[1]!
        titleSuffix = tm[2]!
      }
    }

    if (
      rawTarget &&
      !rawTarget.startsWith('#') &&
      !rawTarget.startsWith('//') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)
    ) {
      const suffixIdx = rawTarget.search(/[?#]/)
      const pathPart = suffixIdx >= 0 ? rawTarget.slice(0, suffixIdx) : rawTarget
      const suffixPart = suffixIdx >= 0 ? rawTarget.slice(suffixIdx) : ''
      const decoded = safeDecodeUriPath(pathPart).replace(/\\/g, '/')
      if (decoded && !isImageAssetPath(decoded)) {
        const isRelative = decoded.startsWith('./') || decoded.startsWith('../')
        const hasLeadingSlash = decoded.startsWith('/')
        let logical: string | null = null
        let hadMd = false
        if (isRelative) {
          const joined = fromDir ? `${fromDir}/${decoded}` : decoded
          const norm = normalizePosixNoEscape(joined)
          if (norm) {
            const stripped = stripMdLogical(norm)
            logical = stripped.logical
            hadMd = stripped.hadMd
          }
        } else {
          const normDirect = normalizePosixNoEscape(hasLeadingSlash ? decoded.slice(1) : decoded)
          if (normDirect) {
            const stripped = stripMdLogical(normDirect)
            if (rewrites.has(stripped.logical)) {
              logical = stripped.logical
              hadMd = stripped.hadMd
            } else if (!hasLeadingSlash && fromDir) {
              const normRel = normalizePosixNoEscape(`${fromDir}/${decoded}`)
              if (normRel) {
                const strippedRel = stripMdLogical(normRel)
                if (rewrites.has(strippedRel.logical)) {
                  logical = strippedRel.logical
                  hadMd = strippedRel.hadMd
                }
              }
            }
          }
        }

        if (logical) {
          const mapped = rewrites.get(logical)
          if (mapped !== undefined || (isRelative && docDirChanged)) {
            const targetLogical = mapped ?? logical
            const targetFile = hadMd && !isHtmlDocPath(targetLogical) ? `${targetLogical}.md` : targetLogical
            let nextHref: string
            if (isRelative) {
              const rel = posixPath.relative(nextDir || '.', targetFile)
              nextHref = rel.startsWith('.') ? rel : `./${rel}`
            } else {
              nextHref = hasLeadingSlash ? `/${targetFile}` : targetFile
            }
            const formatted = angle || /\s/.test(nextHref)
              ? `<${nextHref}${suffixPart}>${titleSuffix}`
              : `${nextHref}${suffixPart}${titleSuffix}`
            replaced = `[${label}](${formatted})`
          }
        }
      }
    }

    out += segment.slice(i, openBr) + replaced
    i = closeParen + 1
  }
  return out
}

/** Rewrite `[[old]]`, `[[old|alias]]`, `[[old#sec]]`, `![[old#sec]]`, unique basenames, and internal Markdown links outside fenced code & inline code spans. */
export function rewriteLinksInBody(
  body: string,
  rewrites: ReadonlyMap<string, string>,
  opts: RewriteLinksOpts = {},
): string {
  const hasWiki = body.includes('[[')
  const hasMd = body.includes('](')
  if (rewrites.size === 0 && !(opts.fromDoc && opts.nextDoc && dirOf(opts.fromDoc) !== dirOf(opts.nextDoc))) return body
  if (!hasWiki && !hasMd) return body

  const lines = body.split('\n')
  const skipVaultAtlas = opts.skipVaultAtlas ?? (opts.fromDoc === 'memory')
  let fence: { char: '`' | '~'; len: number } | null = null
  let inVaultAtlas = false
  let changed = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (skipVaultAtlas) {
      if (line.includes('<!-- vault-atlas:start -->')) { inVaultAtlas = true; continue }
      if (inVaultAtlas) {
        if (line.includes('<!-- vault-atlas:end -->')) inVaultAtlas = false
        continue
      }
    }
    if (fence !== null) {
      if (closeCodeFence(line, fence)) fence = null
      continue
    }
    const fo = openCodeFence(line)
    if (fo) { fence = fo; continue }
    if (!line.includes('[[') && !line.includes('](')) continue

    const next = mapOutsideInlineCode(line, (segment) => {
      let s = segment
      if (s.includes('[[')) {
        s = s.replace(WIKILINK_RE, (full, open: string, rawTarget: string, sec: string, alias: string, close: string) => {
          const target = rawTarget.trim()
          let mapped = rewrites.get(target)
          if (!mapped) {
            const { logical, hadMd } = stripMdLogical(target)
            if (hadMd) mapped = rewrites.get(logical)
          }
          if (!mapped && !target.includes('/') && opts.uniqueBasenames) {
            mapped = opts.uniqueBasenames.get(target)
            if (!mapped) {
              const { logical, hadMd } = stripMdLogical(target)
              if (hadMd) mapped = opts.uniqueBasenames.get(logical)
            }
          }
          if (!mapped) return full
          return `${open}${mapped}${sec}${alias}${close}`
        })
      }
      if (s.includes('](')) {
        s = rewriteMarkdownLinksInSegment(s, rewrites, opts)
      }
      return s
    })

    if (next !== line) {
      lines[i] = next
      changed = true
    }
  }
  return changed ? lines.join('\n') : body
}

export async function movePath(input: MoveInput, deps: DocDeps): Promise<MoveResult> {
  const from = input.from.trim().replace(/^\/+|\/+$/g, '')
  const to = input.to.trim().replace(/^\/+|\/+$/g, '')
  if (!isSafeDocPath(from) || !isSafeDocPath(to)) {
    return { ok: false, code: 'E_VALIDATION', message: 'invalid source or target path' }
  }
  if (from === to) {
    return { ok: false, code: 'E_VALIDATION', message: 'source and target path are identical' }
  }
  if (to.startsWith(from + '/')) {
    return { ok: false, code: 'E_MOVE_CYCLE', message: 'cannot move a path into its own subtree' }
  }

  const fromTop = from.split('/')[0] ?? ''
  const toTop = to.split('/')[0] ?? ''
  if (fromTop.toLowerCase() === 'system' || toTop.toLowerCase() === 'system') {
    return { ok: false, code: 'E_CORE_LOCKED', message: 'system documents cannot be moved' }
  }
  if (from.toLowerCase() === fromTop.toLowerCase() && CORE_ROOTS.includes(fromTop.toLowerCase())) {
    return { ok: false, code: 'E_CORE_LOCKED', message: `core root "${fromTop}" cannot be renamed or moved` }
  }
  const effectiveWriter: DocWriter = input.writer ?? (input.source === 'agent' ? { role: 'device_agent' } : { role: 'human' })
  if (input.source === 'agent' && (isSealedPath(from) || isSealedPath(to))) {
    return { ok: false, code: 'E_CORE_LOCKED', message: 'agents cannot move sealed documents' }
  }
  if (input.source === 'agent' && (agentLockOf(from) !== undefined || agentLockOf(to) !== undefined)) {
    return { ok: false, code: 'E_CORE_LOCKED', message: 'agents cannot move locked system or guide files' }
  }
  if (input.source === 'agent') {
    const fromScope = checkWriterPathPolicy(from, effectiveWriter)
    if (fromScope) return { ok: false, code: 'E_CORE_LOCKED', message: fromScope.expected }
    const toScope = checkWriterPathPolicy(to, effectiveWriter)
    if (toScope) return { ok: false, code: 'E_CORE_LOCKED', message: toScope.expected }
  }

  const now = (deps.now ?? Date.now)()
  const kind = input.kind ?? 'auto'
  const prefix = likeEscape(from) + '/%'

  interface DocMoveRow { path: string; revision: number; body: string; lang: 'zh' | 'en'; agent_access: string }
  let emitted: { path: string; revision: number; change: DocWrittenEvent['change'] }[] = []
  let removedFolders: string[] = []
  let resultFolders: string[] = []
  let revokedPaths: string[] = []

  const out = await deps.db.tx(async (c): Promise<MoveResult> => {
    // Global commit-order lock shared with commit() and revert()
    await c.query('SELECT pg_advisory_xact_lock(727003)')

    const exactDoc = kind === 'folder'
      ? undefined
      : (await c.query<DocMoveRow>('SELECT path, revision, body, lang, agent_access FROM documents WHERE path = $1', [from])).rows[0]
    const subDocs = (await c.query<DocMoveRow>(
      `SELECT path, revision, body, lang, agent_access FROM documents WHERE path LIKE $1 ESCAPE '\\' ORDER BY path COLLATE "C"`,
      [prefix],
    )).rows
    const subFolders = (await c.query<{ path: string }>(
      `SELECT path FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\' ORDER BY path COLLATE "C"`,
      [from, prefix],
    )).rows.map((r) => r.path)

    const sourceDocs: DocMoveRow[] = [...(exactDoc ? [exactDoc] : []), ...subDocs]
    if (sourceDocs.length === 0 && subFolders.length === 0) {
      return { ok: false, code: 'E_DOC_NOT_FOUND', message: `path "${from}" not found` }
    }

    const remap = (p: string): string => (p === from ? to : `${to}${p.slice(from.length)}`)
    const docMoves = sourceDocs.map((row) => ({ from: row.path, to: remap(row.path), row }))
    const folderMoves = subFolders.map((f) => ({ from: f, to: remap(f) }))

    if (input.source === 'agent') {
      // Do not leak existence of a single agent_access='none' document via 403 vs 404.
      if (docMoves.length === 1 && folderMoves.length === 0 && docMoves[0]!.from === from && (isSealedPath(docMoves[0]!.from) || docMoves[0]!.row.agent_access === 'none')) {
        return { ok: false, code: 'E_DOC_NOT_FOUND', message: `path "${from}" not found` }
      }
      for (const m of docMoves) {
        if (isGuidePath(m.from) || isGuidePath(m.to) || agentLockOf(m.from) !== undefined || agentLockOf(m.to) !== undefined) {
          return { ok: false, code: 'E_CORE_LOCKED', message: 'agents cannot move locked system or guide files' }
        }
        const mFromScope = checkWriterPathPolicy(m.from, effectiveWriter)
        if (mFromScope) return { ok: false, code: 'E_CORE_LOCKED', message: mFromScope.expected }
        const mToScope = checkWriterPathPolicy(m.to, effectiveWriter)
        if (mToScope) return { ok: false, code: 'E_CORE_LOCKED', message: mToScope.expected }
        if (isSealedPath(m.from) || isSealedPath(m.to) || m.row.agent_access === 'none') {
          return { ok: false, code: 'E_CORE_LOCKED', message: 'folder contains restricted documents that cannot be moved by an agent' }
        }
        if (m.row.agent_access !== 'open') {
          return { ok: false, code: 'E_CORE_LOCKED', message: `agent cannot move read-only document "${m.from}"` }
        }
      }
    }

    for (const m of docMoves) {
      if (isHtmlDocPath(m.from) !== isHtmlDocPath(m.to)) {
        return {
          ok: false,
          code: 'E_VALIDATION',
          message: `cannot change document format between HTML and Markdown ("${m.from}" -> "${m.to}")`,
        }
      }
      if (m.to.split('/').length > MAX_SEGMENTS) {
        return { ok: false, code: 'E_TREE_DEPTH', message: `target "${m.to}" exceeds max depth (${String(MAX_SEGMENTS)})` }
      }
    }
    for (const fm of folderMoves) {
      if (!isValidFolderPath(fm.to)) {
        return { ok: false, code: 'E_VALIDATION', message: `invalid target folder path "${fm.to}"` }
      }
      if (fm.to.split('/').length > MAX_SEGMENTS - 1) {
        return { ok: false, code: 'E_TREE_DEPTH', message: `target folder "${fm.to}" exceeds max depth` }
      }
    }

    const fromSet = new Set(docMoves.map((m) => m.from))
    const targetDocPaths = docMoves.map((m) => m.to)
    if (targetDocPaths.length > 0) {
      const clash = (await c.query<{ path: string; agent_access: string }>('SELECT path, agent_access FROM documents WHERE path = ANY($1::text[])', [targetDocPaths])).rows
        .filter((r) => !fromSet.has(r.path))
      if (clash.length > 0) {
        const hit = clash[0]!
        if (input.source === 'agent' && (isSealedPath(hit.path) || hit.agent_access === 'none')) {
          return { ok: false, code: 'E_CORE_LOCKED', message: 'target path cannot be overwritten by an agent' }
        }
        return { ok: false, code: 'E_MOVE_EXISTS', message: `target path already exists: ${hit.path}` }
      }
    }

    const rewriteMap = new Map(docMoves.map((m) => [m.from, m.to]))
    const updatedLinks: string[] = []
    let csId: string | undefined

    if (docMoves.length > 0) {
      // Load all docs for project-nesting check, unique basename computation, and vault-wide link rewriting
      const allDocs = (await c.query<DocMoveRow>(
        'SELECT path, revision, body, lang, agent_access FROM documents ORDER BY path COLLATE "C"',
      )).rows

      // Enforce 3-level sub-project nesting limit (MAX_PROJECT_NESTING = 3) on post-move project tree
      const postTypeByPath = new Map<string, string>()
      for (const d of allDocs) {
        if (fromSet.has(d.path)) continue
        postTypeByPath.set(d.path, frontmatterTypeOf(d.path, d.body))
      }
      for (const m of docMoves) {
        postTypeByPath.set(m.to, frontmatterTypeOf(m.to, m.row.body))
      }
      for (const m of docMoves) {
        if (postTypeByPath.get(m.to) === 'project' && projectNestingDepth(m.to, postTypeByPath) > MAX_PROJECT_NESTING) {
          return {
            ok: false,
            code: 'E_TREE_DEPTH',
            message: `target project "${m.to}" exceeds maximum sub-project nesting depth (${String(MAX_PROJECT_NESTING)})`,
          }
        }
      }

      // Compute unambiguous vault-wide basenames for Obsidian short-link rewriting
      const visibleDocs = input.source === 'agent'
        ? allDocs.filter((d) => !isSealedPath(d.path) && d.agent_access !== 'none')
        : allDocs
      const allPathSet = new Set(visibleDocs.map((d) => d.path))
      const baseCounts = new Map<string, number>()
      for (const d of visibleDocs) {
        const b = baseOf(d.path)
        baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1)
      }
      const uniqueBasenames = new Map<string, string>()
      for (const m of docMoves) {
        const b = baseOf(m.from)
        if (b !== m.from && baseCounts.get(b) === 1 && !allPathSet.has(b)) {
          uniqueBasenames.set(b, m.to)
        }
      }

      // Find all non-moved Markdown docs whose links reference any moved path
      const linkUpdates: { path: string; revision: number; lang: 'zh' | 'en'; prevBody: string; nextBody: string }[] = []
      for (const d of allDocs) {
        if (fromSet.has(d.path)) continue
        if (isHtmlDocPath(d.path)) continue
        if (input.source === 'agent' && (isSealedPath(d.path) || d.agent_access !== 'open')) continue
        const nextBody = rewriteLinksInBody(d.body, rewriteMap, {
          fromDoc: d.path,
          uniqueBasenames,
          skipVaultAtlas: d.path === MEMORY_PATH,
        })
        if (nextBody !== d.body) {
          linkUpdates.push({ path: d.path, revision: d.revision, lang: d.lang, prevBody: d.body, nextBody })
          updatedLinks.push(d.path)
        }
      }

      const touchedPaths = [...new Set([...docMoves.map((m) => m.from), ...docMoves.map((m) => m.to), ...updatedLinks])]
      const lastRevRows = (await c.query<{ path: string; rev: number }>(
        'SELECT path, max(revision)::bigint AS rev FROM document_revisions WHERE path = ANY($1::text[]) GROUP BY path',
        [touchedPaths],
      )).rows
      const lastRev = new Map(lastRevRows.map((r) => [r.path, r.rev]))

      csId = newId('cs')
      await c.query(
        'INSERT INTO changesets (id, session, description, source, created_at) VALUES ($1,$2,$3,$4,$5)',
        [csId, input.session, input.description ?? `move ${from} -> ${to}`, input.source, now],
      )

      // 1. Delete vacated source doc rows (paths not also written as a target in an overlapping move)
      const targetSet = new Set(targetDocPaths)
      const fromByPath = new Map(docMoves.map((m) => [m.from, m.row]))
      const emptyHash = sha256hex('')
      const vacatedMoves = docMoves.filter((m) => !targetSet.has(m.from))
      const sealedOrPrivateOrigins: string[] = []
      if (vacatedMoves.length > 0) {
        const delPrepared = vacatedMoves.map((m) => {
          const rev = Math.max(m.row.revision, lastRev.get(m.from) ?? 0) + 1
          lastRev.set(m.from, rev)
          const becomePrivate = isSealedPath(m.to) || isSealedPath(m.from) || m.row.agent_access === 'none'
          if (becomePrivate) sealedOrPrivateOrigins.push(m.from)
          const delAccess = becomePrivate ? 'none' : (m.row.agent_access ?? 'open')
          emitted.push({ path: m.from, revision: rev, change: 'delete' })
          return { path: m.from, lang: m.row.lang, rev, prevRev: m.row.revision, prevBody: m.row.body, prevAccess: m.row.agent_access ?? 'open', delAccess }
        })
        for (let off = 0; off < delPrepared.length; off += SQL_CHUNK) {
          const slice = delPrepared.slice(off, off + SQL_CHUNK)
          await c.query('DELETE FROM documents WHERE path = ANY($1::text[])', [slice.map((r) => r.path)])
          await c.query(
            `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access)
             SELECT t.path, $1, t.lang, t.rev, '', $2, t.prev_rev, 'delete', $3, $4, t.access
               FROM unnest($5::text[], $6::text[], $7::bigint[], $8::bigint[], $9::text[]) AS t(path, lang, rev, prev_rev, access)`,
            [
              input.session,
              emptyHash,
              csId,
              now,
              slice.map((r) => r.path),
              slice.map((r) => r.lang),
              slice.map((r) => r.rev),
              slice.map((r) => r.prevRev),
              slice.map((r) => r.delAccess),
            ],
          )
          await c.query(
            `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body, prev_agent_access)
             SELECT $1, t.path, t.prev_body, NULL, t.prev_access
               FROM unnest($2::text[], $3::text[], $4::text[]) AS t(path, prev_body, prev_access)`,
            [csId, slice.map((r) => r.path), slice.map((r) => r.prevBody), slice.map((r) => r.prevAccess)],
          )
        }
        if (sealedOrPrivateOrigins.length > 0) {
          // Redact all prior history/change stream rows on origins that moved into sealed/ or were agent_access='none'.
          await c.query(`UPDATE document_revisions SET agent_access = 'none' WHERE path = ANY($1::text[])`, [sealedOrPrivateOrigins])
          await c.query(`UPDATE document_changes SET agent_access = 'none' WHERE path = ANY($1::text[])`, [sealedOrPrivateOrigins])
          revokedPaths = [...sealedOrPrivateOrigins]
        }
      }

      // 2. Insert/update target doc rows in chunks (preserving HTML body, internal link rewrites, FTS strip, and sealed agent_access)
      const targetPrepared = docMoves.map((m) => {
        const nextBody = isHtmlDocPath(m.to)
          ? m.row.body
          : rewriteLinksInBody(m.row.body, rewriteMap, {
              fromDoc: m.from,
              nextDoc: m.to,
              uniqueBasenames,
              skipVaultAtlas: m.to === MEMORY_PATH,
            })
        const overwritten = fromByPath.get(m.to)
        const prevRev = Math.max(overwritten?.revision ?? 0, lastRev.get(m.to) ?? 0)
        const rev = prevRev + 1
        lastRev.set(m.to, rev)
        const hash = sha256hex(nextBody)
        const tok = ftsTokensOf(m.to, nextBody, deps.tokenize)
        const change: 'create' | 'update' = overwritten ? 'update' : 'create'
        const agentAccess = isSealedPath(m.to) ? 'none' : (m.row.agent_access ?? 'open')
        emitted.push({ path: m.to, revision: rev, change })
        return {
          path: m.to,
          lang: m.row.lang,
          rev,
          prevRev: prevRev === 0 ? null : prevRev,
          change,
          body: nextBody,
          prevBody: overwritten?.body ?? null,
          hash,
          tok,
          agentAccess,
        }
      })
      for (let off = 0; off < targetPrepared.length; off += SQL_CHUNK) {
        const slice = targetPrepared.slice(off, off + SQL_CHUNK)
        await c.query(
          `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
           SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.tok, $2, $2, t.access
             FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::text[]) AS t(path, lang, rev, body, hash, tok, access)
           ON CONFLICT (path) DO UPDATE SET session = EXCLUDED.session, lang = EXCLUDED.lang, revision = EXCLUDED.revision, body = EXCLUDED.body, body_hash = EXCLUDED.body_hash, fts_tokens = EXCLUDED.fts_tokens, updated_at = EXCLUDED.updated_at, agent_access = EXCLUDED.agent_access`,
          [
            input.session,
            now,
            slice.map((r) => r.path),
            slice.map((r) => r.lang),
            slice.map((r) => r.rev),
            slice.map((r) => r.body),
            slice.map((r) => r.hash),
            slice.map((r) => r.tok),
            slice.map((r) => r.agentAccess),
          ],
        )
        await c.query(
          `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access)
           SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.prev_rev, t.change_type, $2, $3, t.access
             FROM unnest($4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[], $10::text[], $11::text[]) AS t(path, lang, rev, body, hash, prev_rev, change_type, access)`,
          [
            input.session,
            csId,
            now,
            slice.map((r) => r.path),
            slice.map((r) => r.lang),
            slice.map((r) => r.rev),
            slice.map((r) => r.body),
            slice.map((r) => r.hash),
            slice.map((r) => r.prevRev),
            slice.map((r) => r.change),
            slice.map((r) => r.agentAccess),
          ],
        )
        await c.query(
          `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body)
           SELECT $1, t.path, t.prev_body, t.next_body
             FROM unnest($2::text[], $3::text[], $4::text[]) AS t(path, prev_body, next_body)`,
          [csId, slice.map((r) => r.path), slice.map((r) => r.prevBody), slice.map((r) => r.body)],
        )
      }

      // 2b. Maintain document_redirects without stale live-target entries or self-loops (e.g. A -> B then B -> A)
      await c.query('DELETE FROM document_redirects WHERE old_path = ANY($1::text[])', [targetDocPaths])
      await c.query(
        `UPDATE document_redirects AS r
            SET new_path = u.to_path, changeset_id = $1, created_at = $2
           FROM unnest($3::text[], $4::text[]) AS u(from_path, to_path)
          WHERE r.new_path = u.from_path AND r.old_path <> u.to_path`,
        [csId, now, docMoves.map((m) => m.from), docMoves.map((m) => m.to)],
      )
      if (vacatedMoves.length > 0) {
        await c.query(
          `INSERT INTO document_redirects (old_path, new_path, changeset_id, created_at)
           SELECT u.from_path, u.to_path, $1, $2
             FROM unnest($3::text[], $4::text[]) AS u(from_path, to_path)
           ON CONFLICT (old_path) DO UPDATE SET new_path = EXCLUDED.new_path, changeset_id = EXCLUDED.changeset_id, created_at = EXCLUDED.created_at`,
          [csId, now, vacatedMoves.map((m) => m.from), vacatedMoves.map((m) => m.to)],
        )
      }

      // 3. Apply rewritten wikilinks to referencing documents in chunks
      if (linkUpdates.length > 0) {
        const linkPrepared = linkUpdates.map((u) => {
          const prevRev = Math.max(u.revision, lastRev.get(u.path) ?? 0)
          const rev = prevRev + 1
          lastRev.set(u.path, rev)
          const hash = sha256hex(u.nextBody)
          const tok = ftsTokensOf(u.path, u.nextBody, deps.tokenize)
          emitted.push({ path: u.path, revision: rev, change: 'update' })
          return { path: u.path, lang: u.lang, rev, prevRev: u.revision, prevBody: u.prevBody, nextBody: u.nextBody, hash, tok }
        })
        for (let off = 0; off < linkPrepared.length; off += SQL_CHUNK) {
          const slice = linkPrepared.slice(off, off + SQL_CHUNK)
          await c.query(
            `UPDATE documents AS d
                SET session = $1, revision = t.rev, body = t.body, body_hash = t.hash, fts_tokens = t.tok, updated_at = $2
               FROM unnest($3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[]) AS t(path, rev, body, hash, tok)
              WHERE d.path = t.path`,
            [
              input.session,
              now,
              slice.map((r) => r.path),
              slice.map((r) => r.rev),
              slice.map((r) => r.nextBody),
              slice.map((r) => r.hash),
              slice.map((r) => r.tok),
            ],
          )
          await c.query(
            `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at)
             SELECT t.path, $1, t.lang, t.rev, t.body, t.hash, t.prev_rev, 'update', $2, $3
               FROM unnest($4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[]) AS t(path, lang, rev, body, hash, prev_rev)`,
            [
              input.session,
              csId,
              now,
              slice.map((r) => r.path),
              slice.map((r) => r.lang),
              slice.map((r) => r.rev),
              slice.map((r) => r.nextBody),
              slice.map((r) => r.hash),
              slice.map((r) => r.prevRev),
            ],
          )
          await c.query(
            `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body)
             SELECT $1, t.path, t.prev_body, t.next_body
               FROM unnest($2::text[], $3::text[], $4::text[]) AS t(path, prev_body, next_body)`,
            [csId, slice.map((r) => r.path), slice.map((r) => r.prevBody), slice.map((r) => r.nextBody)],
          )
        }
      }
    }

    // 4. Move explicit folders (and ensure target parent folders exist if folderMoves non-empty)
    if (folderMoves.length > 0) {
      removedFolders = folderMoves.map((f) => f.from)
      await c.query(`DELETE FROM document_folders WHERE path = $1 OR path LIKE $2 ESCAPE '\\'`, [from, prefix])
      const targetAncestors = [...new Set(folderMoves.flatMap((fm) => ancestorDirs(fm.to)))].sort()
      if (targetAncestors.length > 0) {
        await c.query(
          'INSERT INTO document_folders (path, created_at, updated_at, changeset_id) SELECT d, $2, $2, $3 FROM unnest($1::text[]) AS d ON CONFLICT (path) DO NOTHING',
          [targetAncestors, now, csId ?? null],
        )
      }
    }
    resultFolders = await listFolders(c)
    const visibleFolders = input.source === 'agent' ? resultFolders.filter((f) => !isSealedPath(f)) : resultFolders

    return {
      ok: true,
      ...(csId ? { changeset_id: csId } : {}),
      moved: docMoves.map((m) => ({ from: m.from, to: m.to })),
      movedFolders: folderMoves,
      updatedLinks,
      folders: visibleFolders,
    }
  })

  if (out.ok) {
    if (out.changeset_id && emitted.length > 0) {
      await emitAll(deps, input.session, input.session, out.changeset_id, emitted)
    }
    if (revokedPaths.length > 0) {
      await scrubMemoryAfterAccessRevoke(deps)
      await notifyDocAccessChanged(deps.db, revokedPaths, true)
    }
    if (out.movedFolders.length > 0 || removedFolders.length > 0) {
      await notifyFolders(deps.db, resultFolders, removedFolders)
    }
  }
  return out
}
