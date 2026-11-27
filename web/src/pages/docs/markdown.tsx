// A small Markdown renderer written for the docs page (no dependency).
// Supports: headings, paragraphs, ordered/unordered/task lists, quotes, callouts ([!agent] / [!info] / [!warn]),
// inline code, code fences, bold/italic, [[wikilinks]], [links](url), tables, ```query blocks (live tasks from the store),
// and agent provenance markers  <!-- agent:名字@35m -->  which are hidden and shown as a purple bar + "written by … · undo".
import { Fragment, useState, type ReactNode } from 'react'
import { Undo2 } from 'lucide-react'
import { Check, Info, AiMark, TriangleAlert } from '../../ui/icons'
import type { TodoItem } from '../../data/types'
import { NOW, ymd } from '../../lib/clock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, Check_, cx } from '../../ui'
import { MARK_RE, parseFrontmatter } from './validate'
import { fenceClose, fenceOpen } from '../../lib/mdCore'

export interface MdCtx {
  resolve: (target: string) => { path: string; title: string } | null
  open: (path: string) => void
  /** Provided only in reading mode: removes the lines an agent wrote. */
  onUndoAgent?: (from: number, to: number, agent: string) => void
}

interface Mark { name: string; min: number }
const UNIT: Record<string, number> = { m: 1, h: 60, d: 1440 }
// machine comments of Markdown-native todos / events (lib/mdTodos.ts, lib/mdEvents.ts) are data, not prose: never rendered
const MACHINE_RE = /\s*<!--\s*(?:todo|event):[\s\S]*?-->/g
const takeMark = (line: string): { text: string; mark?: Mark } => {
  line = line.replace(MACHINE_RE, '')
  const m = line.match(MARK_RE)
  return m ? { text: line.replace(MARK_RE, ''), mark: { name: m[1], min: +m[2] * UNIT[m[3]] } } : { text: line }
}

/* ============================== parsing ============================== */
interface ListItem { text: string; depth: number; task?: boolean; done?: boolean; mark?: Mark; line: number; ordered: boolean }
type Block =
  | { k: 'h'; level: number; text: string; mark?: Mark; from: number; to: number }
  | { k: 'p'; lines: string[]; mark?: Mark; from: number; to: number }
  | { k: 'list'; items: ListItem[]; ordered: boolean }
  | { k: 'quote'; callout?: 'agent' | 'info' | 'warn'; title?: string; paras: string[][]; mark?: Mark; from: number; to: number }
  | { k: 'code'; lang: string; text: string }
  | { k: 'query'; text: string }
  | { k: 'table'; head: string[]; rows: string[][]; mark?: Mark; from: number; to: number }
  | { k: 'hr' }

const isTableSep = (s: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(s) && s.includes('-')
const cells = (s: string) => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const startsBlock = (s: string) => /^(#{1,6}\s|\s*```|\s*>|\s*([-*+]|\d+[.)])\s)/.test(s)

export function parseBlocks(body: string): Block[] {
  const lines = body.split('\n')
  const fm = parseFrontmatter(body)
  let i = fm && 'end' in fm ? fm.end + 1 : 0
  const out: Block[] = []
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    const fo = fenceOpen(line)
    if (fo) {
      const buf: string[] = []; i++
      while (i < lines.length && !fenceClose(lines[i], fo.len)) buf.push(lines[i++])
      i++
      out.push(fo.info === 'query' ? { k: 'query', text: buf.join('\n') } : { k: 'code', lang: fo.info, text: buf.join('\n') })
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) { const { text, mark } = takeMark(h[2]); out.push({ k: 'h', level: h[1].length, text, mark, from: i, to: i }); i++; continue }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { out.push({ k: 'hr' }); i++; continue }

    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const from = i; const head = cells(line); i += 2
      const rows: string[][] = []; let mark: Mark | undefined
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { const r = takeMark(lines[i]); mark = r.mark ?? mark; rows.push(cells(r.text)); i++ }
      out.push({ k: 'table', head, rows, mark, from, to: i - 1 }); continue
    }
    if (/^\s*>/.test(line)) {
      const from = i; const raw: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) raw.push(lines[i++].replace(/^\s*>\s?/, ''))
      let callout: 'agent' | 'info' | 'warn' | undefined, title: string | undefined
      const c = raw[0].match(/^\[!(agent|info|warn)\]\s*(.*)$/i)
      if (c) { callout = c[1].toLowerCase() as typeof callout; title = c[2].trim() || undefined; raw.shift() }
      let mark: Mark | undefined; const paras: string[][] = [[]]
      for (const r of raw) { const x = takeMark(r); mark = x.mark ?? mark; if (!x.text.trim()) { if (paras[paras.length - 1].length) paras.push([]) } else paras[paras.length - 1].push(x.text) }
      out.push({ k: 'quote', callout, title, paras: paras.filter((p) => p.length), mark, from, to: i - 1 }); continue
    }
    if (LIST_RE.test(line)) {
      const items: ListItem[] = []
      const ordered = /^\s*\d/.test(line)
      while (i < lines.length && LIST_RE.test(lines[i])) {
        const m = lines[i].match(LIST_RE)!
        let { text, mark } = takeMark(m[3]); let task: boolean | undefined, done: boolean | undefined
        const tk = text.match(/^\[( |x|X)\]\s+(.*)$/)
        if (tk) { task = true; done = tk[1].toLowerCase() === 'x'; text = tk[2] }
        items.push({ text, depth: Math.min(3, Math.floor(m[1].length / 2)), task, done, mark, line: i, ordered: /\d/.test(m[2]) })
        i++
      }
      out.push({ k: 'list', items, ordered }); continue
    }
    // paragraph: consecutive lines; a line that carries an agent marker closes the paragraph
    const from = i; const buf: string[] = []; let mark: Mark | undefined
    while (i < lines.length && lines[i].trim() && !(buf.length && (startsBlock(lines[i]) || (lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))))) {
      const x = takeMark(lines[i]); buf.push(x.text); i++
      if (x.mark) { mark = x.mark; break }
    }
    out.push({ k: 'p', lines: buf, mark, from, to: i - 1 })
  }
  return out
}

