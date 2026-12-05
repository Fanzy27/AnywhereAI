// Live (in-place) document editing, Obsidian "live preview" style, without a third-party editor.
// Own code. The document stays rendered by the existing renderer (markdown.tsx); the block (or list item) under the caret turns into
// an auto-sized textarea holding exactly that block's Markdown source, everything else stays rendered. Machine comments
// (`<!-- todo:… -->`, `<!-- event:… -->`, agent markers) are hidden from the textarea and put back on save (liveEdit.ts).
// Saving: debounced (DEBOUNCE_MS after the last keystroke, plus on blur / leaving the page) through the caller's `onSave`, which is the
// store's putDocumentBody — in live mode that is docSync's write-through to the hub. A body that changes underneath us (another
// device, an agent) is merged when the two edits touch different lines; otherwise docSync's normal conflict dialog takes over.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Bold, Code2, Italic, Link2, Loader2 } from 'lucide-react'
import { AlertTriangle, Check, X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { Button, cx } from '../../ui'
import { docSync } from '../../features/live/docSync'
import { extractFilesFromDataTransfer, inferAttachmentMediaType, isImageFile } from '../../lib/api/attachments'
import { uploadDocAsset } from '../../lib/api/docAssets'
import { bodyStart, MdBlocks, parseLines, type Block, type MdCtx } from './markdown'
import { adjustLineForActive, caretFromRendered, isEmptyActiveBlock, isH1Line, isImeEnterGuard, joinHidden, merge3, newIssues, relocate, remapTails, splitHidden, splitListItem, stripEmptyCreated, toggleTaskLine } from './liveEdit'
import { BLOCK_INSERT_PRESETS, wrapMarkdownSelection, type BlockInsertPreset, type InlineFormatKind } from './liveFormat'
import { validate, type Issue } from './validate'

import { isConcreteTargetPath } from '../../lib/api/docBackend'
export { isConcreteTargetPath }

export const DEBOUNCE_MS = 800
/** Block kinds whose lines may carry machine comments that the textarea hides. Code is shown verbatim. */
const HIDES = new Set(['p', 'li', 'list', 'quote', 'table', 'image', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

export interface LiveDocStatusInfo {
  shown: string
  text: string
  tone: 'ok' | 'busy' | 'warn'
  onAction?: () => void
}

export interface LiveDocHandle {
  insertImages: (files: File[]) => Promise<void>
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
  : [{ from: b.from, to: b.to, kind: b.k === 'h' ? `h${b.level}` : b.k }])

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

/** Caret's top offset inside a textarea, measured with a mirror element (handles soft wraps). */
function caretTop(ta: HTMLTextAreaElement): number {
  const cs = getComputedStyle(ta)
  const m = document.createElement('div')
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'boxSizing', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize'] as const) m.style[p] = cs[p]
  m.style.position = 'absolute'; m.style.visibility = 'hidden'; m.style.left = '-9999px'; m.style.top = '0'
  m.style.width = ta.clientWidth + 'px'; m.style.whiteSpace = 'pre-wrap'
  m.textContent = ta.value.slice(0, ta.selectionStart)
  const mark = document.createElement('span'); mark.textContent = '​'; m.appendChild(mark)
  document.body.appendChild(m)
  const top = mark.offsetTop
  m.remove()
  return top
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
}

function imageAltFromFile(file: File): string {
  const raw = (file.name || '').replace(/\.[^.\/\\]+$/, '').replace(/[\[\]|]/g, ' ').trim()
  return raw || 'image'
}

export const LiveDoc = forwardRef<LiveDocHandle, LiveDocProps>(function LiveDoc({
  path, body, ctx, onSave, readOnly, source, live, autoFocusTitle, onTitleCommit, onMoveExpected, afterH1, templateBar, pageActive = true, onStatusChange, hideInlineStatus,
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
  const [blockMenu, setBlockMenu] = useState<{ toLine: number; x: number; y: number } | null>(null)
  const draftRef = useRef(body)
  /** the last body known to be in the store — what our pending edit is relative to */
  const baseRef = useRef(body)
  const activeRef = useRef<Active | null>(null)
  /** frozen text slices before/after the active block so typing doesn't split/re-parse the entire doc on every keystroke */
  const activeEdgesRef = useRef<{ hasBefore: boolean; before: string; hasAfter: boolean; after: string } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const caretReq = useRef<number | { start: number; end: number } | null>(null)
  const didAutoFocus = useRef(false)
  const mountedRef = useRef(true)
  const crlfRef = useRef(body.includes('\r\n'))
  const composingRef = useRef(false)
  const lastCompEndRef = useRef(0)
  const pendingCompFlushRef = useRef(false)
  const heldConflictRef = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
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

  const setDraft = useCallback((next: string) => { draftRef.current = next; setDraftState(next) }, [])
  const setAct = useCallback((a: Active | null) => { activeRef.current = a; setActive(a) }, [])
  const captureActiveEdges = useCallback((ls: readonly string[], from: number, len: number) => {
    activeEdgesRef.current = computeActiveEdges(ls, from, len)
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
  const change = useCallback((next: string, immediate = false) => {
    setDraft(next)
    if (immediate) flush(true); else schedule()
  }, [setDraft, flush, schedule])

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
    const merged = mine === baseRef.current ? body : merge3(baseRef.current, mine, body)
    if (merged === null) {
      // both sides changed the same lines: keep what is on screen, let the person decide in the conflict dialog
      baseRef.current = mine
      if (timer.current) { clearTimeout(timer.current); timer.current = undefined }
      if (live) { heldConflictRef.current = true; docSync.holdConflict(path, mine, body); setStatus('conflict') } else { onSaveRef.current(mine); setStatus('saved') }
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

  /** Start editing source lines [from, to]. `caret`: offset into the visible text, or 'end'. */
  const open = useCallback((from: number, to: number, kind: string, caret: number | 'end' = 'end', created?: Active['created']) => {
    const ls = draftRef.current.split('\n')
    const src = ls.slice(from, to + 1)
    const hide = HIDES.has(kind)
    const parts = src.map((rawLine) => {
      const l = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      return hide ? splitHidden(l) : { text: l, tail: '' }
    })
    const visible = parts.map((p) => p.text)
    const text = visible.join('\n')
    caretReq.current = caret === 'end' ? text.length : Math.max(0, Math.min(caret, text.length))
    captureActiveEdges(ls, from, src.length)
    setAct({ from, len: src.length, origLen: src.length, lines: visible, tails: parts.map((p) => p.tail), kind, created })
  }, [setAct, captureActiveEdges])

  /** Stop editing. An editor this component inserted and that was left empty takes its lines back. Returns the line shift it caused. */
  const close = useCallback((): { at: number; shift: number } => {
    setHasSelection(false)
    const a = activeRef.current
    if (!a) return { at: 0, shift: 0 }
    activeEdgesRef.current = null
    setAct(null)
    if (a.created && isEmpty(a)) {
      const ls = draftRef.current.split('\n')
      const n = a.created.n + a.len - 1
      ls.splice(a.created.at, n)
      change(ls.join('\n'))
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

  /** Replace the active editor's visible text (O(active block); leaves `pre`/`post` frozen until close). */
  const edit = useCallback((value: string, caret?: number | { start: number; end: number }) => {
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
    setAct({ ...a, len: rawJoined.length, lines: next, tails })
    schedule()
  }, [setAct, schedule])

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
    if (text) schedule()
    open(line, line + textLines.length - 1, kind, caret ?? 0, { at, n: add.length })
  }, [setDraft, schedule, open])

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
      change(next, true)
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
      edit(nextVal, s + prefix.length + snippet.length)
      close()
      return
    }

    const cur = draftRef.current
    const sep = !cur || cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n'
    change(`${cur}${sep}${snippet}\n`, true)
  }, [readOnly, path, source, toast, t, change, edit, close])

  useImperativeHandle(ref, () => ({ insertImages }), [insertImages])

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

  /* ---------- pointer: tap a block to edit it ---------- */
  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly || e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('textarea')) return
    const explicitEdit = Boolean(target.closest('[data-edit-block]'))
    // links, wikilinks, checkboxes, image lightbox button, agent popover: act on click unless [data-edit-block] was pressed
    if (!explicitEdit && target.closest('button, a, input, select, [role="checkbox"], .docs-abpop')) { if (activeRef.current) e.preventDefault(); return }
    const el = target.closest<HTMLElement>('[data-from]')
    if (el && rootRef.current?.contains(el)) {
      e.preventDefault()
      const from = Number(el.dataset.from), to = Number(el.dataset.to), kind = el.dataset.kind ?? 'p'
      const rendered = explicitEdit ? null : renderedBefore(el, e.clientX, e.clientY)
      const { at, shift } = close()
      const f = from >= at ? from + shift : from, tt = to >= at ? to + shift : to
      const src = draftRef.current.split('\n').slice(f, tt + 1)
      const visible = src.map((l) => (HIDES.has(kind) ? splitHidden(l).text : l)).join('\n')
      open(f, tt, kind, rendered === null ? 'end' : caretFromRendered(visible, rendered))
      return
    }
    if (target.closest('[data-end]')) {
      e.preventDefault()
      const a = activeRef.current
      if (a?.created && isEmpty(a)) return
      close()
      const ls = draftRef.current.split('\n')
      let last = ls.length - 1
      while (last >= start && !ls[last].trim()) last--
      openNewAfter(Math.max(last, start - 1))
    }
  }

  const toggleTask = useCallback((line: number) => {
    const a = activeRef.current
    const res = applyLiveToggleTask(draftRef.current, line, a)
    if (!res.changed) return
    if (a) {
      captureActiveEdges(res.nextDraft.split('\n'), a.from, a.len)
      if (res.nextOrigLen !== null && a.origLen !== res.nextOrigLen) setAct({ ...a, origLen: res.nextOrigLen })
    }
    change(res.nextDraft, true)
  }, [change, captureActiveEdges, setAct])

  const syncSelectionState = useCallback(() => {
    const ta = taRef.current
    if (!ta || composingRef.current) { setHasSelection(false); return }
    setHasSelection(ta.selectionStart !== ta.selectionEnd)
  }, [])

  const applyInlineFormat = useCallback((kind: InlineFormatKind) => {
    const ta = taRef.current
    const a = activeRef.current
    if (!ta || !a) return
    const res = wrapMarkdownSelection(ta.value, ta.selectionStart, ta.selectionEnd, kind)
    edit(res.nextValue, { start: res.nextStart, end: res.nextEnd })
    setHasSelection(res.nextStart !== res.nextEnd)
  }, [edit])

  /* ---------- keyboard inside the block editor ---------- */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const a = activeRef.current
    const ta = e.currentTarget
    if (!a) return
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flush(true); return }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && a.kind !== 'code' && a.kind !== 'query') {
      const k = e.key.toLowerCase()
      if (k === 'b' || k === 'i' || k === 'e') {
        e.preventDefault()
        applyInlineFormat(k === 'b' ? 'bold' : k === 'i' ? 'italic' : 'code')
        return
      }
    }
    if (e.key === 'Escape') { e.preventDefault(); setHasSelection(false); close(); ta.blur(); return }
    if (composingRef.current || isImeEnterGuard({ key: e.key, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, lastCompEndRef.current)) return
    const v = ta.value, s = ta.selectionStart, en = ta.selectionEnd
    const collapsed = s === en
    const prevUnit = () => [...units].reverse().find((u) => u.to < a.from)
    const nextUnit = () => units.find((u) => u.from >= a.from + a.origLen)
    if (e.key === 'Enter' && !e.shiftKey && collapsed) {
      if (a.kind === 'li' && a.len === 1) {
        e.preventDefault()
        const r = splitListItem(v, s)
        if ('end' in r) {
          activeRef.current = { ...activeRef.current!, tails: [''] }
          edit(r.end, r.end.length)
          setAct({ ...activeRef.current!, kind: 'p', tails: [''] })
          return
        }
        if ('above' in r) {
          const ls = draftRef.current.split('\n')
          ls.splice(a.from, 0, r.above)
          setAct(null); setDraft(ls.join('\n'))
          open(a.from, a.from, 'li', r.above.length, { at: a.from, n: 1 })
          return
        }
        edit(r.current)
        const ls = draftRef.current.split('\n')
        const at = a.from + 1
        ls.splice(at, 0, r.next)
        setDraft(ls.join('\n')); schedule()
        open(at, at, 'li', r.nextCaret, { at, n: 1 })
        return
      }
      if (/^h[1-6]$/.test(a.kind)) {
        e.preventDefault()
        const rest = v.slice(s)
        const head = v.slice(0, s).replace(/\s+$/, '')
        edit(head)
        if (a.kind === 'h1') {
          flush(true)
          const committed = head.replace(/^#\s*/, '').trim()
          if (committed) onTitleCommitRef.current?.(committed)
        }
        const curLen = activeRef.current?.len ?? a.len
        openNewAfter(a.from + curLen - 1, rest.replace(/^\s+/, ''))
        return
      }
    }
    const edge = (which: 'first' | 'last') => {
      const cs = getComputedStyle(ta), lh = parseFloat(cs.lineHeight) || 24, y = caretTop(ta)
      return which === 'first' ? y < parseFloat(cs.paddingTop) + lh * 0.5 : y + lh * 1.5 > ta.scrollHeight - parseFloat(cs.paddingBottom)
    }
    if (e.key === 'ArrowUp' && collapsed && edge('first')) {
      const u = prevUnit(); if (!u) return
      e.preventDefault(); const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 'end'); return
    }
    if (e.key === 'ArrowDown' && collapsed && edge('last')) {
      const u = nextUnit(); if (!u) return
      e.preventDefault(); const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 0); return
    }
    if (e.key === 'Backspace' && collapsed && s === 0 && v === '') {
      const u = prevUnit(); if (!u) return
      e.preventDefault()
      if (a.created) { const { at, shift } = close(); open(u.from >= at ? u.from + shift : u.from, u.to >= at ? u.to + shift : u.to, u.kind, 'end'); return }
      const ls = draftRef.current.split('\n')
      let from = a.from, n = a.len
      while (from > u.to + 1 && ls[from - 1] === '') { from--; n++ }
      ls.splice(from, n)
      setAct(null)
      change(ls.join('\n'))
      open(u.from, u.to, u.kind, 'end')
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
      ...(shown === 'unsynced' ? { onAction: () => { void docSync.reopenConflicts() } } : {}),
    })
  }, [readOnly, shown, statusText, statusTone])
  useEffect(() => () => { onStatusChangeRef.current?.(null) }, [])
  const statusEl = !readOnly && !hideInlineStatus && (shown === 'unsynced'
    ? <button type="button" className="docs-live-status is-warn" data-status={shown} onClick={() => { void docSync.reopenConflicts() }}>{statusIcon}<span>{statusText}</span></button>
    : <div className={cx('docs-live-status', `is-${statusTone}`)} role="status" aria-live="polite" data-status={shown}>{statusIcon}<span>{statusText}</span></div>)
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
    const target = isConcreteTargetPath(rawExpected, path) ? rawExpected.trim().replace(/^\/+|\/+$/g, '') : null
    const detail = first.fix || first.expected || t('docs.shard.warningDetail')
    const title = first.code === 'W_SHARD_PATH' ? t('docs.shard.warningTitle') : detail
    return (
      <div className="docs-shard-banner" role="status" aria-live="polite" data-testid="shard-warning-banner">
        <AlertTriangle size={15} className="docs-shard-banner-ic" aria-hidden />
        <div className="docs-shard-banner-body">
          <strong>{title}</strong>
          {first.code === 'W_SHARD_PATH' && <span>{detail}</span>}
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
        {statusEl}
        {warningBanner}
        {issueList}
        <textarea ref={taRef} className="docs-live-src" value={crlfRef.current ? draft.replace(/\r\n/g, '\n') : draft} spellCheck={false} aria-label={t('docs.ed.label')}
          onChange={(e) => { const v = crlfRef.current ? e.target.value.replace(/\r?\n/g, '\r\n') : e.target.value; change(v); requestAnimationFrame(autosize) }}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onPaste={onPasteImages}
          onFocus={() => requestAnimationFrame(ensureVisible)}
          onBlur={() => flush(true)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flush(true) } }}
          onSelect={ensureVisible} />
        {kb > 0 && <div style={{ height: kb }} aria-hidden />}
      </div>
    )
  }

  const empty = !lines.slice(start).some((l) => l.trim()) && !active
  const showTemplateBar = !readOnly && templateBar && bodyEmptyBelowH1 && !(active && active.kind !== 'h1' && active.lines.some((l) => l.trim()))
  const leadPreIsH1 = pre.length > 0 && pre[0]!.k === 'h' && pre[0]!.level === 1
  const activeIsLeadH1 = !leadPreIsH1 && pre.length === 0 && active?.kind === 'h1'
  const canFormat = Boolean(active && hasSelection && active.kind !== 'code' && active.kind !== 'query')
  const afterH1El = afterH1 ? (
    <div className="docs-after-h1" onMouseDown={(e) => e.stopPropagation()}>
      {afterH1}
    </div>
  ) : null

  return (
    <div
      className={cx('docs-live', active && 'is-editing', readOnly && 'is-readonly', imgDragOver && 'is-img-drop')}
      ref={rootRef}
      onPaste={onPasteImages}
      onDragOver={onDragOverImages}
      onDragLeave={onDragLeaveImages}
      onDrop={onDropImages}
    >
      {statusEl}
      {warningBanner}
      {issueList}
      <div className="docs-md" onMouseDown={onMouseDown}>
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
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
              >
                <button type="button" className="docs-fmt-btn" title={t('docs.fmt.bold')} aria-label={t('docs.fmt.bold')} onClick={() => applyInlineFormat('bold')}>
                  <Bold size={13} aria-hidden />
                </button>
                <button type="button" className="docs-fmt-btn" title={t('docs.fmt.italic')} aria-label={t('docs.fmt.italic')} onClick={() => applyInlineFormat('italic')}>
                  <Italic size={13} aria-hidden />
                </button>
                <button type="button" className="docs-fmt-btn" title={t('docs.fmt.code')} aria-label={t('docs.fmt.code')} onClick={() => applyInlineFormat('code')}>
                  <Code2 size={13} aria-hidden />
                </button>
                <span className="docs-fmt-sep" aria-hidden />
                <button type="button" className="docs-fmt-btn is-link" title={t('docs.fmt.wikilink')} aria-label={t('docs.fmt.wikilink')} onClick={() => applyInlineFormat('wikilink')}>
                  <Link2 size={13} aria-hidden />
                  <span>[[…]]</span>
                </button>
              </div>
            )}
            <textarea ref={taRef} className={cx('docs-live-ta', `k-${active.kind}`)} value={active.lines.join('\n')} rows={1} spellCheck={false}
              aria-label={t('docs.live.blockLabel')} autoCapitalize="sentences"
              onChange={(e) => edit(e.target.value)} onKeyDown={onKeyDown} onBlur={onBlur}
              onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd}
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
      {kb > 0 && <div style={{ height: kb }} aria-hidden />}
    </div>
  )
})
