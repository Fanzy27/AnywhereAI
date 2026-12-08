// A small Markdown renderer written for the docs page (no dependency).
// Supports: headings, paragraphs, images (`![alt](src)` and Obsidian `![[path]]`), ordered/unordered/task lists,
// quotes, callouts ([!agent] / [!info] / [!warn]), inline code, code fences, bold/italic, [[wikilinks]], [links](url),
// tables, ```query blocks (live tasks from the store), and agent provenance markers  <!-- agent:名字@35m -->
// which are hidden and shown as a purple bar + "written by … · undo".
import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Image as ImageIcon, ImageOff, RefreshCw, Undo2 } from 'lucide-react'
import { Check, FileText, Info, AiMark, Pencil, Plus, TriangleAlert } from '../../ui/icons'
import type { TodoItem } from '../../data/types'
import { NOW, ymd } from '../../lib/clock'
import { projectDirOf } from '../../lib/docTree'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, Check_, cx } from '../../ui'
import { TodoSessionChip } from '../../features/todo-launch/TodoSessionChip'
import { fetchAttachmentBlobUrl } from '../../lib/api/attachments'
import { fetchDocAssetBlobUrl, invalidateDocAssetUrl } from '../../lib/api/docAssets'
import { openWorkerDrawer } from '../../lib/api/reports'
import { normalizeDocTarget, normalizeWorkerTarget } from '../../features/chat/wikilinks'
import { parseFrontmatter } from './validate'
import { isFenceClose, parseFenceOpen } from './liveEdit'
import {
  classifyImageSource,
  isImageAssetPath,
  parseAltSizeHint,
  parseMdImageTarget,
  parseObsidianImageSpec,
  parseStandaloneImageLine,
} from './docMedia'

export interface MdCtx {
  resolve: (target: string) => { path: string; title: string } | null
  open: (path: string) => void
  /** Document path currently rendered in Docs page, used to bind task lines and resolve relative images. */
  docPath?: string
  /** Open the TodoDetailSheet for a task item directly from the Docs page / QueryBlock. */
  onOpenTodoDetail?: (todo: TodoItem) => void
  /** Launch a todo directly into an agent session (opens TodoLaunchPopover). */
  onStartTodo?: (todo: TodoItem) => void
  /** Jump to the live chat session bound to a todo. */
  onOpenTodoSession?: (sessionId: string) => void
  /** Provided only in reading mode: removes the lines an agent wrote. */
  onUndoAgent?: (from: number, to: number, agent: string) => void
  /** Open the fullscreen image lightbox when clicking an embedded image. */
  onPreviewImage?: (img: { src: string; alt: string; title?: string; path?: string }) => void
  /** Explain why an invalid/unparseable wikilink cannot be opened (never fail silently). */
  onInvalidLink?: (target: string) => void
}

interface Mark { name: string; min: number; isProjectBot?: boolean }
const UNIT: Record<string, number> = { m: 1, h: 60, d: 1440 }
// machine comments of Markdown-native todos / events (lib/mdTodos.ts, lib/mdEvents.ts) are data, not prose: never rendered
const MACHINE_RE = /\s*<!--\s*(?:todo|event):[\s\S]*?-->/g
const AGENT_MARKER_RE = /\s*<!--\s*agent:\s*([^@>]+?)\s*@(\d+)\s*([mhd])\s*-->/g
const BOT_MARKER_RE = /\s*<!--\s*from\s*:\s*project-bot\s*:(?:(?!-->)[\s\S])*-->/g

/** Strip regex matches only outside backtick inline code spans so docs illustrating `<!-- agent:... -->` render verbatim. */
function stripOutsideInlineCode(line: string, re: RegExp, onMatch?: (groups: string[]) => void): string {
  let out = ''
  let i = 0
  let plainStart = 0
  const flushPlain = (end: number) => {
    if (end <= plainStart) return
    const seg = line.slice(plainStart, end)
    const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
    out += seg.replace(rx, (...args) => {
      if (onMatch) onMatch(args.slice(1, -2) as string[])
      return ''
    })
  }
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 1
      while (i + ticks < line.length && line[i + ticks] === '`') ticks++
      const delim = '`'.repeat(ticks)
      const close = line.indexOf(delim, i + ticks)
      if (close >= 0) {
        flushPlain(i)
        out += line.slice(i, close + ticks)
        i = close + ticks
        plainStart = i
        continue
      }
      i += ticks
      continue
    }
    i++
  }
  flushPlain(line.length)
  return out
}

const takeMark = (line: string): { text: string; mark?: Mark } => {
  let text = stripOutsideInlineCode(line, MACHINE_RE)
  let mark: Mark | undefined

  let hasBot = false
  text = stripOutsideInlineCode(text, BOT_MARKER_RE, () => { hasBot = true })
  if (hasBot) mark = { name: 'project_bot', min: 0, isProjectBot: true }

  let lastAgent: [string, string, string] | undefined
  text = stripOutsideInlineCode(text, AGENT_MARKER_RE, (g) => { lastAgent = [g[0] ?? '', g[1] ?? '0', g[2] ?? 'm'] })
  if (lastAgent && !mark) {
    mark = { name: lastAgent[0].trim(), min: +lastAgent[1] * (UNIT[lastAgent[2]] ?? 1) }
  }

  return mark ? { text: text.trimEnd(), mark } : { text }
}