/* ============================== inline ============================== */
const INLINE_RE = /(`[^`\n]+`)|(\*\*(?:(?!\*\*).)+\*\*)|(\[\[[^\]\n]+\]\])|(\[[^\]\n]+\]\([^)\n]+\))|(@(?:due|prio|project|loc|with|remind)\([^)\n]*\))|(\*[^*\s][^*\n]*\*)/g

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
    else if (m[3]) {
      const [target, alias] = s.slice(2, -2).split('|'); const hit = ctx.resolve(target.trim()); const label = (alias ?? hit?.title ?? target).trim()
      parts.push(hit
        ? <button key={key} className="docs-wl" onClick={() => ctx.open(hit.path)}>{label}</button>
        : <span key={key} className="docs-wl docs-wl-missing" title={t('docs.wl.missing', { target: target.trim() })}>{label}<span className="sr-only"> ({t('docs.wl.missing', { target: target.trim() })})</span></span>)
    } else if (m[4]) {
      const mm = s.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!
      parts.push(/^https?:/.test(mm[2]) ? <a key={key} href={mm[2]} target="_blank" rel="noreferrer">{mm[1]}</a> : <Fragment key={key}>{mm[1]}</Fragment>)
    } else if (m[5]) parts.push(<span key={key} className="docs-due">{s.slice(s.indexOf('(') + 1, -1)}</span>)
    else parts.push(<em key={key}>{s.slice(1, -1)}</em>)
    last = idx + s.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

/* ============================== agent provenance ============================== */
function AgentWrap({ as: Tag = 'div', mark, from, to, ctx, className, children }: { as?: 'div' | 'li' | 'blockquote'; mark: Mark; from: number; to: number; ctx: MdCtx; className?: string; children: ReactNode }) {
  const t = useT(); const lang = useLang()
  const [hover, setHover] = useState(false)
  const [pin, setPin] = useState(false)
  const open = hover || pin
  const when = relTime(new Date(NOW.getTime() - mark.min * 60000).toISOString(), lang)
  return (
    <Tag className={cx('docs-ab', className, open && 'is-open')} tabIndex={0}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onClick={(e) => { if (!(e.target as HTMLElement).closest('button, a')) setPin((p) => !p) }}
      onKeyDown={(e) => { if (e.key === 'Escape') setPin(false); else if (e.key === 'Enter' && e.target === e.currentTarget) setPin((p) => !p) }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPin(false) }}>
      {children}
      <span className="sr-only"> ({t('docs.ab.by', { agent: mark.name, when })})</span>
      {open && (
        <span className="docs-abpop" role="group" aria-label={t('docs.ab.by', { agent: mark.name, when })}>
          <span className="agent-mark"><AiMark size={12} aria-hidden /> {t('docs.ab.by', { agent: mark.name, when })}</span>
          {ctx.onUndoAgent && <Button size="sm" variant="secondary" icon={Undo2} onClick={() => ctx.onUndoAgent!(from, to, mark.name)}>{t('docs.ab.undo')}</Button>}
        </span>
      )}
    </Tag>
  )
}
const Maybe = ({ mark, from, to, ctx, as, className, children }: { mark?: Mark; from: number; to: number; ctx: MdCtx; as?: 'div' | 'li' | 'blockquote'; className?: string; children: ReactNode }) =>
  mark ? <AgentWrap mark={mark} from={from} to={to} ctx={ctx} as={as} className={className}>{children}</AgentWrap> : <>{children}</>

/* ============================== query block ============================== */
export function QueryBlock({ text }: { text: string }) {
  const { todos, toggleTodo } = useStore(); const t = useT()
  const [verb, ...args] = text.trim().split(/\s+/)
  const kv: Record<string, string> = {}
  for (const a of args) { const i = a.indexOf('='); if (i > 0) kv[a.slice(0, i)] = a.slice(i + 1) }
  // project names may contain spaces: re-join everything between "project=" and the next key
  const pm = text.match(/project=(.+?)(?=\s+\w+=|$)/); if (pm) kv.project = pm[1].trim()
  if (verb !== 'tasks') return <div className="docs-query docs-query-bad" role="alert">{t('docs.query.bad', { verb: verb || '∅' })}</div>
  const today = ymd(0), week = ymd(7)
  let list: TodoItem[] = todos.filter((x) => (kv.project ? x.project === kv.project : true))
  const done = kv.done ?? 'false'
  if (done !== 'any') list = list.filter((x) => x.done === (done === 'true'))
  if (kv.by) list = list.filter((x) => x.by === kv.by)
  if (kv.due === 'today') list = list.filter((x) => x.due === today)
  else if (kv.due === 'week') list = list.filter((x) => x.due && x.due >= today && x.due <= week)
  else if (kv.due === 'overdue') list = list.filter((x) => x.due && x.due < today)
  list = [...list].sort((a, b) => (a.due ?? '9').localeCompare(b.due ?? '9'))
  return (
    <div className="docs-query" role="group" aria-label={t('docs.query.label')}>
      <div className="docs-query-h"><span className="eyebrow">{t('docs.query.label')}</span><code className="docs-code">{text.trim()}</code><span className="faint">{t('docs.query.count', { n: list.length })}</span></div>
      {list.length === 0 && <p className="muted docs-query-empty">{t('docs.query.empty')}</p>}
      <ul className="docs-query-list">
        {list.map((x) => (
          <li key={x.id}>
            <Check_ checked={x.done} onChange={() => toggleTodo(x.id)} label={x.text} />
            <span className={cx('grow', x.done && 'docs-struck')}>{x.text}</span>
            {x.due && <span className={cx('docs-due', x.due < today && !x.done && 'is-late')}>{x.due.slice(5)}</span>}
            {x.by === 'agent' && <AiMark size={12} className="docs-agent-ic" aria-label={t('common.agent')} />}
          </li>
        ))}
      </ul>
    </div>
  )
}

/* ============================== render ============================== */
export function Markdown({ body, ctx }: { body: string; ctx: MdCtx }) {
  const t = useT()
  const blocks = parseBlocks(body)
  return (
    <div className="docs-md">
      {blocks.map((b, bi) => {
        switch (b.k) {
          case 'h': { const H = `h${Math.min(6, b.level + 1)}` as 'h2'; return <Maybe key={bi} mark={b.mark} from={b.from} to={b.to} ctx={ctx}><H className={cx('docs-h', `docs-h${b.level}`)}><Inline text={b.text} ctx={ctx} /></H></Maybe> }
          case 'p': return <Maybe key={bi} mark={b.mark} from={b.from} to={b.to} ctx={ctx}><p className="docs-p">{b.lines.map((l, li) => <Fragment key={li}>{li > 0 && <br />}<Inline text={l} ctx={ctx} /></Fragment>)}</p></Maybe>
          case 'hr': return <hr key={bi} className="hr" />
          case 'code': return <pre key={bi} className="docs-pre scroll-x" tabIndex={0}><code>{b.text}</code></pre>
          case 'query': return <QueryBlock key={bi} text={b.text} />
          case 'list': {
            const L = (b.ordered ? 'ol' : 'ul') as 'ul'
            return (
              <L key={bi} className={cx('docs-list', b.items.some((x) => x.task) && 'docs-tasks')}>
                {b.items.map((it, ii) => {
                  const inner = (
                    <>
                      {it.task && <span className={cx('docs-cb', it.done && 'is-done')} role="img" aria-label={t(it.done ? 'docs.task.done' : 'docs.task.open')}>{it.done && <Check size={12} strokeWidth={3} aria-hidden />}</span>}
                      <span className={cx('docs-li-t', it.done && 'docs-struck')}><Inline text={it.text} ctx={ctx} /></span>
                    </>
                  )
                  const cls = cx('docs-li', `docs-d${it.depth}`, it.task && 'is-task')
                  return it.mark
                    ? <AgentWrap key={ii} as="li" mark={it.mark} from={it.line} to={it.line} ctx={ctx} className={cls}>{inner}</AgentWrap>
                    : <li key={ii} className={cls}>{inner}</li>
                })}
              </L>
            )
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
              ? <AgentWrap key={bi} as="blockquote" mark={b.mark} from={b.from} to={b.to} ctx={ctx} className={cls}>{content}</AgentWrap>
              : <blockquote key={bi} className={cls}>{content}</blockquote>
          }
          case 'table':
            return (
              <Maybe key={bi} mark={b.mark} from={b.from} to={b.to} ctx={ctx}>
                <div className="docs-tablewrap scroll-x" tabIndex={0} role="region" aria-label={t('docs.table')}>
                  <table className="docs-table"><thead><tr>{b.head.map((c, ci) => <th key={ci}><Inline text={c} ctx={ctx} /></th>)}</tr></thead>
                    <tbody>{b.rows.map((r, ri) => <tr key={ri}>{r.map((c, ci) => <td key={ci}><Inline text={c} ctx={ctx} /></td>)}</tr>)}</tbody></table>
                </div>
              </Maybe>
            )
        }
      })}
    </div>
  )
}
