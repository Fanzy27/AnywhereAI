// Live (in-place) document editing, Obsidian "live preview" style, without a third-party editor.
// Own code. The document stays rendered by the existing renderer (markdown.tsx); the block (or list item) under the caret turns into
// an auto-sized textarea holding exactly that block's Markdown source, everything else stays rendered. Machine comments
// (`<!-- todo:… -->`, `<!-- event:… -->`, agent markers) are hidden from the textarea and put back on save (liveEdit.ts).
// Saving: debounced (DEBOUNCE_MS after the last keystroke, plus on blur / leaving the page) through the caller's `onSave`, which is the
// store's putDocumentBody — in live mode that is docSync's write-through to the hub. A body that changes underneath us (another
// device, an agent) is merged when the two edits touch different lines; otherwise docSync's normal conflict dialog takes over.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Bold, ChevronDown, ChevronUp, Code2, ExternalLink, Heading2, ImagePlus, Italic, Link2, List, ListTodo, Loader2, Quote, Replace, Strikethrough } from 'lucide-react'
import { AlertTriangle, Check, FileText, Plus, Search, X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { adaptShortcutText } from '../../lib/platform'
import { useStore } from '../../lib/store'
import { Button, createImeGuard, cx } from '../../ui'
import { docSync } from '../../features/live/docSync'
import { extractFilesFromDataTransfer, inferAttachmentMediaType, isImageFile } from '../../lib/api/attachments'
import { uploadDocAsset } from '../../lib/api/docAssets'
import { blockKindOf, bodyStart, isInteractiveBlockKind, MdBlocks, parseLines, type Block, type MdCtx } from './markdown'
import {
  adjustLineForActive,
  caretFromRendered,
  detectSlashTrigger,
  detectWikilinkTrigger,
  findDocumentMatches,
  indentBlockLines,
  isEmptyActiveBlock,
  isH1Line,
  isImeEnterGuard,
  joinHidden,
  merge3,
  newIssues,
  relocate,
  remapTails,
  replaceAllDocumentMatches,
  replaceDocumentMatch,
  splitHidden,
  splitListItem,
  stripBlockPrefix,
  stripEmptyCreated,
  toggleTaskLine,
} from './liveEdit'
import { BLOCK_INSERT_PRESETS, filterSlashPresets, wrapMarkdownSelection, type BlockInsertPreset, type InlineFormatKind } from './liveFormat'
import { createDocUndoStack, type CaretRange } from './liveHistory'
import { validate, type Issue } from './validate'

import { isConcreteTargetPath, type DocIssue } from '../../lib/api/docBackend'
export { isConcreteTargetPath }

/**
 * Resolve localized title & detail copy for a non-blocking server commit warning (`W_SHARD_PATH`,
 * `W_MISSING_SUMMARY`, `W_DOC_TOO_LONG`, `W_RAW_INTERNAL_REF`). Pure helper for LiveDoc & tests.
 */
export function resolveDocWarningCopy(
  warning: DocIssue,
  t: (key: string, params?: Record<string, string | number>) => string,
): { title: string; detail?: string } {
  if (warning.code === 'W_SHARD_PATH') {
    return {
      title: t('docs.shard.warningTitle'),
      detail: warning.fix || warning.expected || t('docs.shard.warningDetail'),
    }
  }
  const titleKey = `docs.warn.${warning.code}.title`
  const detailKey = `docs.warn.${warning.code}.detail`
  const locTitle = t(titleKey, warning.params)
  const locDetail = t(detailKey, warning.params)
  if (locTitle !== titleKey) {
    return {
      title: locTitle,
      ...(locDetail !== detailKey ? { detail: locDetail } : (warning.fix ? { detail: warning.fix } : {})),
    }
  }
  return {
    title: warning.fix || warning.expected || warning.code,
  }
}

export const DEBOUNCE_MS = 800
/** Block kinds whose lines may carry machine comments that the textarea hides. Code/mermaid/math/details are shown verbatim. */
const HIDES = new Set(['p', 'li', 'list', 'quote', 'callout', 'table', 'image', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const RAW_SOURCE_KINDS = new Set(['code', 'query', 'mermaid', 'math', 'details', 'atlas', 'html-embed', 'pdf-embed', 'csv-embed', 'media-embed'])

/**
 * Pure click-decoupling predicate for LiveDoc: decides whether a pointer click on a block should
 * enter raw Markdown editing (`true`) or be consumed by interactive multimodal reading (`false`).
 */
export function shouldEnterBlockEdit(blockKind: string, explicitEditTrigger: boolean): boolean {
  if (explicitEditTrigger) return true
  return !isInteractiveBlockKind(blockKind)
}
const DRAG_SELECT_THRESHOLD_PX = 4

export interface LiveDocStatusInfo {
  shown: string
  text: string
  tone: 'ok' | 'busy' | 'warn'
  onAction?: () => void
}

export interface LiveDocHandle {
  insertImages: (files: File[]) => Promise<void>
  scrollToLine: (line1Based: number, highlightQuery?: string) => void
  openFind: (withReplace?: boolean) => void
  undo: () => boolean
  redo: () => boolean
}

export interface WikilinkDocCandidate {
  path: string
  title: string
  crumb?: string
  type?: string
}

export interface ActiveEdges {
  hasBefore: boolean
  before: string
  hasAfter: boolean
  after: string
}

export function computeActiveEdges(ls: readonly string[], from: number, len: number): ActiveEdges {
  return {
    hasBefore: from > 0,
    before: from > 0 ? ls.slice(0, from).join('\n') : '',
    hasAfter: from + len < ls.length,
    after: from + len < ls.length ? ls.slice(from + len).join('\n') : '',
  }
}

/**
 * Pure state transition for toggling a rendered todo checkbox while an inline block editor may be open.
 * Translates frozen rendered line coordinates (`post` lines shifted by `active.len - active.origLen`),
 * flips the exact task line, and recomputes `activeEdges` + `origLen` so subsequent typing never
 * reverts the checkbox toggle and `post` never duplicates active textarea lines.
 */
export function applyLiveToggleTask(
  draft: string,
  renderedLine: number,
  active: { from: number; len: number; origLen: number } | null,
): { changed: false } | { changed: true; nextDraft: string; targetLine: number; nextEdges: ActiveEdges | null; nextOrigLen: number | null } {
  const targetLine = adjustLineForActive(renderedLine, active)
  const ls = draft.split('\n')
  const cur = ls[targetLine]
  if (cur === undefined) return { changed: false }
  const hasCr = cur.endsWith('\r')
  const clean = hasCr ? cur.slice(0, -1) : cur
  const next = toggleTaskLine(clean)
  if (next === clean) return { changed: false }
  ls[targetLine] = hasCr ? next + '\r' : next
  return {
    changed: true,
    nextDraft: ls.join('\n'),
    targetLine,
    nextEdges: active ? computeActiveEdges(ls, active.from, active.len) : null,
    nextOrigLen: active ? active.len : null,
  }
}

interface Active {
  from: number
  /** number of source lines the textarea currently covers */
  len: number
  /** original line count in the frozen `draft` snapshot when this block was opened */
  origLen: number
  /** visible text per line (what the textarea shows) */
  lines: string[]
  /** hidden machine tail per visible line */
  tails: string[]
  kind: string
  /** lines this editor inserted (a new paragraph / list item, plus blank separators): taken back out if left empty */
  created?: { at: number; n: number }
}
interface Unit { from: number; to: number; kind: string }
type Status = 'saved' | 'pending' | 'invalid' | 'conflict'

/** An editor left with no content (an empty line, or a list marker with nothing after it). */
const isEmpty = (a: Active): boolean => isEmptyActiveBlock(a)

const unitsOf = (blocks: Block[]): Unit[] => blocks.flatMap((b) => b.k === 'list'
  ? b.items.map((it) => ({ from: it.line, to: it.line, kind: 'li' }))
  : [{ from: b.from, to: b.to, kind: blockKindOf(b) }])

/** Visible text from the start of `root` to the point (x, y), or null when the browser can't tell. */
function renderedBefore(root: HTMLElement, x: number, y: number): string | null {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null; caretRangeFromPoint?: (x: number, y: number) => Range | null }
  let node: Node | null = null, offset = 0
  const pos = d.caretPositionFromPoint?.(x, y)
  if (pos) { node = pos.offsetNode; offset = pos.offset }
  else { const r = d.caretRangeFromPoint?.(x, y); if (r) { node = r.startContainer; offset = r.startOffset } }
  if (!node || !root.contains(node)) return null
  const range = document.createRange()
  range.setStart(root, 0)
  try { range.setEnd(node, offset) } catch { return null }
  return range.toString()
}

/** Measure a character offset's (left, top, lineHeight) inside a textarea using a mirror div (handles soft wraps). */
function caretCoords(ta: HTMLTextAreaElement, offset = ta.selectionStart): { left: number; top: number; lineHeight: number } {
  const cs = getComputedStyle(ta)
  const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 15) * 1.5
  const m = document.createElement('div')
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'boxSizing', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize'] as const) m.style[p] = cs[p]
  m.style.position = 'absolute'; m.style.visibility = 'hidden'; m.style.left = '-9999px'; m.style.top = '0'
  m.style.width = ta.clientWidth + 'px'; m.style.whiteSpace = 'pre-wrap'
  const clamped = Math.max(0, Math.min(offset, ta.value.length))
  m.textContent = ta.value.slice(0, clamped)
  const mark = document.createElement('span'); mark.textContent = '\u200b'; m.appendChild(mark)
  document.body.appendChild(m)
  const left = mark.offsetLeft
  const top = mark.offsetTop
  m.remove()
  return { left, top, lineHeight: lh }
}

/** Caret's top offset inside a textarea, measured with a mirror element (handles soft wraps). */
function caretTop(ta: HTMLTextAreaElement): number {
  return caretCoords(ta, ta.selectionStart).top
}

export interface LiveDocProps {
  path: string
  /** the stored body (store / hub) */
  body: string
  ctx: MdCtx
  onSave: (next: string) => void
  readOnly?: boolean
  /** whole-document source textarea instead of live preview (same autosave) */
  source?: boolean
  /** live mode: conflicts go through docSync */
  live?: boolean
  /** Newly created document: auto-focus and select the H1 title text on mount. */
  autoFocusTitle?: boolean
  /** Fired once an H1 title block finishes editing (blur / Enter / Escape) so newly created untitled docs can auto-rename. */
  onTitleCommit?: (title: string) => void
  /** 1-click shard move handler invoked when W_SHARD_PATH provides a concrete target path. */
  onMoveExpected?: (targetPath: string) => Promise<void> | void
  /** Optional element rendered immediately below the leading H1 title (e.g. collapsible Properties drawer). */
  afterH1?: ReactNode
  /** Unobtrusive in-place template bar shown below H1 while the body below H1 is empty. */
  templateBar?: ReactNode
  /** Keep-alive page visibility: flushes pending debounced edits when leaving the Docs tab. */
  pageActive?: boolean
  /** Mirror live save status to parent toolbar (hides floating inline badge when `hideInlineStatus` is true). */
  onStatusChange?: (info: LiveDocStatusInfo | null) => void
  hideInlineStatus?: boolean
  /** Candidate documents for `[[` wikilink autocomplete inside the block editor. */
  wikilinkDocs?: WikilinkDocCandidate[]
  /** Optional 1-based target line to scroll to and flash (e.g. from Cmd+K or sidebar search `?line=N`). */
  targetLine?: number
  /** Optional matched query associated with `targetLine`. */
  targetQuery?: string
  /** Monotonic trigger key so jumping to the same line twice still re-scrolls and flashes. */
  targetNonce?: number
  /** Optional callback to open image file picker from the touch block-insert toolbar. */
  onPickImage?: () => void
}

function imageAltFromFile(file: File): string {
  const raw = (file.name || '').replace(/\.[^.\/\\]+$/, '').replace(/[\[\]|]/g, ' ').trim()
  return raw || 'image'
}

export const LiveDoc = forwardRef<LiveDocHandle, LiveDocProps>(function LiveDoc({
  path, body, ctx, onSave, readOnly, source, live, autoFocusTitle, onTitleCommit, onMoveExpected, afterH1, templateBar, pageActive = true, onStatusChange, hideInlineStatus, wikilinkDocs, targetLine, targetQuery, targetNonce, onPickImage,
}, ref) {
  const t = useT()
  const { toast } = useStore()
  const [draft, setDraftState] = useState(body)
  const [active, setActive] = useState<Active | null>(null)
  const [status, setStatus] = useState<Status>('saved')
  const [issues, setIssues] = useState<Issue[]>([])
  const [movingWarning, setMovingWarning] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)
  const [imgDragOver, setImgDragOver] = useState(false)
  const [kb, setKb] = useState(0)
  const [hasSelection, setHasSelection] = useState(false)
  const [formatBarPos, setFormatBarPos] = useState<{ left: number; top: number } | null>(null)
  const [blockMenu, setBlockMenu] = useState<{ toLine: number; x: number; y: number } | null>(null)
  // Slash (`/`) & Wikilink (`[[`) inline autocomplete popover state
  const [slashState, setSlashState] = useState<{ start: number; end: number; query: string; x: number; y: number; idx: number } | null>(null)
  const [wikiState, setWikiState] = useState<{ start: number; end: number; query: string; x: number; y: number; idx: number } | null>(null)
  // In-document Find & Replace bar (`Cmd+F` / `Cmd+H`)
  const [findOpen, setFindOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [replaceValue, setReplaceValue] = useState('')
  const [findCase, setFindCase] = useState(false)
  const [findIdx, setFindIdx] = useState(0)

  const draftRef = useRef(body)
  /** the last body known to be in the store — what our pending edit is relative to */
  const baseRef = useRef(body)
  const activeRef = useRef<Active | null>(null)
  /** frozen text slices before/after the active block so typing doesn't split/re-parse the entire doc on every keystroke */
  const activeEdgesRef = useRef<{ hasBefore: boolean; before: string; hasAfter: boolean; after: string } | null>(null)
  const undoStackRef = useRef(createDocUndoStack(body))
  const undoPathRef = useRef(path)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const caretReq = useRef<CaretRange | null>(null)
  const didAutoFocus = useRef(false)
  const mountedRef = useRef(true)
  const crlfRef = useRef(body.includes('\r\n'))
  const composingRef = useRef(false)
  const lastCompEndRef = useRef(0)
  const pendingCompFlushRef = useRef(false)
  const heldConflictRef = useRef(false)
  const pointerDownRef = useRef<{ x: number; y: number; el: HTMLElement | null; isEnd: boolean; explicitEdit: boolean } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const findImeRef = useRef(createImeGuard())
  const pathRef = useRef(path); pathRef.current = path
  const onSaveRef = useRef(onSave); onSaveRef.current = onSave
  const onTitleCommitRef = useRef(onTitleCommit); onTitleCommitRef.current = onTitleCommit
  const sync = useSyncExternalStore(docSync.subscribe, () => docSync.state)
  const conflict = live && !!sync.conflicts?.some((c) => c.path === path)
  const inUnsyncedConflicts = live && sync.unsyncedConflicts.includes(path)
  const unsynced = live && sync.unsynced.includes(path)
  const warnings = live ? (sync.warnings[path] ?? []) : []
  /** a write that did not reach the hub and is not retrying (failed, or a conflict set aside with "handle later") */
  const stuck = unsynced && !conflict && (status === 'saved' || (status === 'conflict' && heldConflictRef.current)) && !docSync.inFlight(path)

  // Reset undo stack if the component is reused for a genuinely different document path (not an H1 rename).
  if (undoPathRef.current !== path) {
    undoPathRef.current = path
    if (body !== draftRef.current) {
      undoStackRef.current.reset(body)
    }
  }

  const setDraft = useCallback((next: string) => { draftRef.current = next; setDraftState(next) }, [])
  const setAct = useCallback((a: Active | null) => { activeRef.current = a; setActive(a) }, [])
  const captureActiveEdges = useCallback((ls: readonly string[], from: number, len: number) => {
    activeEdgesRef.current = computeActiveEdges(ls, from, len)
  }, [])

  const recordUndo = useCallback((opts: { forceNew?: boolean; coalesceKey?: string | null; activeFrom?: number | null; kind?: string; caret?: CaretRange | null } = {}) => {
    const a = activeRef.current
    const ta = taRef.current
    const caret = opts.caret !== undefined
      ? opts.caret
      : (ta && a ? (ta.selectionStart === ta.selectionEnd ? ta.selectionStart : { start: ta.selectionStart, end: ta.selectionEnd }) : null)
    undoStackRef.current.record(
      {
        body: draftRef.current,
        activeFrom: opts.activeFrom !== undefined ? opts.activeFrom : (a?.from ?? null),
        kind: opts.kind ?? a?.kind,
        caret,
      },
      { forceNew: opts.forceNew, coalesceKey: opts.coalesceKey },
    )
  }, [])

  /* ---------- saving ---------- */
  const flush = useCallback((force = false) => {
    if (timer.current) { clearTimeout(timer.current); timer.current = undefined }
    if (!force && composingRef.current) {
      pendingCompFlushRef.current = true
      return
    }
    pendingCompFlushRef.current = false
    const next = stripEmptyCreated(draftRef.current, activeRef.current)
    const holdingConflict = Boolean(live && (docSync.hasConflict(pathRef.current) || heldConflictRef.current))
    if (next === baseRef.current) {
      if (holdingConflict) { setStatus('conflict'); return }
      setStatus('saved'); setIssues([]); return
    }
    if (holdingConflict) {
      baseRef.current = next
      docSync.updateHeldDraft(pathRef.current, next)
      setStatus('conflict')
      return
    }
    const found = newIssues(validate(next), validate(baseRef.current))
    if (found.length) { setIssues(found); setStatus('invalid'); return }
    setIssues([])
    baseRef.current = next
    onSaveRef.current(next)
    setStatus('saved')
  }, [live])
  const schedule = useCallback(() => {
    setStatus('pending')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => flush(false), DEBOUNCE_MS)
  }, [flush])
  const change = useCallback((next: string, immediate = false, undoOpts?: { forceNew?: boolean; coalesceKey?: string | null; skipUndo?: boolean }) => {
    setDraft(next)
    if (!undoOpts?.skipUndo) {
      recordUndo({ forceNew: undoOpts?.forceNew ?? true, coalesceKey: undoOpts?.coalesceKey ?? null })
    }
    if (immediate) flush(true); else schedule()
  }, [setDraft, recordUndo, flush, schedule])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // leaving the document (route change, tab hidden, page closed) saves what was typed
  useEffect(() => {
    const forceFlush = () => flush(true)
    const hide = () => { if (document.visibilityState === 'hidden') flush(true) }
    window.addEventListener('pagehide', forceFlush); document.addEventListener('visibilitychange', hide)
    return () => { window.removeEventListener('pagehide', forceFlush); document.removeEventListener('visibilitychange', hide); flush(true) }
  }, [flush])
  // keep-alive page switch away from Docs flushes pending debounced edits immediately
  const prevPageActive = useRef(pageActive)
  useEffect(() => {
    if (prevPageActive.current && !pageActive) flush(true)
    prevPageActive.current = pageActive
  }, [pageActive, flush])
  // the conflict was genuinely resolved (not merely dismissed with "Handle later"): clear hold and retry pending edits
  useEffect(() => {
    if (!conflict && !inUnsyncedConflicts) {
      heldConflictRef.current = false
      if (status === 'conflict') schedule()
    }
  }, [conflict, inUnsyncedConflicts, status, schedule])

  /* ---------- the body changed underneath us (another device, an agent, a checkbox elsewhere) ---------- */
  useLayoutEffect(() => {
    if (body.includes('\r\n')) crlfRef.current = true
    if (body === baseRef.current || body === draftRef.current) { baseRef.current = body; return }
    const mine = draftRef.current
    const prevBase = baseRef.current
    const merged = mine === prevBase ? body : merge3(prevBase, mine, body)
    if (merged === null) {
      // both sides changed the same lines: keep what is on screen, let the person decide in the conflict dialog
      baseRef.current = mine
      if (timer.current) { clearTimeout(timer.current); timer.current = undefined }
      if (live) { heldConflictRef.current = true; docSync.holdConflict(path, mine, body, { baseBody: prevBase }); setStatus('conflict') } else { onSaveRef.current(mine); setStatus('saved') }
      return
    }
    baseRef.current = body
    const a = activeRef.current
    if (a) {
      const oldLines = mine.split('\n').slice(a.from, a.from + a.len)
      const mergedLines = merged.split('\n')
      const at = relocate(mergedLines, oldLines, a.from)
      if (at < 0) {
        activeEdgesRef.current = null
        setAct(null)
      } else {
        captureActiveEdges(mergedLines, at, a.len)
        if (at !== a.from || a.origLen !== a.len) setAct({ ...a, from: at, origLen: a.len })
      }
    }
    setDraft(merged)
    undoStackRef.current.syncExternal(merged, activeRef.current?.from ?? null, null)
    if (merged !== body) schedule(); else setStatus('saved')
  }, [body, live, path, setAct, setDraft, schedule, captureActiveEdges])

  /* ---------- structure ---------- */
  const lines = useMemo(() => draft.split('\n'), [draft])
  const start = useMemo(() => bodyStart(draft), [draft])
  const activeFrom = active?.from ?? null
  const activeOrigEnd = active ? active.from + active.origLen : null
  const pre = useMemo(() => parseLines(lines, start, activeFrom ?? Infinity), [lines, start, activeFrom])
  const post = useMemo(() => (activeOrigEnd !== null ? parseLines(lines, activeOrigEnd, Infinity) : []), [lines, activeOrigEnd])
  const units = useMemo(() => [...unitsOf(pre), ...unitsOf(post)], [pre, post])
  const bodyEmptyBelowH1 = useMemo(() => {
    let seenH1 = false
    for (let i = start; i < lines.length; i++) {
      const l = lines[i]!.trim()
      if (!l) continue
      if (!seenH1 && isH1Line(l)) { seenH1 = true; continue }
      return false
    }
    return true
  }, [lines, start])

  /** Start editing source lines [from, to]. `caret`: offset into the visible text, or range, or 'end'. */
  const open = useCallback((from: number, to: number, kind: string, caret: CaretRange | 'end' = 'end', created?: Active['created']) => {
    const ls = draftRef.current.split('\n')
    const clampedFrom = Math.max(0, Math.min(from, ls.length - 1))
    const clampedTo = Math.max(clampedFrom, Math.min(to, ls.length - 1))
    const src = ls.slice(clampedFrom, clampedTo + 1)
    const hide = HIDES.has(kind)
    const parts = src.map((rawLine) => {
      const l = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      return hide ? splitHidden(l) : { text: l, tail: '' }
    })
    const visible = parts.map((p) => p.text)
    const text = visible.join('\n')
    if (caret === 'end') caretReq.current = text.length
    else if (typeof caret === 'number') caretReq.current = Math.max(0, Math.min(caret, text.length))
    else caretReq.current = { start: Math.max(0, Math.min(caret.start, text.length)), end: Math.max(0, Math.min(caret.end, text.length)) }
    captureActiveEdges(ls, clampedFrom, src.length)
    setSlashState(null)
    setWikiState(null)
    setAct({ from: clampedFrom, len: src.length, origLen: src.length, lines: visible, tails: parts.map((p) => p.tail), kind, created })
    undoStackRef.current.updateCursor(clampedFrom, caretReq.current, kind)
  }, [setAct, captureActiveEdges])

  /** Stop editing. An editor this component inserted and that was left empty takes its lines back. Returns the line shift it caused. */
  const close = useCallback((): { at: number; shift: number } => {
    setHasSelection(false)
    setFormatBarPos(null)
    setSlashState(null)
    setWikiState(null)
    const a = activeRef.current
    if (!a) return { at: 0, shift: 0 }
    activeEdgesRef.current = null
    setAct(null)
    if (a.created && isEmpty(a)) {
      const ls = draftRef.current.split('\n')
      const n = a.created.n + a.len - 1
      ls.splice(a.created.at, n)
      change(ls.join('\n'), false, { skipUndo: true })
      undoStackRef.current.updateCursor(null, null)
      return { at: a.created.at, shift: -a.created.n }
    }
    setDraft(draftRef.current)
    flush(true)
    if (a.kind === 'h1') {
      const committed = (a.lines[0] ?? '').replace(/^#\s*/, '').trim()
      if (committed) onTitleCommitRef.current?.(committed)
    }
    return { at: a.from, shift: a.len - a.origLen }
  }, [setAct, setDraft, change, flush])

  // Keep active block editor clean when toggling between live preview and source mode.
  const prevSource = useRef(source)
  useEffect(() => {
    if (prevSource.current === source) return
    prevSource.current = source
    if (source) {
      if (activeRef.current) close()
      else flush(true)
    } else {
      flush(true)
    }
  }, [source, close, flush])

  /** Apply a document-level Undo/Redo snapshot cleanly, restoring active block & caret when applicable. */
  const applySnapshot = useCallback((snap: { body: string; activeFrom: number | null; kind?: string; caret: CaretRange | null }) => {
    setHasSelection(false)
    setFormatBarPos(null)
    setSlashState(null)
    setWikiState(null)
    activeEdgesRef.current = null
    setAct(null)
    setDraft(snap.body)
    schedule()
    if (!source && snap.activeFrom !== null) {
      const ls = snap.body.split('\n')
      const bStart = bodyStart(snap.body)
      const parsed = unitsOf(parseLines(ls, bStart, Infinity))
      const u = parsed.find((x) => snap.activeFrom! >= x.from && snap.activeFrom! <= x.to)
      if (u) {
        open(u.from, u.to, u.kind, snap.caret ?? 'end')
      }
    }
  }, [setAct, setDraft, schedule, source, open])

  const performUndo = useCallback((): boolean => {
    if (readOnly) return false
    const snap = undoStackRef.current.undo()
    if (!snap) return false
    applySnapshot(snap)
    return true
  }, [readOnly, applySnapshot])

  const performRedo = useCallback((): boolean => {
    if (readOnly) return false
    const snap = undoStackRef.current.redo()
    if (!snap) return false
    applySnapshot(snap)
    return true
  }, [readOnly, applySnapshot])

  /** Replace the active editor's visible text (O(active block); leaves `pre`/`post` frozen until close). */
  const edit = useCallback((value: string, caret?: CaretRange, opts?: { forceUndo?: boolean; skipUndo?: boolean }) => {
    const a = activeRef.current
    if (!a) return
    const next = value.replace(/\r\n?/g, '\n').split('\n')
    const tails = remapTails(a.lines, a.tails, next)
    const rawJoined = next.map((l, i) => joinHidden(l, tails[i]))
    const edges = activeEdgesRef.current
    const useCr = crlfRef.current
    if (edges) {
      const joined = useCr
        ? rawJoined.map((l, idx) => (idx < rawJoined.length - 1 || edges.hasAfter ? l + '\r' : l))
        : rawJoined
      const parts: string[] = []
      if (edges.hasBefore) parts.push(edges.before)
      parts.push(...joined)
      if (edges.hasAfter) parts.push(edges.after)
      draftRef.current = parts.join('\n')
    } else {
      const ls = draftRef.current.split('\n')
      const hasAfter = a.from + a.len < ls.length
      const joined = useCr
        ? rawJoined.map((l, idx) => (idx < rawJoined.length - 1 || hasAfter ? l + '\r' : l))
        : rawJoined
      ls.splice(a.from, a.len, ...joined)
      draftRef.current = ls.join('\n')
    }
    if (caret !== undefined) caretReq.current = caret
    const nextAct: Active = { ...a, len: rawJoined.length, lines: next, tails }
    setAct(nextAct)
    if (!opts?.skipUndo) {
      const ta = taRef.current
      const c = caret !== undefined ? caret : (ta ? ta.selectionStart : null)
      recordUndo({
        forceNew: opts?.forceUndo,
        coalesceKey: `block:${a.from}`,
        activeFrom: a.from,
        kind: a.kind,
        caret: c,
      })
    }
    schedule()
  }, [setAct, recordUndo, schedule])

  /** Open a new block after line `after`, separated by blank lines so it stays its own block. */
  const openNewAfter = useCallback((after: number, text = '', caret?: number, kind = 'p') => {
    const ls = draftRef.current.split('\n')
    const at = after + 1
    const add: string[] = []
    if (at > 0 && ls[at - 1]?.trim()) add.push('')
    const line = at + add.length
    const textLines = text.split('\n')
    add.push(...textLines)
    if (ls[at]?.trim()) add.push('')
    ls.splice(at, 0, ...add)
    setDraft(ls.join('\n'))
    if (text) {
      recordUndo({ forceNew: true, activeFrom: line, kind, caret: caret ?? 0 })
      schedule()
    }
    open(line, line + textLines.length - 1, kind, caret ?? 0, { at, n: add.length })
  }, [setDraft, recordUndo, schedule, open])

  /* ---------- scroll-to-line & hit flash (`?line=N`, Find bar) ---------- */
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const scrollToLine = useCallback((line1Based: number, _highlightQuery?: string) => {
    const target0 = Math.max(0, Math.floor(line1Based) - 1)
    if (source) {
      const ta = taRef.current
      if (!ta) return
      const ls = draftRef.current.split('\n')
      let offset = 0
      for (let i = 0; i < Math.min(target0, ls.length); i++) offset += ls[i]!.length + 1
      const lineLen = ls[target0]?.length ?? 0
      ta.focus()
      ta.setSelectionRange(offset, offset + lineLen)
      const coords = caretCoords(ta, offset)
      const sc = rootRef.current?.closest('.docs-center') as HTMLElement | null
      if (sc) sc.scrollTop = Math.max(0, ta.offsetTop + coords.top - sc.clientHeight * 0.35)
      return
    }
    const root = rootRef.current
    if (!root) return
    const candidates = Array.from(root.querySelectorAll<HTMLElement>('[data-from][data-to]'))
    let best: HTMLElement | null = null
    let bestSpan = Infinity
    for (const el of candidates) {
      const from = Number(el.dataset.from)
      const to = Number(el.dataset.to)
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue
      if (target0 >= from && target0 <= to) {
        const span = to - from
        if (span <= bestSpan) {
          best = el
          bestSpan = span
        }
      }
    }
    if (!best && candidates.length > 0) {
      let nearestDist = Infinity
      for (const el of candidates) {
        const from = Number(el.dataset.from)
        if (!Number.isFinite(from)) continue
        const dist = Math.abs(from - target0)
        if (dist < nearestDist) {
          nearestDist = dist
          best = el
        }
      }
    }
    if (!best) return
    best.scrollIntoView({ behavior: 'smooth', block: 'center' })
    root.querySelectorAll('.is-hit-flash').forEach((n) => n.classList.remove('is-hit-flash'))
    best.classList.add('is-hit-flash')
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    flashTimerRef.current = setTimeout(() => { best?.classList.remove('is-hit-flash') }, 1800)
  }, [source])

  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current) }, [])

  // Trigger scrollToLine when parent supplies a `?line=N` target (including after doc mount/switch).
  useEffect(() => {
    if (!targetLine || targetLine < 1) return
    const raf = requestAnimationFrame(() => {
      scrollToLine(targetLine, targetQuery)
    })
    return () => cancelAnimationFrame(raf)
  }, [targetLine, targetQuery, targetNonce, path, scrollToLine])

  /* ---------- focus, caret, size, keyboard ---------- */
  const ensureVisible = useCallback(() => {
    const ta = taRef.current
    const sc = rootRef.current?.closest('.docs-center') as HTMLElement | null
    if (!ta || !sc) return
    const vv = window.visualViewport
    const box = sc.getBoundingClientRect()
    const top = box.top + 8
    const bottom = Math.min(box.bottom, vv ? vv.offsetTop + vv.height : window.innerHeight) - 16
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 24
    const y = ta.getBoundingClientRect().top + caretTop(ta)
    if (y + lh > bottom) sc.scrollTop += y + lh - bottom
    else if (y < top) sc.scrollTop -= top - y
  }, [])
  const autosize = useCallback(() => {
    const ta = taRef.current
    if (!ta) return
    const sc = rootRef.current?.closest('.docs-center') as HTMLElement | null
    const keep = sc?.scrollTop
    ta.style.height = '0px'
    ta.style.height = ta.scrollHeight + 'px'
    if (sc && keep !== undefined) sc.scrollTop = keep
  }, [])
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    autosize()
    if (caretReq.current !== null) {
      const c = caretReq.current; caretReq.current = null
      if (document.activeElement !== ta) ta.focus({ preventScroll: true })
      if (typeof c === 'number') ta.setSelectionRange(c, c)
      else ta.setSelectionRange(c.start, c.end)
      ensureVisible()
    }
  }, [active, source ? draft : null, autosize, ensureVisible])
  // Newly created blank doc: auto-focus the H1 line and select the placeholder title so typing immediately names the document.
  useEffect(() => {
    if (!autoFocusTitle || readOnly || source || didAutoFocus.current) return
    didAutoFocus.current = true
    const ls = draftRef.current.split('\n')
    let h1Line = -1
    for (let i = start; i < ls.length; i++) {
      if (/^#\s+/.test(ls[i]!)) { h1Line = i; break }
      if (ls[i]!.trim()) break
    }
    if (h1Line >= 0) {
      const line = ls[h1Line]!
      const prefixLen = (/^#\s+/.exec(line)?.[0].length) ?? 2
      const hidden = splitHidden(line)
      caretReq.current = { start: prefixLen, end: hidden.text.length }
      captureActiveEdges(ls, h1Line, 1)
      setAct({ from: h1Line, len: 1, origLen: 1, lines: [hidden.text], tails: [hidden.tail], kind: 'h1' })
    }
  }, [autoFocusTitle, readOnly, source, start, setAct, captureActiveEdges])
  // iOS: the keyboard shrinks the visual viewport, not the layout. Pad the end of the document by the keyboard height and keep the
  // caret line above it.
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv || !active) { setKb(0); return }
    const onResize = () => { setKb(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))); requestAnimationFrame(ensureVisible) }
    onResize()
    vv.addEventListener('resize', onResize); vv.addEventListener('scroll', onResize)
    return () => { vv.removeEventListener('resize', onResize); vv.removeEventListener('scroll', onResize) }
  }, [active !== null, ensureVisible]) // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- image upload (paste, drag & drop, toolbar insert) ---------- */
  const insertImages = useCallback(async (rawFiles: File[]) => {
    if (readOnly) return
    const images = rawFiles.filter((f) => {
      if (!isImageFile(f)) return false
      return inferAttachmentMediaType(f) !== 'image/svg+xml'
    })
    if (images.length === 0) return

    setUploadingCount((c) => c + images.length)
    const mdLines: string[] = []
    try {
      for (const file of images) {
        try {
          const uploaded = await uploadDocAsset(file, { docPath: path })
          mdLines.push(`![${imageAltFromFile(file)}](${uploaded.path})`)
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          toast(t('docs.img.uploadFailed', { reason }), { tone: 'danger' })
        }
      }
    } finally {
      if (mountedRef.current) setUploadingCount((c) => Math.max(0, c - images.length))
    }
    if (!mountedRef.current || mdLines.length === 0) return

    const snippet = mdLines.join('\n\n')
    if (source) {
      const ta = taRef.current
      const cur = draftRef.current
      const s = ta ? ta.selectionStart : cur.length
      const en = ta ? ta.selectionEnd : cur.length
      const prefix = s > 0 && !cur.slice(0, s).endsWith('\n') ? '\n\n' : ''
      const suffix = en < cur.length && !cur.slice(en).startsWith('\n') ? '\n\n' : ''
      const next = cur.slice(0, s) + prefix + snippet + suffix + cur.slice(en)
      caretReq.current = s + prefix.length + snippet.length
      change(next, true, { forceNew: true })
      return
    }

    const a = activeRef.current
    if (a) {
      const ta = taRef.current
      const val = a.lines.join('\n')
      const s = ta ? ta.selectionStart : val.length
      const en = ta ? ta.selectionEnd : val.length
      const prefix = s > 0 && !val.slice(0, s).endsWith('\n') ? '\n\n' : ''
      const suffix = en < val.length && !val.slice(en).startsWith('\n') ? '\n\n' : ''
      const nextVal = val.slice(0, s) + prefix + snippet + suffix + val.slice(en)
      edit(nextVal, s + prefix.length + snippet.length, { forceUndo: true })
      close()
      return
    }

    const cur = draftRef.current
    const sep = !cur || cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n'
    change(`${cur}${sep}${snippet}\n`, true, { forceNew: true })
  }, [readOnly, path, source, toast, t, change, edit, close])

  /* ---------- Find & Replace (`Cmd+F` / `Cmd+H`) ---------- */
  const findMatches = useMemo(
    () => (findOpen && findQuery ? findDocumentMatches(draft, findQuery, { caseSensitive: findCase }) : []),
    [findOpen, findQuery, findCase, draft],
  )
  const safeFindIdx = findMatches.length > 0 ? ((findIdx % findMatches.length) + findMatches.length) % findMatches.length : 0

  const openFind = useCallback((withReplace = false) => {
    const selText = typeof window !== 'undefined' ? (window.getSelection()?.toString() ?? '').trim() : ''
    const ta = taRef.current
    const taSel = ta && ta.selectionStart !== ta.selectionEnd ? ta.value.slice(ta.selectionStart, ta.selectionEnd).trim() : ''
    const seed = (taSel || selText).split('\n')[0] ?? ''
    if (seed && seed.length <= 80) setFindQuery(seed)
    setFindOpen(true)
    if (withReplace && !readOnly) setReplaceOpen(true)
    requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [readOnly])

  const stepFind = useCallback((dir: 1 | -1) => {
    if (findMatches.length === 0) return
    const nextIdx = (safeFindIdx + dir + findMatches.length) % findMatches.length
    setFindIdx(nextIdx)
    const match = findMatches[nextIdx]
    if (match) scrollToLine(match.line + 1, findQuery)
  }, [findMatches, safeFindIdx, scrollToLine, findQuery])

  useEffect(() => {
    if (!findOpen || !findQuery || findMatches.length === 0) return
    const m = findMatches[Math.min(findIdx, findMatches.length - 1)]
    if (m) scrollToLine(m.line + 1, findQuery)
  }, [findOpen, findQuery, findCase]) // eslint-disable-line react-hooks/exhaustive-deps

  const applyReplaceCurrent = useCallback(() => {
    if (readOnly || findMatches.length === 0) return
    const match = findMatches[safeFindIdx]
    if (!match) return
    if (activeRef.current) close()
    const next = replaceDocumentMatch(draftRef.current, match, replaceValue)
    change(next, true, { forceNew: true })
  }, [readOnly, findMatches, safeFindIdx, close, replaceValue, change])

  const applyReplaceAll = useCallback(() => {
    if (readOnly || !findQuery) return
    if (activeRef.current) close()
    const { nextBody, count } = replaceAllDocumentMatches(draftRef.current, findQuery, replaceValue, { caseSensitive: findCase })
    if (count === 0) return
    change(nextBody, true, { forceNew: true })
    toast(t('docs.find.replaced', { n: count }), { tone: 'ok' })
  }, [readOnly, findQuery, close, replaceValue, findCase, change, toast, t])

  // Global document-level shortcuts when Docs page is active: Cmd+Z / Cmd+Shift+Z (cross-block undo/redo) & Cmd+F / Cmd+H (Find & Replace).
  useEffect(() => {
    if (!pageActive) return
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey) return
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      if (document.querySelector('.modal, .sheet, .docs-qs-dialog')) return
      const target = e.target as HTMLElement | null
      const inOwnTa = Boolean(target && taRef.current && target === taRef.current)
      const inOtherInput = Boolean(target && !inOwnTa && target.closest('input, textarea, select, [contenteditable="true"]'))
      const k = e.key.toLowerCase()

      if (k === 'f' && !e.shiftKey) {
        if (inOtherInput && target !== findInputRef.current) return
        e.preventDefault()
        openFind(false)
        return
      }
      if (k === 'h' && !e.shiftKey && !readOnly) {
        if (inOtherInput && target !== findInputRef.current) return
        e.preventDefault()
        openFind(true)
        return
      }
      if (!readOnly && !source && !inOwnTa && !inOtherInput && !composingRef.current) {
        if (k === 'z' && !e.shiftKey) {
          if (undoStackRef.current.canUndo()) {
            e.preventDefault()
            performUndo()
          }
          return
        }
        if ((k === 'z' && e.shiftKey) || (k === 'y' && e.ctrlKey && !e.metaKey)) {
          if (undoStackRef.current.canRedo()) {
            e.preventDefault()
            performRedo()
          }
        }
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [pageActive, readOnly, source, openFind, performUndo, performRedo])

  useImperativeHandle(ref, () => ({
    insertImages,
    scrollToLine,
    openFind,
    undo: performUndo,
    redo: performRedo,
  }), [insertImages, scrollToLine, openFind, performUndo, performRedo])

  const onPasteImages = useCallback((e: ReactClipboardEvent<HTMLElement>) => {
    if (readOnly) return
    const files = extractFilesFromDataTransfer(e.clipboardData).filter((f) => isImageFile(f) && inferAttachmentMediaType(f) !== 'image/svg+xml')
    if (files.length === 0) return
    e.preventDefault()
    void insertImages(files)
  }, [readOnly, insertImages])

  const onDragOverImages = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (readOnly) return
    if (!Array.from(e.dataTransfer.types ?? []).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!imgDragOver) setImgDragOver(true)
  }, [readOnly, imgDragOver])

  const onDragLeaveImages = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setImgDragOver(false)
  }, [])

  const onDropImages = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    setImgDragOver(false)
    if (readOnly) return
    const files = extractFilesFromDataTransfer(e.dataTransfer).filter((f) => isImageFile(f) && inferAttachmentMediaType(f) !== 'image/svg+xml')
    if (files.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    void insertImages(files)
  }, [readOnly, insertImages])

  /* ---------- pointer: click enters edit, drag-select (>4px) preserves reading selection for copy ---------- */
  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly || e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('textarea, .docs-findbar')) return
    const explicitEdit = Boolean(target.closest('[data-edit-block]'))
    // links, wikilinks, checkboxes, image lightbox button, agent popover: act on click unless [data-edit-block] was pressed
    if (!explicitEdit && target.closest('button, a, input, select, summary, audio, video, iframe, [role="checkbox"], .docs-abpop')) {
      if (activeRef.current && !target.closest('input, select, summary, audio, video, iframe')) e.preventDefault()
      return
    }
    const el = target.closest<HTMLElement>('[data-from]')
    if (el && rootRef.current?.contains(el)) {
      const kind = el.dataset.kind ?? 'p'
      const isInteractive = el.dataset.interactiveBlock === '1' || Boolean(target.closest('[data-interactive-block="1"]'))
      if (!shouldEnterBlockEdit(kind, explicitEdit) || (isInteractive && !explicitEdit)) {
        // Multimodal/interactive blocks consume clicks for reading interaction; only the top-right `✎` enters raw editing.
        return
      }
      if (explicitEdit) e.preventDefault()
      pointerDownRef.current = { x: e.clientX, y: e.clientY, el, isEnd: false, explicitEdit }
      return
    }
    if (target.closest('[data-end]')) {
      e.preventDefault()
      pointerDownRef.current = { x: e.clientX, y: e.clientY, el: null, isEnd: true, explicitEdit: false }
    }
  }

  const onMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    const down = pointerDownRef.current
    pointerDownRef.current = null
    if (!down || readOnly || e.button !== 0) return

    const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y)
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    const hasDragSelection = Boolean(sel && !sel.isCollapsed && sel.toString().length > 0)

    if (!down.explicitEdit && (dist > DRAG_SELECT_THRESHOLD_PX || hasDragSelection)) {
      // User drag-selected text in reading mode: keep selection intact so Cmd+C works seamlessly.
      if (activeRef.current) close()
      return
    }

    if (down.el && rootRef.current?.contains(down.el)) {
      const from = Number(down.el.dataset.from), to = Number(down.el.dataset.to), kind = down.el.dataset.kind ?? 'p'
      const rendered = down.explicitEdit ? null : renderedBefore(down.el, e.clientX, e.clientY)
      const { at, shift } = close()
      const f = from >= at ? from + shift : from, tt = to >= at ? to + shift : to
      const src = draftRef.current.split('\n').slice(f, tt + 1)
      const visible = src.map((l) => (HIDES.has(kind) ? splitHidden(l).text : l)).join('\n')
      open(f, tt, kind, rendered === null ? 'end' : caretFromRendered(visible, rendered))
      return
    }

    if (down.isEnd) {
      const a = activeRef.current
      if (a?.created && isEmpty(a)) return
      close()
      const ls = draftRef.current.split('\n')
      let last = ls.length - 1
      while (last >= start && !ls[last]!.trim()) last--
      openNewAfter(Math.max(last, start - 1))
    }
  }

  useEffect(() => {
    const clearDown = () => { pointerDownRef.current = null }
    window.addEventListener('mouseup', clearDown)
    return () => window.removeEventListener('mouseup', clearDown)
  }, [])

  const toggleTask = useCallback((line: number) => {
    const a = activeRef.current
    const res = applyLiveToggleTask(draftRef.current, line, a)
    if (!res.changed) return
    if (a) {
      captureActiveEdges(res.nextDraft.split('\n'), a.from, a.len)
      if (res.nextOrigLen !== null && a.origLen !== res.nextOrigLen) setAct({ ...a, origLen: res.nextOrigLen })
    }
    change(res.nextDraft, true, { forceNew: true })
  }, [change, captureActiveEdges, setAct])

  /* ---------- floating format bar positioning & inline slash/wikilink triggers ---------- */
  const syncSelectionState = useCallback(() => {
    const ta = taRef.current
    const a = activeRef.current
    if (!ta || !a || composingRef.current) {
      setHasSelection(false)
      setFormatBarPos(null)
      return
    }
    const selStart = ta.selectionStart
    const selEnd = ta.selectionEnd
    const hasSel = selStart !== selEnd
    setHasSelection(hasSel)

    if (hasSel && !RAW_SOURCE_KINDS.has(a.kind)) {
      const startC = caretCoords(ta, selStart)
      const endC = caretCoords(ta, selEnd)
      const barW = 246
      const barH = 34
      const midX = startC.top === endC.top ? (startC.left + endC.left) / 2 : startC.left + 40
      const clampedLeft = Math.max(0, Math.min(midX - barW / 2, Math.max(0, ta.clientWidth - barW)))
      const sc = rootRef.current?.closest('.docs-center') as HTMLElement | null
      const taRect = ta.getBoundingClientRect()
      const scTop = sc ? sc.getBoundingClientRect().top : 0
      const roomAbove = taRect.top + startC.top - scTop
      const top = roomAbove < barH + 12 ? endC.top + endC.lineHeight + 7 : startC.top - barH - 7
      setFormatBarPos({ left: Math.round(clampedLeft), top: Math.round(top) })
    } else {
      setFormatBarPos(null)
    }

    if (hasSel || RAW_SOURCE_KINDS.has(a.kind)) {
      setSlashState(null)
      setWikiState(null)
      return
    }

    const wiki = detectWikilinkTrigger(ta.value, selStart)
    if (wiki) {
      const c = caretCoords(ta, wiki.start)
      const rect = ta.getBoundingClientRect()
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      const popW = 264
      const popH = 260
      const x = Math.max(8, Math.min(rect.left + c.left, vw - popW - 8))
      const rawY = rect.top + c.top + c.lineHeight + 4
      const y = rawY + popH > vh ? Math.max(8, rect.top + c.top - popH - 4) : rawY
      setSlashState(null)
      setWikiState((prev) => ({ ...wiki, x, y, idx: prev && prev.query === wiki.query ? prev.idx : 0 }))
      return
    }
    setWikiState(null)

    if (a.kind !== 'table') {
      const slash = detectSlashTrigger(ta.value, selStart)
      if (slash) {
        const c = caretCoords(ta, slash.start)
        const rect = ta.getBoundingClientRect()
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
        const vh = typeof window !== 'undefined' ? window.innerHeight : 800
        const popW = 224
        const popH = 280
        const x = Math.max(8, Math.min(rect.left + c.left, vw - popW - 8))
        const rawY = rect.top + c.top + c.lineHeight + 4
        const y = rawY + popH > vh ? Math.max(8, rect.top + c.top - popH - 4) : rawY
        setSlashState((prev) => ({ ...slash, x, y, idx: prev && prev.query === slash.query ? prev.idx : 0 }))
        return
      }
    }
    setSlashState(null)
  }, [])

  const slashPresets = useMemo(
    () => (slashState ? filterSlashPresets(slashState.query, (p) => t(p.labelKey)) : []),
    [slashState, t],
  )

  const wikiCandidates = useMemo(() => {
    if (!wikiState) return []
    const q = wikiState.query.trim().toLowerCase()
    const pool = wikilinkDocs ?? []
    const scored: { doc: WikilinkDocCandidate; score: number }[] = []
    for (const d of pool) {
      if (d.path === path) continue
      const title = d.title.toLowerCase()
      const p = d.path.toLowerCase()
      if (!q) {
        scored.push({ doc: d, score: 1 })
        continue
      }
      if (title === q) scored.push({ doc: d, score: 100 })
      else if (title.startsWith(q)) scored.push({ doc: d, score: 80 })
      else if (title.includes(q)) scored.push({ doc: d, score: 60 })
      else if (p.includes(q)) scored.push({ doc: d, score: 40 })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, 8).map((x) => x.doc)
  }, [wikiState, wikilinkDocs, path])

  const applySlashPreset = useCallback((preset: BlockInsertPreset) => {
    const st = slashState
    const a = activeRef.current
    const ta = taRef.current
    setSlashState(null)
    if (!st || !a || !ta) return
    const before = ta.value.slice(0, st.start)
    const after = ta.value.slice(st.end)
    if (!before.trim() && !after.trim()) {
      // Replacing an otherwise empty block directly converts it into the chosen preset block.
      edit(preset.text, preset.caret, { forceUndo: true })
      if (activeRef.current) setAct({ ...activeRef.current, kind: preset.kind })
      return
    }
    // Otherwise trim the `/query` from current block and open the preset as a new block below.
    const cleaned = (before + after).replace(/\s+$/, '')
    edit(cleaned, cleaned.length, { forceUndo: true })
    const curLen = activeRef.current?.len ?? a.len
    openNewAfter(a.from + curLen - 1, preset.text, preset.caret, preset.kind)
  }, [slashState, edit, setAct, openNewAfter])

  const applyWikilink = useCallback((target: string) => {
    const st = wikiState
    const ta = taRef.current
    setWikiState(null)
    if (!st || !ta) return
    const before = ta.value.slice(0, st.start)
    const after = ta.value.slice(st.end)
    const alreadyClosed = after.startsWith(']]')
    const insert = alreadyClosed ? `[[${target}` : `[[${target}]]`
    const nextCaret = st.start + insert.length + (alreadyClosed ? 2 : 0)
    edit(before + insert + after, nextCaret, { forceUndo: true })
  }, [wikiState, edit])

  const applyInlineFormat = useCallback((kind: InlineFormatKind) => {
    const ta = taRef.current
    const a = activeRef.current
    if (!ta || !a) return
    const res = wrapMarkdownSelection(ta.value, ta.selectionStart, ta.selectionEnd, kind)
    edit(res.nextValue, { start: res.nextStart, end: res.nextEnd }, { forceUndo: true })
    setHasSelection(res.nextStart !== res.nextEnd)
  }, [edit])

  /* ---------- keyboard inside the block editor ---------- */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const a = activeRef.current
    const ta = e.currentTarget
    if (!a) return
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flush(true); return }
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key.toLowerCase()
      if (k === 'z' && !e.shiftKey && !composingRef.current) {
        if (undoStackRef.current.canUndo()) {
          e.preventDefault()
          e.stopPropagation()
          performUndo()
          return
        }
      }
      if (((k === 'z' && e.shiftKey) || (k === 'y' && e.ctrlKey && !e.metaKey)) && !composingRef.current) {
        if (undoStackRef.current.canRedo()) {
          e.preventDefault()
          e.stopPropagation()
          performRedo()
          return
        }
      }
      if (!RAW_SOURCE_KINDS.has(a.kind)) {
        if (k === 'b' || k === 'i' || k === 'e') {
          e.preventDefault()
          applyInlineFormat(k === 'b' ? 'bold' : k === 'i' ? 'italic' : 'code')
          return
        }
        if (k === 'x' && e.shiftKey) {
          e.preventDefault()
          applyInlineFormat('strike')
          return
        }
        if (k === 'k' && e.shiftKey) {
          e.preventDefault()
          applyInlineFormat('link')
          return
        }
      }
    }

    if (composingRef.current || isImeEnterGuard({ key: e.key, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, lastCompEndRef.current)) return

    // Inline `/` slash menu keyboard handling
    if (slashState && slashPresets.length > 0) {
      if (e.key === 'Escape') { e.preventDefault(); setSlashState(null); return }
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashState((s) => (s ? { ...s, idx: (s.idx + 1) % slashPresets.length } : null)); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashState((s) => (s ? { ...s, idx: (s.idx - 1 + slashPresets.length) % slashPresets.length } : null)); return }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const picked = slashPresets[Math.min(slashState.idx, slashPresets.length - 1)]
        if (picked) applySlashPreset(picked)
        return
      }
    } else if (slashState && e.key === 'Escape') {
      e.preventDefault()
      setSlashState(null)
      return
    }

    // Inline `[[` wikilink autocomplete keyboard handling
    const wikiQueryTrim = wikiState?.query.trim() ?? ''
    const wikiShowCreate = Boolean(wikiState && wikiQueryTrim && !wikiCandidates.some((d) => d.title.toLowerCase() === wikiQueryTrim.toLowerCase() || d.path.toLowerCase() === wikiQueryTrim.toLowerCase()))
    const wikiTotal = wikiCandidates.length + (wikiShowCreate ? 1 : 0)
    if (wikiState && wikiTotal > 0) {
      if (e.key === 'Escape') { e.preventDefault(); setWikiState(null); return }
      if (e.key === 'ArrowDown') { e.preventDefault(); setWikiState((s) => (s ? { ...s, idx: (s.idx + 1) % wikiTotal } : null)); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setWikiState((s) => (s ? { ...s, idx: (s.idx - 1 + wikiTotal) % wikiTotal } : null)); return }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const idx = Math.min(wikiState.idx, wikiTotal - 1)
        if (idx < wikiCandidates.length) {
          applyWikilink(wikiCandidates[idx]!.path)
        } else if (wikiShowCreate) {
          applyWikilink(wikiQueryTrim)
        }
        return
      }
    } else if (wikiState && e.key === 'Escape') {
      e.preventDefault()
      setWikiState(null)
      return
    }

    if (e.key === 'Escape') { e.preventDefault(); setHasSelection(false); close(); ta.blur(); return }

    // Tab / Shift+Tab indents or outdents list items and code/mermaid/details blocks instead of stealing focus
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey && (a.kind === 'li' || a.kind === 'list' || a.kind === 'code' || a.kind === 'mermaid' || a.kind === 'details')) {
      const indented = indentBlockLines(ta.value, ta.selectionStart, ta.selectionEnd, e.shiftKey, a.kind)
      if (indented) {
        e.preventDefault()
        edit(indented.nextValue, { start: indented.nextStart, end: indented.nextEnd }, { forceUndo: true })
        return
      }
    }

    const v = ta.value, s = ta.selectionStart, en = ta.selectionEnd
    const collapsed = s === en
    const prevUnit = () => [...units].reverse().find((u) => u.to < a.from)
    const nextUnit = () => units.find((u) => u.from >= a.from + a.origLen)
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && collapsed) {
      if (a.kind === 'li' && a.len === 1) {
        e.preventDefault()
        const r = splitListItem(v, s)
        if ('end' in r) {
          activeRef.current = { ...activeRef.current!, tails: [''] }
          edit(r.end, r.end.length, { forceUndo: true })
          setAct({ ...activeRef.current!, kind: 'p', tails: [''] })
          return
        }
        if ('above' in r) {
          const ls = draftRef.current.split('\n')
          ls.splice(a.from, 0, r.above)
          setAct(null); setDraft(ls.join('\n'))
          recordUndo({ forceNew: true, activeFrom: a.from, kind: 'li', caret: r.above.length })
          open(a.from, a.from, 'li', r.above.length, { at: a.from, n: 1 })
          return
        }
        edit(r.current, undefined, { skipUndo: true })
        const ls = draftRef.current.split('\n')
        const at = a.from + 1
        ls.splice(at, 0, r.next)
        setDraft(ls.join('\n'))
        recordUndo({ forceNew: true, activeFrom: at, kind: 'li', caret: r.nextCaret })
        schedule()
        open(at, at, 'li', r.nextCaret, { at, n: 1 })
        return
      }
      if (/^h[1-6]$/.test(a.kind)) {
        e.preventDefault()
        const rest = v.slice(s)
        const head = v.slice(0, s).replace(/\s+$/, '')
        edit(head, undefined, { forceUndo: true })
        if (a.kind === 'h1') {
          flush(true)
          const committed = head.replace(/^#\s*/, '').trim()
          if (committed) onTitleCommitRef.current?.(committed)
        }
        const curLen = activeRef.current?.len ?? a.len
        openNewAfter(a.from + curLen - 1, rest.replace(/^\s+/, ''))
        return
      }
      if (a.kind === 'p') {
        e.preventDefault()
        const head = v.slice(0, s).replace(/\s+$/, '')
        const rest = v.slice(s).replace(/^\s+/, '')
        edit(head, undefined, { forceUndo: true })
        if (activeRef.current?.created) {
          setAct({ ...activeRef.current, created: undefined })
        }
        const curLen = activeRef.current?.len ?? a.len
        openNewAfter(a.from + curLen - 1, rest, 0, 'p')
        return
      }
    }
    const edge = (which: 'first' | 'last') => {
      const cs = getComputedStyle(ta), lh = parseFloat(cs.lineHeight) || 24, y = caretTop(ta)
      return which === 'first' ? y < parseFloat(cs.paddingTop) + lh * 0.5 : y + lh * 1.5 > ta.scrollHeight - parseFloat(cs.paddingBottom)
    }
    if (e.key === 'ArrowUp' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && collapsed && edge('first')) {
      const u = prevUnit(); if (!u) return
      e.preventDefault(); const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 'end'); return
    }
    if (e.key === 'ArrowDown' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && collapsed && edge('last')) {
      const u = nextUnit(); if (!u) return
      e.preventDefault(); const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 0); return
    }
    if (e.key === 'Backspace' && !e.metaKey && !e.ctrlKey && !e.altKey && collapsed && s === 0) {
      if (v === '') {
        const u = prevUnit(); if (!u) return
        e.preventDefault()
        if (a.created) { const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 'end'); return }
        const ls = draftRef.current.split('\n')
        let from = a.from, n = a.len
        while (from > u.to + 1 && ls[from - 1] === '') { from--; n++ }
        ls.splice(from, n)
        setAct(null)
        change(ls.join('\n'), false, { forceNew: true })
        open(u.from, u.to, u.kind, 'end')
        return
      }
      // Non-empty block at caret 0: first strip Markdown prefix (`## `, `> `, `- [ ] `, `- `), else merge plain paragraph into previous block.
      if (a.kind !== 'p' && !RAW_SOURCE_KINDS.has(a.kind) && a.kind !== 'table' && a.len === 1) {
        const stripped = stripBlockPrefix(v)
        if (stripped) {
          e.preventDefault()
          if (a.kind === 'li') activeRef.current = { ...activeRef.current!, tails: [''] }
          edit(stripped.stripped, 0, { forceUndo: true })
          setAct({ ...activeRef.current!, kind: 'p', ...(a.kind === 'li' ? { tails: [''] } : {}) })
          return
        }
      }
      if (a.kind === 'p') {
        const u = prevUnit()
        if (u && (u.kind === 'p' || u.kind === 'li' || u.kind === 'quote' || /^h[1-6]$/.test(u.kind))) {
          e.preventDefault()
          const ls = draftRef.current.split('\n')
          const prevRaw = ls[u.to] ?? ''
          const prevHasCr = prevRaw.endsWith('\r')
          const prevClean = prevHasCr ? prevRaw.slice(0, -1) : prevRaw
          const prevParts = HIDES.has(u.kind) ? splitHidden(prevClean) : { text: prevClean, tail: '' }
          const curFirst = a.lines[0] ?? ''
          const curRest = a.lines.slice(1)
          const joinOffset = prevParts.text.length
          const mergedPrevLine = joinHidden(prevParts.text + curFirst, prevParts.tail)
          ls[u.to] = prevHasCr ? mergedPrevLine + '\r' : mergedPrevLine
          let delFrom = a.from
          let delLen = a.len
          while (delFrom > u.to + 1 && ls[delFrom - 1] === '') { delFrom--; delLen++ }
          ls.splice(delFrom, delLen, ...curRest)
          const newEnd = u.to + curRest.length
          activeEdgesRef.current = null
          setAct(null)
          setDraft(ls.join('\n'))
          recordUndo({ forceNew: true, activeFrom: u.from, kind: u.kind, caret: joinOffset })
          schedule()
          // Compute caret offset within full merged unit `u`
          const prevVisBeforeLast = ls.slice(u.from, u.to).map((l) => (HIDES.has(u.kind) ? splitHidden(l.replace(/\r$/, '')).text : l.replace(/\r$/, ''))).join('\n')
          const caretInMerged = (prevVisBeforeLast ? prevVisBeforeLast.length + 1 : 0) + joinOffset
          open(u.from, newEnd, u.kind, caretInMerged)
        }
      }
    }
  }

  const openBlockMenuAt = useCallback((toLine: number, anchorEl: HTMLElement) => {
    const rect = anchorEl.getBoundingClientRect()
    const menuW = 212
    const menuH = 290
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const x = Math.max(8, Math.min(rect.left, vw - menuW - 8))
    const y = rect.bottom + menuH > vh ? Math.max(8, rect.top - menuH - 4) : rect.bottom + 4
    setBlockMenu({ toLine, x, y })
  }, [])

  const insertPresetBlock = useCallback((preset: BlockInsertPreset) => {
    const target = blockMenu
    setBlockMenu(null)
    if (!target) return
    const { at, shift } = close()
    const adj = target.toLine >= at ? target.toLine + shift : target.toLine
    openNewAfter(adj, preset.text, preset.caret, preset.kind)
  }, [blockMenu, close, openNewAfter])

  useEffect(() => {
    if (!blockMenu) return
    const dismiss = () => setBlockMenu(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setBlockMenu(null) }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', dismiss, true)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [blockMenu])

  const onBlur = () => {
    // window switches keep focus on the textarea; only a real move elsewhere closes the editor
    setTimeout(() => {
      if (pointerDownRef.current) return
      if (taRef.current && document.activeElement !== taRef.current) {
        setHasSelection(false)
        close()
      }
    }, 0)
  }

  const onCompositionStart = () => { composingRef.current = true }
  const onCompositionEnd = () => {
    composingRef.current = false
    lastCompEndRef.current = Date.now()
    if (pendingCompFlushRef.current) {
      pendingCompFlushRef.current = false
      schedule()
    }
    syncSelectionState()
  }

  /* ---------- render ---------- */
  const shown: string = uploadingCount > 0 ? 'uploading' : status === 'invalid' ? 'invalid' : conflict ? 'conflict' : stuck ? 'unsynced' : status === 'conflict' ? 'conflict' : status === 'pending' ? 'pending' : unsynced ? 'syncing' : 'saved'
  const statusText = shown === 'uploading'
    ? t('docs.img.uploading')
    : shown === 'invalid'
      ? t('docs.live.invalid', { n: issues.length })
      : t(`docs.live.${shown}`)
  const statusTone: 'ok' | 'busy' | 'warn' = shown === 'invalid' || shown === 'conflict' || shown === 'unsynced' ? 'warn' : shown === 'uploading' || shown === 'pending' || shown === 'syncing' ? 'busy' : 'ok'
  const statusIcon = statusTone === 'warn' ? <AlertTriangle size={12} aria-hidden /> : statusTone === 'busy' ? <Loader2 size={12} className="spin" aria-hidden /> : <Check size={12} aria-hidden />
  const canOpenConflictAction = shown === 'unsynced' || shown === 'conflict'
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange
  useEffect(() => {
    const cb = onStatusChangeRef.current
    if (!cb) return
    if (readOnly) { cb(null); return }
    cb({
      shown,
      text: statusText,
      tone: statusTone,
      ...(canOpenConflictAction ? { onAction: () => { void docSync.reopenConflicts() } } : {}),
    })
  }, [readOnly, shown, statusText, statusTone, canOpenConflictAction])
  useEffect(() => () => { onStatusChangeRef.current?.(null) }, [])
  const statusEl = !readOnly && !hideInlineStatus && (canOpenConflictAction
    ? <button type="button" className="docs-live-status is-warn is-clickable" data-status={shown} title={t('docs.live.conflictHint')} onClick={() => { void docSync.reopenConflicts() }}>{statusIcon}<span>{statusText}</span></button>
    : <div className={cx('docs-live-status', `is-${statusTone}`)} role="status" aria-live="polite" data-status={shown}>{statusIcon}<span>{statusText}</span></div>)

  const findBarEl = findOpen && (
    <div className="docs-findbar" role="region" aria-label={t('docs.find.label')} data-testid="docs-find-bar">
      <div className="docs-findbar-row">
        {!readOnly && (
          <button
            type="button"
            className={cx('docs-find-btn', replaceOpen && 'is-on')}
            aria-label={t('docs.find.toggleReplace')}
            title={t('docs.find.toggleReplace')}
            onClick={() => setReplaceOpen((v) => !v)}
          >
            <Replace size={13} aria-hidden />
          </button>
        )}
        <div className="docs-find-inp-wrap">
          <Search size={13} className="docs-find-ic" aria-hidden />
          <input
            ref={findInputRef}
            type="text"
            className="docs-find-inp"
            value={findQuery}
            placeholder={t('docs.find.placeholder')}
            aria-label={t('docs.find.placeholder')}
            onChange={(e) => { setFindQuery(e.target.value); setFindIdx(0) }}
            onCompositionStart={(e) => findImeRef.current.onCompositionStart(e.currentTarget)}
            onCompositionEnd={() => findImeRef.current.onCompositionEnd()}
            onKeyDown={(e) => {
              if (findImeRef.current.shouldIgnore(e)) return
              if (e.key === 'Escape') { e.preventDefault(); setFindOpen(false); return }
              if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1) }
            }}
          />
          <span className="docs-find-count" aria-live="polite">
            {findQuery ? (findMatches.length > 0 ? `${safeFindIdx + 1}/${findMatches.length}` : t('docs.find.noMatches')) : ''}
          </span>
        </div>
        <button
          type="button"
          className={cx('docs-find-btn', findCase && 'is-on')}
          aria-pressed={findCase}
          title={t('docs.find.caseSensitive')}
          onClick={() => setFindCase((c) => !c)}
        >
          Aa
        </button>
        <button type="button" className="docs-find-btn" disabled={findMatches.length === 0} title={t('docs.find.prev')} aria-label={t('docs.find.prev')} onClick={() => stepFind(-1)}>
          <ChevronUp size={14} aria-hidden />
        </button>
        <button type="button" className="docs-find-btn" disabled={findMatches.length === 0} title={t('docs.find.next')} aria-label={t('docs.find.next')} onClick={() => stepFind(1)}>
          <ChevronDown size={14} aria-hidden />
        </button>
        <button type="button" className="docs-find-btn" title={t('common.close')} aria-label={t('common.close')} onClick={() => setFindOpen(false)}>
          <X size={14} aria-hidden />
        </button>
      </div>
      {replaceOpen && !readOnly && (
        <div className="docs-findbar-row is-replace">
          <input
            type="text"
            className="docs-find-inp is-repl"
            value={replaceValue}
            placeholder={t('docs.find.replacePlaceholder')}
            aria-label={t('docs.find.replacePlaceholder')}
            onChange={(e) => setReplaceValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); setFindOpen(false) }
              else if (e.key === 'Enter') { e.preventDefault(); applyReplaceCurrent() }
            }}
          />
          <button type="button" className="docs-find-act" disabled={findMatches.length === 0} onClick={applyReplaceCurrent}>
            {t('docs.find.replace')}
          </button>
          <button type="button" className="docs-find-act" disabled={findMatches.length === 0} onClick={applyReplaceAll}>
            {t('docs.find.replaceAll')}
          </button>
        </div>
      )}
    </div>
  )

  const issueList = status === 'invalid' && issues.length > 0 && (
    <ol className="docs-live-issues" aria-label={t('docs.err.head', { n: issues.length })}>
      {issues.map((i, k) => (
        <li key={k}>
          <button type="button" className="docs-issue" onClick={() => {
            const ln = i.line - 1
            const u = units.find((x) => ln >= x.from && ln <= x.to) ?? (activeRef.current && ln >= activeRef.current.from && ln < activeRef.current.from + activeRef.current.len ? null : undefined)
            if (u) { const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 'end') } else taRef.current?.focus()
          }}>
            <span className="docs-issue-top"><span className="docs-ecode">{i.code}</span><span className="docs-eline">{t('docs.line', { n: i.line })}</span></span>
            <span className="docs-emsg">{t(`docs.err.${i.code}.msg`, i.params)}</span>
            <span className="docs-efix"><b>{t('docs.err.fix')}</b> {t(`docs.err.${i.code}.fix`, i.params)}</span>
          </button>
        </li>
      ))}
    </ol>
  )
  const warningBanner = warnings.length > 0 && (() => {
    const first = warnings[0]!
    const rawExpected = typeof first.params?.expected === 'string' ? first.params.expected : first.expected
    const target = first.code === 'W_SHARD_PATH' && isConcreteTargetPath(rawExpected, path)
      ? rawExpected.trim().replace(/^\/+|\/+$/g, '')
      : null
    const { title, detail } = resolveDocWarningCopy(first, t)
    const extraCount = warnings.length - 1
    return (
      <div className="docs-shard-banner" role="status" aria-live="polite" data-testid="shard-warning-banner" data-warning-code={first.code}>
        <AlertTriangle size={15} className="docs-shard-banner-ic" aria-hidden />
        <div className="docs-shard-banner-body">
          <strong>{title}</strong>
          {detail && detail !== title && <span>{detail}</span>}
          {extraCount > 0 && <span className="faint">{t('docs.warn.moreCount', { n: extraCount })}</span>}
        </div>
        {target && !readOnly && onMoveExpected && (
          <Button
            size="sm"
            variant="secondary"
            disabled={movingWarning}
            onClick={() => {
              setMovingWarning(true)
              void Promise.resolve(onMoveExpected(target)).finally(() => setMovingWarning(false))
            }}
          >
            {movingWarning ? t('docs.shard.moving') : t('docs.shard.moveAction', { path: target })}
          </Button>
        )}
        <button
          type="button"
          className="docs-shard-banner-x"
          aria-label={t('common.close')}
          onClick={() => docSync.dismissWarning(path)}
        >
          <X size={14} aria-hidden />
        </button>
      </div>
    )
  })()

  const touchInsertPreset = useCallback((kind: 'h2' | 'bullet' | 'todo' | 'wikilink' | 'code' | 'quote') => {
    if (readOnly) return
    const a = activeRef.current
    const ta = taRef.current
    if (kind === 'wikilink') {
      if (a && ta) {
        const startPos = ta.selectionStart
        const endPos = ta.selectionEnd
        const next = ta.value.slice(0, startPos) + '[[' + ta.value.slice(endPos)
        edit(next, startPos + 2, { forceUndo: true })
        requestAnimationFrame(syncSelectionState)
        return
      }
      const ls = draftRef.current.split('\n')
      let last = ls.length - 1
      while (last >= start && !ls[last]!.trim()) last--
      openNewAfter(Math.max(last, start - 1), '[[', 2, 'p')
      requestAnimationFrame(syncSelectionState)
      return
    }
    const preset = BLOCK_INSERT_PRESETS.find((p) => p.id === kind)
    if (!preset) return
    if (a) {
      const insertAfter = a.from + a.len - 1
      close()
      openNewAfter(insertAfter, preset.text, preset.caret, preset.kind)
      return
    }
    const ls = draftRef.current.split('\n')
    let last = ls.length - 1
    while (last >= start && !ls[last]!.trim()) last--
    openNewAfter(Math.max(last, start - 1), preset.text, preset.caret, preset.kind)
  }, [readOnly, edit, syncSelectionState, start, openNewAfter, close])

  const hooks = useMemo(() => (readOnly ? undefined : { onToggleTask: toggleTask, onOpenBlockMenu: openBlockMenuAt }), [readOnly, toggleTask, openBlockMenuAt])

  if (source && !readOnly) {
    return (
      <div
        className={cx('docs-live is-source', imgDragOver && 'is-img-drop')}
        ref={rootRef}
        onDragOver={onDragOverImages}
        onDragLeave={onDragLeaveImages}
        onDrop={onDropImages}
      >
        {findBarEl}
        {statusEl}
        {warningBanner}
        {issueList}
        <textarea ref={taRef} className="docs-live-src" value={crlfRef.current ? draft.replace(/\r\n/g, '\n') : draft} spellCheck={false} aria-label={t('docs.ed.label')}
          onChange={(e) => { const v = crlfRef.current ? e.target.value.replace(/\r?\n/g, '\r\n') : e.target.value; change(v, false, { forceNew: false, coalesceKey: 'source' }); requestAnimationFrame(autosize) }}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onPaste={onPasteImages}
          onFocus={() => requestAnimationFrame(ensureVisible)}
          onBlur={() => flush(true)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flush(true) } }}
          onSelect={ensureVisible} />
        {!readOnly && (
        <div
          className="docs-touch-insert-bar"
          role="toolbar"
          aria-label={t('docs.touch.insertBar')}
          data-testid="docs-touch-insert-bar"
          onMouseDown={(e) => e.preventDefault()}
        >
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('h2')}>
            <Heading2 size={14} aria-hidden />
            <span>{t('docs.touch.h2')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('bullet')}>
            <List size={14} aria-hidden />
            <span>{t('docs.touch.bullet')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('todo')}>
            <ListTodo size={14} aria-hidden />
            <span>{t('docs.touch.todo')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('wikilink')}>
            <Link2 size={14} aria-hidden />
            <span>{t('docs.touch.wikilink')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('code')}>
            <Code2 size={14} aria-hidden />
            <span>{t('docs.touch.code')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('quote')}>
            <Quote size={14} aria-hidden />
            <span>{t('docs.touch.quote')}</span>
          </button>
          {onPickImage && (
            <button type="button" className="docs-touch-insert-btn" onClick={onPickImage}>
              <ImagePlus size={14} aria-hidden />
              <span>{t('docs.touch.image')}</span>
            </button>
          )}
        </div>
      )}
      {kb > 0 && <div style={{ height: kb }} aria-hidden />}
      </div>
    )
  }

  const empty = !lines.slice(start).some((l) => l.trim()) && !active
  const showTemplateBar = !readOnly && templateBar && bodyEmptyBelowH1 && !(active && active.kind !== 'h1' && active.lines.some((l) => l.trim()))
  const leadPreIsH1 = pre.length > 0 && pre[0]!.k === 'h' && pre[0]!.level === 1
  const activeIsLeadH1 = !leadPreIsH1 && pre.length === 0 && active?.kind === 'h1'
  const canFormat = Boolean(active && hasSelection && !RAW_SOURCE_KINDS.has(active.kind))
  const afterH1El = afterH1 ? (
    <div className="docs-after-h1" onMouseDown={(e) => e.stopPropagation()}>
      {afterH1}
    </div>
  ) : null

  const wikiQueryTrim = wikiState?.query.trim() ?? ''
  const wikiShowCreate = Boolean(wikiState && wikiQueryTrim && !wikiCandidates.some((d) => d.title.toLowerCase() === wikiQueryTrim.toLowerCase() || d.path.toLowerCase() === wikiQueryTrim.toLowerCase()))

  return (
    <div
      className={cx('docs-live', active && 'is-editing', readOnly && 'is-readonly', imgDragOver && 'is-img-drop')}
      ref={rootRef}
      onPaste={onPasteImages}
      onDragOver={onDragOverImages}
      onDragLeave={onDragLeaveImages}
      onDrop={onDropImages}
    >
      {findBarEl}
      {statusEl}
      {warningBanner}
      {issueList}
      <div className="docs-md" onMouseDown={onMouseDown} onMouseUp={onMouseUp}>
        {leadPreIsH1 ? (
          <>
            <MdBlocks blocks={pre.slice(0, 1)} ctx={ctx} live={hooks} />
            {afterH1El}
            {pre.length > 1 && <MdBlocks blocks={pre.slice(1)} ctx={ctx} live={hooks} />}
          </>
        ) : (
          <>
            {!activeIsLeadH1 && afterH1El}
            <MdBlocks blocks={pre} ctx={ctx} live={hooks} />
          </>
        )}
        {active && (
          <div className={cx('docs-live-ed', `k-${active.kind}`)}>
            {canFormat && (
              <div
                className="docs-format-bar"
                role="toolbar"
                aria-label={t('docs.fmt.bar')}
                data-testid="docs-format-bar"
                style={formatBarPos ? { left: formatBarPos.left, top: formatBarPos.top, bottom: 'auto' } : undefined}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
              >
                <button type="button" className="docs-fmt-btn" title={adaptShortcutText(t('docs.fmt.bold'))} aria-label={adaptShortcutText(t('docs.fmt.bold'))} onClick={() => applyInlineFormat('bold')}>
                  <Bold size={13} aria-hidden />
                </button>
                <button type="button" className="docs-fmt-btn" title={adaptShortcutText(t('docs.fmt.italic'))} aria-label={adaptShortcutText(t('docs.fmt.italic'))} onClick={() => applyInlineFormat('italic')}>
                  <Italic size={13} aria-hidden />
                </button>
                <button type="button" className="docs-fmt-btn" title={adaptShortcutText(t('docs.fmt.strike'))} aria-label={adaptShortcutText(t('docs.fmt.strike'))} onClick={() => applyInlineFormat('strike')}>
                  <Strikethrough size={13} aria-hidden />
                </button>
                <button type="button" className="docs-fmt-btn" title={adaptShortcutText(t('docs.fmt.code'))} aria-label={adaptShortcutText(t('docs.fmt.code'))} onClick={() => applyInlineFormat('code')}>
                  <Code2 size={13} aria-hidden />
                </button>
                <span className="docs-fmt-sep" aria-hidden />
                <button type="button" className="docs-fmt-btn" title={adaptShortcutText(t('docs.fmt.link'))} aria-label={adaptShortcutText(t('docs.fmt.link'))} onClick={() => applyInlineFormat('link')}>
                  <ExternalLink size={13} aria-hidden />
                </button>
                <button type="button" className="docs-fmt-btn is-link" title={adaptShortcutText(t('docs.fmt.wikilink'))} aria-label={adaptShortcutText(t('docs.fmt.wikilink'))} onClick={() => applyInlineFormat('wikilink')}>
                  <Link2 size={13} aria-hidden />
                  <span>[[…]]</span>
                </button>
              </div>
            )}
            <textarea ref={taRef} className={cx('docs-live-ta', `k-${active.kind}`)} value={active.lines.join('\n')} rows={1} spellCheck={false}
              aria-label={t('docs.live.blockLabel')} autoCapitalize="sentences"
              onChange={(e) => { edit(e.target.value); requestAnimationFrame(syncSelectionState) }}
              onKeyDown={onKeyDown}
              onBlur={onBlur}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onSelect={() => { ensureVisible(); syncSelectionState() }}
              onMouseUp={syncSelectionState}
              onKeyUp={syncSelectionState}
              onFocus={() => requestAnimationFrame(ensureVisible)} />
          </div>
        )}
        {activeIsLeadH1 && afterH1El}
        <MdBlocks blocks={post} ctx={ctx} live={hooks} />
        {showTemplateBar && (
          <div className="docs-tplbar-wrap" onMouseDown={(e) => { e.stopPropagation(); flush(true) }}>
            {templateBar}
          </div>
        )}
        {!readOnly && <div className="docs-live-end" data-end>{empty && <span className="faint">{t('docs.live.empty')}</span>}</div>}
      </div>
      {blockMenu && typeof document !== 'undefined' && createPortal(
        <div
          className="docs-block-menu"
          role="menu"
          aria-label={t('docs.block.menu')}
          data-testid="docs-block-menu"
          style={{ left: blockMenu.x, top: blockMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="docs-block-menu-h">{t('docs.block.menu')}</div>
          {BLOCK_INSERT_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="menuitem"
              className="docs-block-menu-item"
              onClick={() => insertPresetBlock(preset)}
            >
              <span>{t(preset.labelKey)}</span>
              <kbd>{preset.shortcut}</kbd>
            </button>
          ))}
        </div>,
        document.body,
      )}
      {slashState && typeof document !== 'undefined' && createPortal(
        <div
          className="docs-block-menu docs-slash-menu"
          role="listbox"
          aria-label={t('docs.slash.title')}
          data-testid="docs-slash-menu"
          style={{ left: slashState.x, top: slashState.y }}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
        >
          <div className="docs-block-menu-h">{t('docs.slash.title')}</div>
          {slashPresets.length === 0 ? (
            <div className="docs-slash-empty">{t('docs.slash.empty')}</div>
          ) : (
            slashPresets.map((preset, i) => {
              const isAct = i === Math.min(slashState.idx, slashPresets.length - 1)
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="option"
                  aria-selected={isAct}
                  className={cx('docs-block-menu-item', isAct && 'is-active')}
                  onMouseEnter={() => setSlashState((s) => (s ? { ...s, idx: i } : null))}
                  onClick={() => applySlashPreset(preset)}
                >
                  <span>{t(preset.labelKey)}</span>
                  <kbd>{preset.shortcut}</kbd>
                </button>
              )
            })
          )}
        </div>,
        document.body,
      )}
      {wikiState && typeof document !== 'undefined' && createPortal(
        <div
          className="docs-block-menu docs-wiki-menu"
          role="listbox"
          aria-label={t('docs.wikilink.title')}
          data-testid="docs-wikilink-menu"
          style={{ left: wikiState.x, top: wikiState.y }}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
        >
          <div className="docs-block-menu-h">{t('docs.wikilink.title')}</div>
          {wikiCandidates.map((doc, i) => {
            const isAct = i === wikiState.idx
            return (
              <button
                key={doc.path}
                type="button"
                role="option"
                aria-selected={isAct}
                className={cx('docs-block-menu-item is-wiki', isAct && 'is-active')}
                onMouseEnter={() => setWikiState((s) => (s ? { ...s, idx: i } : null))}
                onClick={() => applyWikilink(doc.path)}
              >
                <span className="docs-wiki-item-main">
                  <FileText size={13} aria-hidden />
                  <span className="clamp-1">{doc.title}</span>
                </span>
                <span className="docs-wiki-item-path clamp-1">{doc.crumb || doc.path}</span>
              </button>
            )
          })}
          {wikiShowCreate && (
            <button
              type="button"
              role="option"
              aria-selected={wikiState.idx === wikiCandidates.length}
              className={cx('docs-block-menu-item is-wiki is-create', wikiState.idx === wikiCandidates.length && 'is-active')}
              onMouseEnter={() => setWikiState((s) => (s ? { ...s, idx: wikiCandidates.length } : null))}
              onClick={() => applyWikilink(wikiQueryTrim)}
            >
              <span className="docs-wiki-item-main">
                <Plus size={13} aria-hidden />
                <span className="clamp-1">{t('docs.wikilink.create', { title: wikiQueryTrim })}</span>
              </span>
            </button>
          )}
          {wikiCandidates.length === 0 && !wikiShowCreate && (
            <div className="docs-slash-empty">{t('docs.wikilink.empty')}</div>
          )}
        </div>,
        document.body,
      )}
      {!readOnly && (
        <div
          className="docs-touch-insert-bar"
          role="toolbar"
          aria-label={t('docs.touch.insertBar')}
          data-testid="docs-touch-insert-bar"
          onMouseDown={(e) => e.preventDefault()}
        >
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('h2')}>
            <Heading2 size={14} aria-hidden />
            <span>{t('docs.touch.h2')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('bullet')}>
            <List size={14} aria-hidden />
            <span>{t('docs.touch.bullet')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('todo')}>
            <ListTodo size={14} aria-hidden />
            <span>{t('docs.touch.todo')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('wikilink')}>
            <Link2 size={14} aria-hidden />
            <span>{t('docs.touch.wikilink')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('code')}>
            <Code2 size={14} aria-hidden />
            <span>{t('docs.touch.code')}</span>
          </button>
          <button type="button" className="docs-touch-insert-btn" onClick={() => touchInsertPreset('quote')}>
            <Quote size={14} aria-hidden />
            <span>{t('docs.touch.quote')}</span>
          </button>
          {onPickImage && (
            <button type="button" className="docs-touch-insert-btn" onClick={onPickImage}>
              <ImagePlus size={14} aria-hidden />
              <span>{t('docs.touch.image')}</span>
            </button>
          )}
        </div>
      )}
      {kb > 0 && <div style={{ height: kb }} aria-hidden />}
    </div>
  )
})