/* ============================== parsing ============================== */
interface ListItem { text: string; depth: number; task?: boolean; done?: boolean; mark?: Mark; line: number; ordered: boolean; num?: number }
/** Every block carries its 0-based source line range [from, to] so the live editor can swap exactly those lines for a textarea. */
export type Block =
  | { k: 'h'; level: number; text: string; mark?: Mark; from: number; to: number }
  | { k: 'p'; lines: string[]; mark?: Mark; from: number; to: number }
  | { k: 'image'; src: string; alt: string; title?: string; width?: number; height?: number; wikilink?: boolean; mark?: Mark; from: number; to: number }
  | { k: 'list'; items: ListItem[]; ordered: boolean; from: number; to: number }
  | { k: 'quote'; callout?: 'agent' | 'info' | 'warn'; title?: string; paras: string[][]; mark?: Mark; from: number; to: number }
  | { k: 'code'; lang: string; text: string; from: number; to: number }
  | { k: 'query'; text: string; from: number; to: number }
  | { k: 'table'; head: string[]; rows: string[][]; align?: ('left' | 'center' | 'right' | undefined)[]; mark?: Mark; from: number; to: number }
  | { k: 'hr'; from: number; to: number }

const isTableSep = (s: string) => s.includes('|') && /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(s)
const tableAlign = (s: string): ('left' | 'center' | 'right' | undefined)[] =>
  cells(s).map((c) => {
    const l = c.startsWith(':'), r = c.endsWith(':')
    return l && r ? 'center' : r ? 'right' : l ? 'left' : undefined
  })
/** Split a GFM table row into cells without breaking pipes inside inline code spans (`a | b`) or escaped pipes (`\|`). */
const cells = (s: string): string[] => {
  let inner = s.trim()
  if (inner.startsWith('|')) inner = inner.slice(1)
  if (inner.endsWith('|') && !inner.endsWith('\\|')) inner = inner.slice(0, -1)
  const out: string[] = []
  let cur = ''
  let i = 0
  while (i < inner.length) {
    const ch = inner[i]!
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < inner.length && inner[i + ticks] === '`') ticks++
      const delim = '`'.repeat(ticks)
      const close = inner.indexOf(delim, i + ticks)
      if (close >= 0) {
        cur += inner.slice(i, close + ticks)
        i = close + ticks
        continue
      }
      cur += delim
      i += ticks
      continue
    }
    if (ch === '\\' && inner[i + 1] === '|') {
      cur += '|'
      i += 2
      continue
    }
    if (ch === '|') {
      out.push(cur.trim())
      cur = ''
      i++
      continue
    }
    cur += ch
    i++
  }
  out.push(cur.trim())
  return out
}
const HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const startsBlock = (s: string) =>
  /^(#{1,6}\s|\s*(`{3,}|~{3,})|\s*>|\s*([-*+]|\d+[.)])\s)/.test(s)
  || HR_RE.test(s)
  || parseStandaloneImageLine(takeMark(s).text) !== null

/** First body line (0-based) after the frontmatter, or 0 when there is none / it is unclosed. */
export function bodyStart(body: string): number {
  const fm = parseFrontmatter(body)
  return fm && 'end' in fm ? fm.end + 1 : 0
}
export function parseBlocks(body: string): Block[] {
  return parseLines(body.split('\n'), bodyStart(body), Infinity)
}
/** Parse lines[start, end) into blocks; line numbers stay absolute. */
export function parseLines(lines: string[], start: number, end: number): Block[] {
  const stop = Math.min(end, lines.length)
  let i = start
  const out: Block[] = []
  while (i < stop) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    const fo = parseFenceOpen(line)
    if (fo) {
      const from = i; const buf: string[] = []; i++
      while (i < stop && !isFenceClose(lines[i], fo.ch, fo.len)) buf.push(lines[i++])
      const to = Math.min(i, stop - 1); i++
      out.push(fo.info === 'query' ? { k: 'query', text: buf.join('\n'), from, to } : { k: 'code', lang: fo.info, text: buf.join('\n'), from, to })
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) { const { text, mark } = takeMark(h[2]); out.push({ k: 'h', level: h[1].length, text, mark, from: i, to: i }); i++; continue }
    if (HR_RE.test(line)) { out.push({ k: 'hr', from: i, to: i }); i++; continue }

    const imgLine = takeMark(line)
    const imgRef = parseStandaloneImageLine(imgLine.text)
    if (imgRef) {
      out.push({
        k: 'image',
        src: imgRef.src,
        alt: imgRef.alt,
        ...(imgRef.title ? { title: imgRef.title } : {}),
        ...(imgRef.width !== undefined ? { width: imgRef.width } : {}),
        ...(imgRef.height !== undefined ? { height: imgRef.height } : {}),
        ...(imgRef.wikilink ? { wikilink: true } : {}),
        ...(imgLine.mark ? { mark: imgLine.mark } : {}),
        from: i,
        to: i,
      })
      i++
      continue
    }

    if (line.includes('|') && i + 1 < stop && isTableSep(lines[i + 1])) {
      const from = i
      const hr = takeMark(line)
      const head = cells(hr.text)
      const align = tableAlign(lines[i + 1])
      let mark: Mark | undefined = hr.mark
      i += 2
      const rows: string[][] = []
      while (i < stop && lines[i].includes('|') && lines[i].trim()) { const r = takeMark(lines[i]); mark = r.mark ?? mark; rows.push(cells(r.text)); i++ }
      out.push({ k: 'table', head, rows, align, mark, from, to: i - 1 }); continue
    }
    if (/^\s*>/.test(line)) {
      const from = i; const raw: string[] = []
      while (i < stop && /^\s*>/.test(lines[i])) raw.push(lines[i++].replace(/^\s*>\s?/, ''))
      let callout: 'agent' | 'info' | 'warn' | undefined, title: string | undefined
      let mark: Mark | undefined
      const first = takeMark(raw[0] ?? '')
      const c = first.text.match(/^\[!(agent|info|warn)\]\s*(.*)$/i)
      if (c) { callout = c[1].toLowerCase() as typeof callout; title = c[2].trim() || undefined; mark = first.mark; raw.shift() }
      const paras: string[][] = [[]]
      for (const r of raw) { const x = takeMark(r); mark = x.mark ?? mark; if (!x.text.trim()) { if (paras[paras.length - 1].length) paras.push([]) } else paras[paras.length - 1].push(x.text) }
      out.push({ k: 'quote', callout, title, paras: paras.filter((p) => p.length), mark, from, to: i - 1 }); continue
    }
    if (LIST_RE.test(line)) {
      const items: ListItem[] = []; const from = i
      const ordered = /^\s*\d/.test(line)
      while (i < stop && LIST_RE.test(lines[i])) {
        const m = lines[i].match(LIST_RE)!
        const isOrd = /\d/.test(m[2])
        let { text, mark } = takeMark(m[3]); let task: boolean | undefined, done: boolean | undefined
        const tk = !isOrd ? text.match(/^\[( |x|X)\]\s+(.*)$/) : null
        if (tk) { task = true; done = tk[1].toLowerCase() === 'x'; text = tk[2] }
        const indentSpaces = m[1].replace(/\t/g, '  ').length
        items.push({ text, depth: Math.min(3, Math.floor(indentSpaces / 2)), task, done, mark, line: i, ordered: isOrd, ...(isOrd ? { num: parseInt(m[2], 10) } : {}) })
        i++
      }
      out.push({ k: 'list', items, ordered, from, to: i - 1 }); continue
    }
    // paragraph: consecutive lines; a line that carries an agent marker closes the paragraph
    const from = i; const buf: string[] = []; let mark: Mark | undefined
    while (i < stop && lines[i].trim() && !(buf.length && (startsBlock(lines[i]) || (lines[i].includes('|') && i + 1 < stop && isTableSep(lines[i + 1]))))) {
      const x = takeMark(lines[i]); buf.push(x.text); i++
      if (x.mark) { mark = x.mark; break }
    }
    out.push({ k: 'p', lines: buf, mark, from, to: i - 1 })
  }
  return out
}

