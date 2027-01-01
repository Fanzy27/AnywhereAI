/**
 * Pure layout sizing, safe persistence, Zotero-style author formatting, sorting,
 * and flat tree-table row projection helpers for `community.literature`.
 *
 * Kept strictly pure and DOM-optional so every invariant is unit-testable in Node SSR/test runners.
 */
import type { DedicatedPaperDoc, LiteraturePaper } from './types'

export const LIT_RIGHT_STORAGE_KEY = 'aa.lit.rightSidebarWidth'
export const LIT_LEFT_STORAGE_KEY = 'aa.lit.leftSidebarWidth'

export const LIT_RIGHT_MIN_W = 280
export const LIT_RIGHT_DEFAULT_W = 422
export const LIT_RIGHT_MAX_CAP_W = 760
export const LIT_RIGHT_MAX_VIEWPORT_RATIO = 0.58
export const LIT_MAIN_MIN_W = 300

export const LIT_LEFT_MIN_W = 168
export const LIT_LEFT_DEFAULT_W = 210
export const LIT_LEFT_MAX_W = 320

/** Below 960px (compact tablet / half-screen split), collapse the 210px folder tree into horizontal pills so center + right panes never clip. */
export const LIT_COMPACT_FOLDER_BREAKPOINT = 960

export function shouldUseCompactFolderBar(viewportWidth: number, isPhone = false): boolean {
  if (isPhone) return true
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  return vw < LIT_COMPACT_FOLDER_BREAKPOINT
}

export interface RightSidebarBoundsInput {
  /** Live width of `.lit-sheet` (center pane + resizer + right sidebar). */
  sheetWidth: number
  /** Current browser viewport width (`window.innerWidth`). */
  viewportWidth: number
}

export interface SidebarWidthRange {
  min: number
  max: number
}

/**
 * Compute dynamic `[min, max]` bounds for the Literature right sidebar so users can widen it
 * smoothly up to ~58% of the viewport or 760px while always preserving space for the main list / PDF pane
 * and shrinking gracefully without horizontal clipping on narrow split viewports.
 */
export function computeRightSidebarBounds(input: RightSidebarBoundsInput): SidebarWidthRange {
  const vw = Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 1280
  const sheetW = Number.isFinite(input.sheetWidth) && input.sheetWidth > 0
    ? input.sheetWidth
    : Math.max(LIT_RIGHT_MIN_W + LIT_MAIN_MIN_W, vw - 270)

  const tightSheet = sheetW < LIT_RIGHT_MIN_W + LIT_MAIN_MIN_W
  const effectiveMin = tightSheet
    ? Math.max(200, Math.min(LIT_RIGHT_MIN_W, Math.floor(sheetW * 0.46)))
    : LIT_RIGHT_MIN_W
  const effectiveMainMin = tightSheet
    ? Math.min(LIT_MAIN_MIN_W, Math.max(200, sheetW - effectiveMin))
    : LIT_MAIN_MIN_W

  const maxBySheet = Math.floor(sheetW - effectiveMainMin)
  const maxByViewport = Math.floor(vw * LIT_RIGHT_MAX_VIEWPORT_RATIO)
  const max = Math.max(effectiveMin, Math.min(LIT_RIGHT_MAX_CAP_W, maxByViewport, maxBySheet))
  return { min: effectiveMin, max }
}

export function clampRightSidebarWidth(value: number, input: RightSidebarBoundsInput): number {
  const { min, max } = computeRightSidebarBounds(input)
  if (!Number.isFinite(value)) return Math.min(max, Math.max(min, LIT_RIGHT_DEFAULT_W))
  return Math.round(Math.min(max, Math.max(min, value)))
}

export function computeLeftSidebarBounds(viewportWidth: number): SidebarWidthRange {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  const maxByViewport = Math.floor(vw * 0.28)
  const max = Math.max(LIT_LEFT_MIN_W, Math.min(LIT_LEFT_MAX_W, maxByViewport))
  return { min: LIT_LEFT_MIN_W, max }
}

export function clampLeftSidebarWidth(value: number, viewportWidth = 1280): number {
  const { min, max } = computeLeftSidebarBounds(viewportWidth)
  if (!Number.isFinite(value)) return Math.min(max, Math.max(min, LIT_LEFT_DEFAULT_W))
  return Math.round(Math.min(max, Math.max(min, value)))
}

/**
 * Safely read and clamp a persisted pixel width from `localStorage`.
 * Never throws in SSR, private browsing, or restricted storage environments.
 */
export function readPersistedWidth(key: string, fallback: number, min: number, max: number): number {
  const safeFallback = Math.round(Math.min(max, Math.max(min, fallback)))
  try {
    if (typeof localStorage === 'undefined') return safeFallback
    const raw = localStorage.getItem(key)
    if (raw === null) return safeFallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return safeFallback
    return Math.round(Math.min(max, Math.max(min, parsed)))
  } catch {
    return safeFallback
  }
}

export function writePersistedWidth(key: string, width: number): void {
  if (!Number.isFinite(width) || width <= 0) return
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, String(Math.round(width)))
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

/* ── Zotero-style Tree-Table Formatting, Sorting & Projection ─────────── */

export type LiteratureSortKey = 'default' | 'title' | 'authors' | 'year'
export type LiteratureSortDir = 'asc' | 'desc'

export interface LiteratureSortState {
  key: LiteratureSortKey
  dir: LiteratureSortDir
}

export const DEFAULT_LITERATURE_SORT: LiteratureSortState = {
  key: 'default',
  dir: 'asc',
}

const ORG_AUTHOR_RE = /\b(team|ai|lab|labs|group|research|institute|university|preprint|record|deepseek|openai|anthropic|google|meta|microsoft|moonshot|qwen|alibaba|bytedance)\b/i
const CJK_RE = /[\u3400-\u9fff]/
const NAME_SUFFIX_RE = /^(?:jr\.?|sr\.?|ii|iii|iv|ph\.?d\.?)$/i