/* ============================== embedded images ============================== */
function DocsImage({ src, alt, title, width, height, inline, editable, ctx }: {
  src: string
  alt: string
  title?: string
  width?: number
  height?: number
  inline?: boolean
  editable?: boolean
  ctx: MdCtx
}) {
  const t = useT()
  const source = useMemo(() => classifyImageSource(src, ctx.docPath), [src, ctx.docPath])
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() =>
    source.kind === 'external' || source.kind === 'data' ? source.url : null,
  )
  const [loading, setLoading] = useState<boolean>(() => source.kind === 'vault' || source.kind === 'attachment')
  const [failed, setFailed] = useState<boolean>(() => source.kind === 'invalid')
  const [retrySeq, setRetrySeq] = useState(0)

  useEffect(() => {
    let cancelled = false
    if (source.kind === 'external' || source.kind === 'data') {
      setResolvedUrl(source.url)
      setLoading(false)
      setFailed(false)
      return
    }
    if (source.kind === 'invalid') {
      setResolvedUrl(null)
      setLoading(false)
      setFailed(true)
      return
    }
    setLoading(true)
    setFailed(false)
    const req = source.kind === 'attachment'
      ? fetchAttachmentBlobUrl(source.id, source.ref)
      : fetchDocAssetBlobUrl(source.path, source.fromDoc)
    void req
      .then((url) => {
        if (cancelled) return
        setResolvedUrl(url)
        setLoading(false)
        setFailed(false)
      })
      .catch(() => {
        if (cancelled) return
        setResolvedUrl(null)
        setLoading(false)
        setFailed(true)
      })
    return () => { cancelled = true }
  }, [source, retrySeq])

  const baseName = src.includes('/') ? src.slice(src.lastIndexOf('/') + 1) : src
  const displayAlt = alt || title || baseName
  const caption = (title || alt).trim()
  const sizeStyle = width || height
    ? {
        ...(width ? { width: `${width}px`, maxWidth: '100%' } : {}),
        ...(height ? { height: `${height}px`, objectFit: 'contain' as const } : {}),
      }
    : undefined

  const retry = () => {
    if (source.kind === 'vault') invalidateDocAssetUrl(source.path)
    setRetrySeq((n) => n + 1)
  }

  if (inline) {
    if (loading) return <span className="docs-img-inline-ph" aria-label={t('docs.img.loading')}><ImageIcon size={13} aria-hidden /></span>
    if (failed || !resolvedUrl) return <span className="docs-img-inline-err" title={src}><ImageOff size={12} aria-hidden />{displayAlt}</span>
    return (
      <button
        type="button"
        className="docs-img-inline"
        onClick={() => ctx.onPreviewImage?.({ src: resolvedUrl, alt: displayAlt, title, path: src })}
        title={t('docs.img.zoom')}
        aria-label={displayAlt}
      >
        <img src={resolvedUrl} alt={displayAlt} title={title} style={sizeStyle} loading="lazy" onError={() => setFailed(true)} />
      </button>
    )
  }

  if (loading) {
    return (
      <figure className="docs-fig">
        <div className="docs-fig-skel" role="status" aria-label={t('docs.img.loading')}>
          <ImageIcon size={18} strokeWidth={1.6} aria-hidden />
          <span>{t('docs.img.loading')}</span>
        </div>
      </figure>
    )
  }

  if (failed || !resolvedUrl) {
    return (
      <figure className="docs-fig">
        <div className="docs-fig-err" role="img" aria-label={`${t('docs.img.failed')}: ${src}`}>
          <ImageOff size={18} strokeWidth={1.6} aria-hidden />
          <div className="docs-fig-err-body">
            <span>{t('docs.img.failed')}</span>
            <code>{src}</code>
          </div>
          {source.kind !== 'invalid' && (
            <button type="button" className="docs-fig-err-btn" onClick={retry} title={t('docs.img.retry')}>
              <RefreshCw size={12} aria-hidden />
              <span>{t('docs.img.retry')}</span>
            </button>
          )}
          {editable && (
            <button type="button" className="docs-fig-err-btn" data-edit-block="1" title={t('docs.img.editMarkdown')}>
              <Pencil size={12} aria-hidden />
            </button>
          )}
        </div>
        {caption && <figcaption className="docs-fig-cap">{caption}</figcaption>}
      </figure>
    )
  }

  return (
    <figure className="docs-fig">
      <div className="docs-fig-frame">
        <button
          type="button"
          className="docs-fig-btn"
          onClick={() => ctx.onPreviewImage?.({ src: resolvedUrl, alt: displayAlt, title, path: src })}
          title={t('docs.img.zoom')}
          aria-label={`${displayAlt} · ${t('docs.img.zoom')}`}
        >
          <img
            className="docs-fig-img"
            src={resolvedUrl}
            alt={displayAlt}
            title={title}
            style={sizeStyle}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        </button>
        {editable && (
          <button
            type="button"
            className="docs-fig-edit"
            data-edit-block="1"
            title={t('docs.img.editMarkdown')}
            aria-label={t('docs.img.editMarkdown')}
          >
            <Pencil size={13} aria-hidden />
          </button>
        )}
      </div>
      {caption && <figcaption className="docs-fig-cap">{caption}</figcaption>}
    </figure>
  )
}