function extractAuthorSurname(rawName: string): string {
  const clean = rawName.trim().replace(/\s+/g, ' ')
  if (!clean) return ''
  if (clean.includes('(') || clean.includes('-') || ORG_AUTHOR_RE.test(clean)) return clean
  if (CJK_RE.test(clean) && !clean.includes(' ')) return clean
  const tokens = clean.split(' ').filter(Boolean)
  if (tokens.length <= 1) return clean
  const last = tokens[tokens.length - 1]!
  if (NAME_SUFFIX_RE.test(last) && tokens.length >= 2) {
    return tokens[tokens.length - 2]!
  }
  return last
}

/**
 * Format an academic author string into concise Zotero Creator-column style:
 *  - 1 author / org: `DeepSeek-AI`, `Kimi Team (Moonshot AI)`, `Chojnacki`
 *  - 2 authors:      `Weir and Kessler`
 *  - 3+ / et al.:    `Zhang et al.`, `Yu et al.`
 */
export function formatCreatorDisplay(authors: string): string {
  const trimmed = authors.trim()
  if (!trimmed) return '—'

  const etAlRe = /(?:,?\s+et\s+al\.?|\s*等)\s*$/i
  const hadEtAl = etAlRe.test(trimmed)
  const stripped = trimmed.replace(etAlRe, '').trim()
  if (!stripped) return '—'

  const rawParts = stripped
    .split(/\s*(?:,|;|\band\b|&)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean)

  if (rawParts.length === 0) return '—'
  if (rawParts.length === 1) {
    const first = rawParts[0]!
    if (hadEtAl) return `${extractAuthorSurname(first)} et al.`
    return first
  }
  if (rawParts.length === 2 && !hadEtAl) {
    const a = extractAuthorSurname(rawParts[0]!)
    const b = extractAuthorSurname(rawParts[1]!)
    return `${a} and ${b}`
  }
  return `${extractAuthorSurname(rawParts[0]!)} et al.`
}

export function nextLiteratureSort(
  current: LiteratureSortState,
  column: Exclude<LiteratureSortKey, 'default'>,
): LiteratureSortState {
  if (current.key === column) {
    return { key: column, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  }
  return { key: column, dir: column === 'year' ? 'desc' : 'asc' }
}

export function sortLiteraturePapers(
  papers: readonly LiteraturePaper[],
  sort: LiteratureSortState,
): LiteraturePaper[] {
  const list = papers.slice()
  if (sort.key === 'default') return list
  const dir = sort.dir === 'asc' ? 1 : -1

  list.sort((a, b) => {
    let cmp = 0
    if (sort.key === 'title') {
      cmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
    } else if (sort.key === 'authors') {
      const ca = formatCreatorDisplay(a.authors)
      const cb = formatCreatorDisplay(b.authors)
      cmp = ca.localeCompare(cb, undefined, { sensitivity: 'base' })
      if (cmp === 0) cmp = b.year - a.year
    } else if (sort.key === 'year') {
      cmp = a.year - b.year
    }
    if (cmp !== 0) return cmp * dir
    return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
  })
  return list
}

export function paperHasPdfAttachment(paper: LiteraturePaper): boolean {
  return Boolean(paper.pdfAssetPath && paper.pdfAssetPath.trim())
}

export type LiteratureTreeRow =
  | {
      kind: 'paper'
      key: string
      paper: LiteraturePaper
      hasChildren: boolean
      hasPdf: boolean
      childDocCount: number
      isExpanded: boolean
      rowIndex: number
    }
  | {
      kind: 'note'
      key: string
      paper: LiteraturePaper
      doc: DedicatedPaperDoc
      rowIndex: number
    }
  | {
      kind: 'pdf'
      key: string
      paper: LiteraturePaper
      rowIndex: number
    }

export function paperRowKey(paperId: string): string {
  return `paper:${paperId}`
}

export function noteRowKey(docPath: string): string {
  return `note:${docPath}`
}

export function pdfRowKey(paperId: string): string {
  return `pdf:${paperId}`
}

/**
 * Project sorted/filtered papers + their linked Vault note docs + PDF attachments into a flat
 * Zotero tree-table row list with continuous `rowIndex` for alternating zebra striping and keyboard nav.
 */
export function buildLiteratureTreeRows(
  papers: readonly LiteraturePaper[],
  docsByPaper: ReadonlyMap<string, readonly DedicatedPaperDoc[]>,
  expandedPapers: Readonly<Record<string, boolean>>,
): LiteratureTreeRow[] {
  const rows: LiteratureTreeRow[] = []
  let rowIndex = 0

  for (const paper of papers) {
    const childDocs = docsByPaper.get(paper.id) ?? []
    const hasPdf = paperHasPdfAttachment(paper)
    const hasChildren = childDocs.length > 0 || hasPdf
    const isExpanded = hasChildren && Boolean(expandedPapers[paper.id])

    rows.push({
      kind: 'paper',
      key: paperRowKey(paper.id),
      paper,
      hasChildren,
      hasPdf,
      childDocCount: childDocs.length,
      isExpanded,
      rowIndex: rowIndex++,
    })

    if (isExpanded) {
      for (const doc of childDocs) {
        rows.push({
          kind: 'note',
          key: noteRowKey(doc.path),
          paper,
          doc,
          rowIndex: rowIndex++,
        })
      }
      if (hasPdf) {
        rows.push({
          kind: 'pdf',
          key: pdfRowKey(paper.id),
          paper,
          rowIndex: rowIndex++,
        })
      }
    }
  }

  return rows
}