/* ============================== inline ============================== */
const INLINE_RE = /(`[^`\n]+`)|(\*\*(?:(?!\*\*).)+\*\*)|(~~(?:(?!~~).)+~~)|(!\[\[[^\]\n]+\]\])|(!\[[^\]\n]*\]\([^)\n]+\))|(\[\[[^\]\n]+\]\])|(\[[^\]\n]+\]\([^)\n]+\))|(@(?:due|prio|project|loc|with|remind)\([^)\n]*\))|(\*[^*\s][^*\n]*\*)/g

function resolveInternalHref(rawHref: string, ctx: MdCtx): { path: string; title: string } | null {
  const clean = rawHref.trim().replace(/^<|>$/g, '').split('#')[0]!.split('?')[0]!.trim()
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//')) return null
  const decoded = clean.split('/').map((s) => { try { return decodeURIComponent(s) } catch { return s } }).join('/')
  const direct = decoded.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\.md$/i, '')
  const hit = ctx.resolve(direct)
  if (hit) return hit
  if (ctx.docPath && ctx.docPath.includes('/')) {
    const parent = ctx.docPath.slice(0, ctx.docPath.lastIndexOf('/'))
    const rel = `${parent}/${direct}`
    return ctx.resolve(rel)
  }
  return null
}

export function Inline({ text, ctx }: { text: string; ctx: MdCtx }): ReactNode {
  const t = useT()
  const parts: ReactNode[] = []
  let last = 0, n = 0
  for (const m of text.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0
    if (idx > last) parts.push(text.slice(last, idx))
    const s = m[0]; const key = `${n++}`
    if (m[1]) parts.push(<code key={key} className="docs-code">{s.slice(1, -1)}</code>)
    else if (m[2]) parts.push(<strong key={key}><Inline text={s.slice(2, -2)} ctx={ctx} /></strong>)
    else if (m[3]) parts.push(<del key={key}><Inline text={s.slice(2, -2)} ctx={ctx} /></del>)
    else if (m[4]) {
      const spec = parseObsidianImageSpec(s.slice(3, -2))
      if (spec.target && isImageAssetPath(spec.target)) {
        parts.push(<DocsImage key={key} src={spec.target} alt={spec.alias ?? ''} width={spec.width} height={spec.height} inline ctx={ctx} />)
      } else {
        const hit = ctx.resolve(spec.target)
        const label = (spec.alias ?? hit?.title ?? spec.target).trim()
        parts.push(hit
          ? <button key={key} className="docs-wl" onClick={() => ctx.open(hit.path)}>{label}</button>
          : <span key={key} className="docs-wl docs-wl-missing" title={t('docs.wl.missing', { target: spec.target })}>{label}<span className="sr-only"> ({t('docs.wl.missing', { target: spec.target })})</span></span>)
      }
    } else if (m[5]) {
      const mm = s.match(/^!\[([^\]]*)\]\(([^)]+)\)$/)!
      const { alt, width, height } = parseAltSizeHint(mm[1] ?? '')
      const { src, title } = parseMdImageTarget(mm[2] ?? '')
      parts.push(<DocsImage key={key} src={src} alt={alt} title={title} width={width} height={height} inline ctx={ctx} />)
    } else if (m[6]) {
      const inner = s.slice(2, -2)
      const sepMatch = /\\?[|\uFF5C]/.exec(inner)
      const rawTarget = (sepMatch ? inner.slice(0, sepMatch.index) : inner).trim()
      const alias = sepMatch ? inner.slice(sepMatch.index + sepMatch[0].length).trim() : undefined
      const workerId = normalizeWorkerTarget(rawTarget)
      if (workerId !== undefined) {
        const label = alias || t('docs.worker.viewProcess')
        parts.push(
          <button
            key={key}
            type="button"
            className="docs-wl"
            onClick={() => openWorkerDrawer(workerId, { title: label })}
          >
            {label}
          </button>,
        )
      } else {
        const hit = ctx.resolve(rawTarget)
        const normTarget = normalizeDocTarget(rawTarget)
        const fallbackName = (normTarget ?? rawTarget).split('/').filter(Boolean).pop() ?? rawTarget
        const label = (alias || hit?.title || fallbackName).trim()
        if (hit) {
          parts.push(<button key={key} type="button" className="docs-wl" onClick={() => ctx.open(hit.path)}>{label}</button>)
        } else if (normTarget) {
          parts.push(
            <button
              key={key}
              type="button"
              className="docs-wl docs-wl-missing"
              title={t('docs.wl.missing', { target: normTarget })}
              onClick={() => ctx.open(normTarget)}
            >
              {label}
              <span className="sr-only"> ({t('docs.wl.missing', { target: normTarget })})</span>
            </button>,
          )
        } else {
          parts.push(
            <button
              key={key}
              type="button"
              className="docs-wl docs-wl-missing"
              title={t('docs.wl.invalid', { target: rawTarget })}
              onClick={() => ctx.onInvalidLink?.(rawTarget)}
            >
              {label}
              <span className="sr-only"> ({t('docs.wl.invalid', { target: rawTarget })})</span>
            </button>,
          )
        }
      }
    } else if (m[7]) {
      const mm = s.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!
      const href = mm[2].trim()
      if (/^https?:\/\//i.test(href)) {
        parts.push(<a key={key} href={href} target="_blank" rel="noreferrer">{mm[1]}</a>)
      } else {
        const hit = resolveInternalHref(href, ctx)
        parts.push(hit
          ? <button key={key} className="docs-wl" onClick={() => ctx.open(hit.path)}>{mm[1]}</button>
          : <Fragment key={key}>{mm[1]}</Fragment>)
      }
    } else if (m[8]) parts.push(<span key={key} className="docs-due">{s.slice(s.indexOf('(') + 1, -1)}</span>)
    else parts.push(<em key={key}>{s.slice(1, -1)}</em>)
    last = idx + s.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

/* ============================== agent provenance ============================== */
function AgentWrap({ as: Tag = 'div', mark, from, to, ctx, className, data, children }: { as?: 'div' | 'li' | 'blockquote'; mark: Mark; from: number; to: number; ctx: MdCtx; className?: string; data?: Record<string, string | number>; children: ReactNode }) {
  const t = useT(); const lang = useLang()
  const [hover, setHover] = useState(false)
  const [pin, setPin] = useState(false)
  const open = hover || pin
  const who = mark.isProjectBot ? t('projects.docs.botLabel') : mark.name
  const when = relTime(new Date(NOW.getTime() - mark.min * 60000).toISOString(), lang)
  return (
    <Tag className={cx('docs-ab', className, open && 'is-open')} tabIndex={0} {...data}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onClick={(e) => { if (!(e.target as HTMLElement).closest('button, a')) setPin((p) => !p) }}
      onKeyDown={(e) => { if (e.key === 'Escape') setPin(false); else if (e.key === 'Enter' && e.target === e.currentTarget) setPin((p) => !p) }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPin(false) }}>
      {children}
      <span className="sr-only"> ({t('docs.ab.by', { agent: who, when })})</span>
      {open && (
        <span className="docs-abpop" role="group" aria-label={t('docs.ab.by', { agent: who, when })}>
          <span className="agent-mark"><AiMark size={12} aria-hidden /> {t('docs.ab.by', { agent: who, when })}</span>
          {ctx.onUndoAgent && <Button size="sm" variant="secondary" icon={Undo2} onClick={() => ctx.onUndoAgent!(from, to, who)}>{t('docs.ab.undo')}</Button>}
        </span>
      )}
    </Tag>
  )
}
const Maybe = ({ mark, from, to, ctx, as, className, children }: { mark?: Mark; from: number; to: number; ctx: MdCtx; as?: 'div' | 'li' | 'blockquote'; className?: string; children: ReactNode }) =>
  mark ? <AgentWrap mark={mark} from={from} to={to} ctx={ctx} as={as} className={className}>{children}</AgentWrap> : <>{children}</>

/* ============================== query block ============================== */
export function QueryBlock({ text, ctx, maxItems }: { text: string; ctx?: MdCtx; maxItems?: number }) {
  const { todos, toggleTodo } = useStore(); const t = useT()
  const [verb, ...args] = text.trim().split(/\s+/)
  const kv: Record<string, string> = {}
  for (const a of args) { const i = a.indexOf('='); if (i > 0) kv[a.slice(0, i)] = a.slice(i + 1) }
  // project names may contain spaces: re-join everything between "project=" and the next key
  const pm = text.match(/project=(.+?)(?=\s+\w+=|$)/); if (pm) kv.project = pm[1].trim()
  if (verb !== 'tasks') return <div className="docs-query docs-query-bad" role="alert">{t('docs.query.bad', { verb: verb || '∅' })}</div>
  const today = ymd(0), week = ymd(7)
  const scope = kv.scope === 'direct' ? 'direct' : 'subtree'
  const matchesProject = (x: TodoItem, rawTarget: string): boolean => {
    if (rawTarget === '*') return Boolean(x.projectPath || x.project?.trim())
    const targetPath = rawTarget === 'self' ? ctx?.docPath : (rawTarget.includes('/') ? rawTarget : ctx?.resolve(rawTarget)?.path)
    if (targetPath) {
      const targetDir = projectDirOf(targetPath)
      if (x.projectPath === targetPath || (targetDir && x.projectPath === `${targetDir}/index`)) return true
      if (scope === 'subtree' && x.projectAncestors?.includes(targetPath)) return true
      if (scope === 'subtree' && x.doc?.path && (x.doc.path === targetPath || x.doc.path === targetDir || (targetDir && x.doc.path.startsWith(targetDir + '/')))) return true
      if (rawTarget === 'self') return false
    }
    return x.project === rawTarget
  }
  let list: TodoItem[] = todos.filter((x) => (kv.project ? matchesProject(x, kv.project) : true))
  if (kv.exclude === 'self' && ctx?.docPath) list = list.filter((x) => x.doc?.path !== ctx.docPath)
  const done = kv.done ?? 'false'
  if (done !== 'any') list = list.filter((x) => x.done === (done === 'true'))
  if (kv.by) list = list.filter((x) => x.by === kv.by)
  if (kv.due === 'today') list = list.filter((x) => x.due === today)
  else if (kv.due === 'week') list = list.filter((x) => x.due && x.due >= today && x.due <= week)
  else if (kv.due === 'overdue') list = list.filter((x) => x.due && x.due < today)
  list = [...list].sort((a, b) => (a.due ?? '9').localeCompare(b.due ?? '9'))
  const visibleList = maxItems !== undefined ? list.slice(0, maxItems) : list
  const hiddenCount = Math.max(0, list.length - visibleList.length)
  return (
    <div className="docs-query" role="group" aria-label={t('docs.query.label')}>
      <div className="docs-query-h"><span className="eyebrow">{t('docs.query.label')}</span><code className="docs-code">{text.trim()}</code><span className="faint">{t('docs.query.count', { n: list.length })}</span></div>
      {visibleList.length === 0 && <p className="muted docs-query-empty">{t('docs.query.empty')}</p>}
      <ul className="docs-query-list">
        {visibleList.map((x) => {
          const hasDetail = !!(x.notes || x.acceptance?.length || x.links?.length || x.detailDoc)
          const showProj = !kv.project && Boolean(x.project || x.projectPath)
          const hasActs = Boolean(ctx?.onOpenTodoDetail || ctx?.onStartTodo || ctx?.onOpenTodoSession)
          const hasMeta = Boolean(showProj || x.due || x.by === 'agent' || hasActs)
          const dueText = x.due ? (x.due.slice(0, 4) !== today.slice(0, 4) ? x.due : x.due.slice(5)) : undefined
          return (
            <li key={x.id} className="docs-todo-row">
              <Check_ checked={x.done} onChange={() => toggleTodo(x.id)} label={x.text} />
              <div className="docs-todo-body">
                <div className={cx('docs-todo-title', 'grow', x.done && 'docs-struck')}>
                  {ctx ? <Inline text={x.text} ctx={ctx} /> : x.text}
                  {ctx && x.detailDoc && (
                    <> <button type="button" className="docs-wl docs-todo-link" onClick={() => ctx.open(x.detailDoc!)}>{t('todoDetail.detailLinkLabel')}</button></>
                  )}
                  {ctx && (x.links ?? []).filter((p) => !/^https?:/.test(p)).map((p) => {
                    const hit = ctx.resolve(p)
                    return <Fragment key={p}> <button type="button" className="docs-wl docs-todo-link" onClick={() => ctx.open(hit?.path ?? p)}>{hit?.title ?? p}</button></Fragment>
                  })}
                </div>
                {hasMeta && (
                  <div className="docs-todo-meta">
                    {showProj && (
                      <button
                        type="button"
                        className="docs-todo-proj"
                        onClick={() => { const p = x.projectPath ?? (x.project ? ctx?.resolve(x.project)?.path : undefined) ?? x.doc?.path; if (p && ctx) ctx.open(p) }}
                        title={x.projectPath ?? x.project}
                      >
                        <span>{x.project || x.projectPath?.split('/').pop()}</span>
                      </button>
                    )}
                    {dueText && <span className={cx('docs-due', x.due! < today && !x.done && 'is-late')} title={x.due}>{dueText}</span>}
                    {x.by === 'agent' && <AiMark size={12} className="docs-agent-ic" aria-label={t('common.agent')} />}
                    {hasActs && (
                      <span className="docs-todo-acts">
                        {ctx?.onOpenTodoDetail && (
                          <button type="button" className={cx('docs-todo-detail-btn', hasDetail && 'has-detail')} onClick={() => ctx.onOpenTodoDetail!(x)} aria-label={t('todoDetail.open', { text: x.text })} title={t('todoDetail.title')}>
                            <FileText size={13} aria-hidden />
                          </button>
                        )}
                        {(ctx?.onStartTodo || ctx?.onOpenTodoSession) && (
                          <TodoSessionChip
                            todo={x}
                            onStart={!x.done && ctx?.onStartTodo ? () => ctx.onStartTodo!(x) : undefined}
                            onOpenSession={ctx?.onOpenTodoSession}
                            className="docs-todo-chip"
                          />
                        )}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      {hiddenCount > 0 && (
        <p className="faint wb-list-more">{t('home.list.more', { n: hiddenCount })}</p>
      )}
    </div>
  )
}

/* ============================== render ============================== */
/** Hooks the live editor (LiveDoc.tsx) passes in: every block gets a wrapper carrying its line range, task boxes become real checkboxes. */
export interface LiveHooks {
  onToggleTask: (line: number) => void
  onOpenBlockMenu?: (toLine: number, anchorEl: HTMLElement) => void
}

export function Markdown({ body, ctx }: { body: string; ctx: MdCtx }) {
  // Parse once per body: re-renders for unrelated reasons (store updates, editor keystrokes elsewhere) reuse the blocks.
  const blocks = useMemo(() => parseBlocks(body), [body])
  return <div className="docs-md"><MdBlocks blocks={blocks} ctx={ctx} /></div>
}

export const MdBlocks = memo(function MdBlocks({ blocks, ctx, live }: { blocks: Block[]; ctx: MdCtx; live?: LiveHooks }) {
  const { todos } = useStore()
  const t = useT()
  return (
    <>
      {blocks.map((b) => {
        const el = renderBlock(b)
        const isH1 = b.k === 'h' && b.level === 1
        return live
          ? (
            <div key={b.from} className={cx('docs-live-b', `is-${b.k}`)} data-from={b.from} data-to={b.to} data-kind={b.k === 'h' ? `h${b.level}` : b.k}>
              {!isH1 && live.onOpenBlockMenu && (
                <button
                  type="button"
                  className="docs-block-plus"
                  aria-label={t('docs.block.insert')}
                  title={t('docs.block.insert')}
                  onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
                  onClick={(e) => { e.stopPropagation(); live.onOpenBlockMenu!(b.to, e.currentTarget) }}
                >
                  <Plus size={13} aria-hidden />
                </button>
              )}
              {el}
            </div>
          )
          : (
            <div key={b.from} className={cx('docs-ro-b', `is-${b.k}`)} data-from={b.from} data-to={b.to} data-kind={b.k === 'h' ? `h${b.level}` : b.k}>
              {el}
            </div>
          )
      })}
    </>
  )
  function renderBlock(b: Block): ReactNode {
    switch (b.k) {
      case 'h': { const H = `h${Math.min(6, b.level + 1)}` as 'h2'; return <Maybe mark={b.mark} from={b.from} to={b.to} ctx={ctx}><H className={cx('docs-h', `docs-h${b.level}`)} data-heading-line={b.from}><Inline text={b.text} ctx={ctx} /></H></Maybe> }
      case 'p': return <Maybe mark={b.mark} from={b.from} to={b.to} ctx={ctx}><p className="docs-p">{b.lines.map((l, li) => <Fragment key={li}>{li > 0 && <br />}<Inline text={l} ctx={ctx} /></Fragment>)}</p></Maybe>
      case 'image': return (
        <Maybe mark={b.mark} from={b.from} to={b.to} ctx={ctx}>
          <DocsImage src={b.src} alt={b.alt} title={b.title} width={b.width} height={b.height} editable={Boolean(live)} ctx={ctx} />
        </Maybe>
      )
      case 'hr': return <hr className="hr" />
      case 'code': return <pre className="docs-pre scroll-x" tabIndex={live ? undefined : 0}><code>{b.text}</code></pre>
      case 'query': return <QueryBlock text={b.text} ctx={ctx} />
      case 'list': {
        const cls = cx('docs-list', b.items.some((x) => x.task) && 'docs-tasks')
        const items = b.items.map((it) => {
              const matchedTodo = it.task && ctx.docPath ? todos.find((x) => x.doc?.path === ctx.docPath && x.doc?.line === it.line + 1) : undefined
              const hasInlineDetail = matchedTodo?.detailDoc ? it.text.includes(`[[${matchedTodo.detailDoc}`) : false
              const extraLinks = (matchedTodo?.links ?? []).filter((p) => !/^https?:/.test(p) && !it.text.includes(`[[${p}`))
              const hasDetail = !!(matchedTodo && (matchedTodo.notes || matchedTodo.acceptance?.length || matchedTodo.links?.length || matchedTodo.detailDoc))
              const box = it.task && (live
                ? <button type="button" className={cx('docs-cb', 'is-live', it.done && 'is-done')} role="checkbox" aria-checked={!!it.done} aria-label={t(it.done ? 'docs.task.done' : 'docs.task.open') + ' · ' + it.text.replace(/\s*@\w+\([^)\n]*\)/g, '').trim()}
                    onClick={() => live.onToggleTask(it.line)}>{it.done && <Check size={12} strokeWidth={3} aria-hidden />}</button>
                : <span className={cx('docs-cb', it.done && 'is-done')} role="img" aria-label={t(it.done ? 'docs.task.done' : 'docs.task.open')}>{it.done && <Check size={12} strokeWidth={3} aria-hidden />}</span>)
              const hasTaskActions = Boolean(matchedTodo && (ctx.onOpenTodoDetail || ctx.onStartTodo || ctx.onOpenTodoSession))
              const inner = (
                <>
                  {box}
                  <span className={cx('docs-li-t', it.task && 'grow', it.done && 'docs-struck')}>
                    <Inline text={it.text} ctx={ctx} />
                    {matchedTodo?.detailDoc && !hasInlineDetail && (
                      <> <button type="button" className="docs-wl docs-todo-link" onClick={() => ctx.open(matchedTodo.detailDoc!)}>{t('todoDetail.detailLinkLabel')}</button></>
                    )}
                    {extraLinks.map((p) => {
                      const hit = ctx.resolve(p)
                      return <Fragment key={p}> <button type="button" className="docs-wl docs-todo-link" onClick={() => ctx.open(hit?.path ?? p)}>{hit?.title ?? p}</button></Fragment>
                    })}
                  </span>
                  {hasTaskActions && (
                    <span className="docs-li-acts">
                      {matchedTodo && ctx.onOpenTodoDetail && (
                        <button type="button" className={cx('docs-todo-detail-btn', hasDetail && 'has-detail')} onClick={() => ctx.onOpenTodoDetail!(matchedTodo)} aria-label={t('todoDetail.open', { text: matchedTodo.text })} title={t('todoDetail.title')}>
                          <FileText size={13} aria-hidden />
                        </button>
                      )}
                      {matchedTodo && (ctx.onStartTodo || ctx.onOpenTodoSession) && (
                        <TodoSessionChip
                          todo={matchedTodo}
                          onStart={!matchedTodo.done && ctx.onStartTodo ? () => ctx.onStartTodo!(matchedTodo) : undefined}
                          onOpenSession={ctx.onOpenTodoSession}
                          className="docs-todo-chip"
                        />
                      )}
                    </span>
                  )}
                </>
              )
              const liCls = cx('docs-li', `docs-d${it.depth}`, it.task && 'is-task')
              const data: Record<string, string | number> = { 'data-from': it.line, 'data-to': it.line, 'data-kind': 'li' }
              return it.mark
                ? <AgentWrap key={it.line} as="li" mark={it.mark} from={it.line} to={it.line} ctx={ctx} className={liCls} data={data}>{inner}</AgentWrap>
                : <li key={it.line} className={liCls} {...data}>{inner}</li>
            })
        return b.ordered ? <ol className={cls} start={b.items[0]?.num}>{items}</ol> : <ul className={cls}>{items}</ul>
      }
      case 'quote': {
        const Ic = b.callout === 'agent' ? AiMark : b.callout === 'warn' ? TriangleAlert : Info
        const content = (
          <>
            {b.callout && <div className="docs-callout-t"><Ic size={14} aria-hidden /> <span>{b.title ?? t(`docs.callout.${b.callout}`)}</span></div>}
            {b.paras.map((p, pi) => <p key={pi} className="docs-p">{p.map((l, li) => <Fragment key={li}>{li > 0 && <br />}<Inline text={l} ctx={ctx} /></Fragment>)}</p>)}
          </>
        )
        const cls = cx('docs-quote', b.callout && `docs-callout docs-callout-${b.callout}`)
        return b.mark
          ? <AgentWrap as="blockquote" mark={b.mark} from={b.from} to={b.to} ctx={ctx} className={cls}>{content}</AgentWrap>
          : <blockquote className={cls}>{content}</blockquote>
      }
      case 'table':
        return (
          <Maybe mark={b.mark} from={b.from} to={b.to} ctx={ctx}>
            <div className="docs-tablewrap scroll-x" tabIndex={live ? undefined : 0} role="region" aria-label={t('docs.table')}>
              <table className="docs-table"><thead><tr>{b.head.map((c, ci) => <th key={ci} style={b.align?.[ci] ? { textAlign: b.align[ci] } : undefined}><Inline text={c} ctx={ctx} /></th>)}</tr></thead>
                <tbody>{b.rows.map((r, ri) => <tr key={ri}>{r.map((c, ci) => <td key={ci} style={b.align?.[ci] ? { textAlign: b.align[ci] } : undefined}><Inline text={c} ctx={ctx} /></td>)}</tr>)}</tbody></table>
            </div>
          </Maybe>
        )
    }
  }
})
