// Building blocks for the docs page: tree, search, home, about panel, editor.
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookOpen, Briefcase, FileQuestion, FolderOpen, Heart, History, ListChecks, ScrollText, Scale, SearchX, UserRound, type LucideIcon } from 'lucide-react'
import { CalendarDays, ChevronDown, ChevronRight, FileText, Folder, Lock, Search, Settings, AiMark, X } from '../../ui/icons'
import type { DocNode } from '../../data/types'
import { NOW } from '../../lib/clock'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, EmptyState, Kbd, Segmented, cx } from '../../ui'
import { Markdown, type MdCtx } from './markdown'
import type { Revision } from './data'
import type { AgentAccess } from '../../lib/api/docBackend'
import { validate, type Issue } from './validate'

/* ---------- shared helpers ---------- */
export interface Flat { node: DocNode; trail: DocNode[] }
export const flatten = (nodes: DocNode[], trail: DocNode[] = []): Flat[] =>
  nodes.filter((n) => n.zone !== 'sealed').flatMap((n) => [{ node: n, trail }, ...(n.children ? flatten(n.children, [...trail, n]) : [])])

/** Store timestamps are local `YYYY-MM-DDTHH:mm:ss` strings (no zone). */
export const parseStamp = (s?: string) => (s ? new Date(s) : undefined)
export const agoMin = (s?: string) => { const d = parseStamp(s); return d ? Math.max(0, Math.round((NOW.getTime() - d.getTime()) / 60000)) : 0 }
export const isoAgo = (min: number) => new Date(NOW.getTime() - min * 60000).toISOString()

const TYPE_ICON: Record<string, LucideIcon> = { folder: Folder, project: Briefcase, 'project-log': ScrollText, 'project-decisions': Scale, daily: CalendarDays, 'review-week': CalendarDays, 'review-month': CalendarDays, memory: AiMark, person: UserRound, paper: BookOpen, tasks: ListChecks, area: Heart, system: ScrollText, note: FileText }
export const typeIcon = (type: string) => TYPE_ICON[type] ?? FileText
export const typeLabel = (t: TFn, type: string) => { const k = `docs.type.${type}`; const s = t(k); return s === k ? type : s }

export function ZoneMark({ zone, size = 12 }: { zone: DocNode['zone']; size?: number }) {
  const t = useT()
  if (zone === 'personal') return <Lock size={size} className="docs-zone-ic" role="img" aria-label={t('docs.zone.personal')} />
  if (zone === 'system') return <Settings size={size} className="docs-zone-ic" role="img" aria-label={t('docs.zone.system')} />
  return null
}

/* ---------- search box ---------- */
export const SearchBox = forwardRef<HTMLInputElement, { value: string; onChange: (v: string) => void }>(function SearchBox({ value, onChange }, ref) {
  const t = useT()
  const inner = useRef<HTMLInputElement>(null)
  useImperativeHandle(ref, () => inner.current!)
  return (
    <div className="docs-search">
      <Search size={16} aria-hidden />
      <input ref={inner} className="docs-search-in" type="search" value={value} placeholder={t('docs.search.ph')} aria-label={t('docs.search.label')} onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') { onChange(''); inner.current?.blur() } }} />
      {value ? <button className="docs-search-x" onClick={() => { onChange(''); inner.current?.focus() }} aria-label={t('docs.search.clear')}><X size={14} aria-hidden /></button> : <Kbd>/</Kbd>}
    </div>
  )
})

/* ---------- tree ---------- */
export function Tree({ nodes, current, open, toggle, onOpen, onContextMenu, recentAgent, iconOf }: { nodes: DocNode[]; current?: string; open: Set<string>; toggle: (p: string) => void; onOpen: (p: string) => void; onContextMenu?: (e: React.MouseEvent, n: DocNode) => void; recentAgent: (n: DocNode) => boolean; iconOf?: (n: DocNode) => LucideIcon | undefined }) {
  const t = useT()
  const visible = nodes.filter((n) => n.zone !== 'sealed')
  const hasAgent = (n: DocNode): boolean => recentAgent(n) || !!n.children?.some(hasAgent)
  const row = (n: DocNode, depth: number): ReactNode => {
    const isFolder = n.type === 'folder'
    const kids = (n.children ?? []).filter((c) => c.zone !== 'sealed')
    const expanded = open.has(n.path)
    const Ic = isFolder ? (iconOf?.(n) ?? (expanded ? FolderOpen : Folder)) : (iconOf?.(n) ?? typeIcon(n.type))
    const dot = isFolder ? (!expanded && hasAgent(n)) : recentAgent(n)
    return (
      <li key={n.id} role="none">
        <div className={cx('docs-trow', current === n.path && 'is-cur')} style={{ ['--depth' as string]: depth }}
          onContextMenu={onContextMenu ? (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(e, n) } : undefined}>
          {kids.length ? (
            <button className="docs-tchev" onClick={() => toggle(n.path)} aria-label={t(expanded ? 'docs.tree.collapse' : 'docs.tree.expand', { name: n.title })} aria-expanded={expanded}>
              {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            </button>
          ) : <span className="docs-tchev docs-tchev-0" aria-hidden />}
          <button className="docs-tlabel" role="treeitem" aria-selected={current === n.path} aria-current={current === n.path ? 'page' : undefined} aria-expanded={kids.length ? expanded : undefined}
            aria-label={isFolder ? t(expanded ? 'docs.tree.collapse' : 'docs.tree.expand', { name: n.title }) : n.title}
            onClick={() => { if (isFolder) toggle(n.path); else onOpen(n.path) }}
            onDoubleClick={isFolder ? () => onOpen(n.path) : undefined}>
            <Ic size={16} strokeWidth={1.75} aria-hidden />
            <span className="clamp-1">{n.title}</span>
            <ZoneMark zone={n.zone} />
            {dot && <span className="docs-adot" role="img" aria-label={t('docs.tree.agentDot')}>•</span>}
          </button>
        </div>
        {kids.length > 0 && expanded && <ul role="group" className="docs-tlist">{kids.map((c) => row(c, depth + 1))}</ul>}
      </li>
    )
  }
  return <ul role="tree" aria-label={t('docs.tree.label')} className="docs-tlist docs-troot">{visible.map((n) => row(n, 0))}</ul>
}

/* ---------- doc rows (home / folder) ---------- */
export function DocRow({ flat, by, ago, agent, onOpen }: { flat: Flat; by: 'human' | 'agent'; ago: number; agent?: string; onOpen: () => void }) {
  const t = useT(); const lang = useLang()
  const n = flat.node; const Ic = typeIcon(n.type)
  const crumb = flat.trail.length ? flat.trail.map((x) => x.title).join(' / ') : typeLabel(t, n.type)
  return (
    <button className="list-row docs-row" onClick={onOpen}>
      <span className={cx('tile tile-md', by === 'agent' && 'tile-agent')}><Ic size={18} strokeWidth={1.75} aria-hidden /></span>
      <span className="grow"><span className="clamp-1 docs-row-t">{n.title}<ZoneMark zone={n.zone} /></span><span className="sub clamp-1">{crumb}</span></span>
      <span className="docs-row-meta">
        {by === 'agent' ? <span className="agent-mark"><AiMark size={12} aria-hidden />{agent ?? t('common.agent')}</span> : <span className="muted"><UserRound size={12} aria-hidden /> {t('common.you')}</span>}
        <span className="faint">{relTime(isoAgo(ago), lang)}</span>
      </span>
    </button>
  )
}

export function ZoneGuide() {
  const t = useT()
  const rows: { z: 'open' | 'personal' | 'system'; ic: ReactNode }[] = [
    { z: 'open', ic: <Folder size={18} aria-hidden /> }, { z: 'personal', ic: <Lock size={18} aria-hidden /> }, { z: 'system', ic: <Settings size={18} aria-hidden /> },
  ]
  return (
    <ul className="docs-zones">
      {rows.map((r) => (
        <li key={r.z}><span className="tile tile-md">{r.ic}</span>
          <span><strong>{t(`docs.zone.${r.z}`)}</strong><span className="muted docs-zone-d">{t(`docs.zone.${r.z}.desc`)}</span></span></li>
      ))}
    </ul>
  )
}

/* ---------- search results ---------- */
export interface Hit { path: string; title: string; type: string; zone: DocNode['zone']; inTitle: boolean; snippet?: { pre: string; hit: string; post: string }; line?: number }
export function SearchResults({ q, hits, onOpen, onClear }: { q: string; hits: Hit[]; onOpen: (p: string) => void; onClear: () => void }) {
  const t = useT()
  if (!hits.length) return <EmptyState icon={SearchX} title={t('docs.search.none', { q })} body={t('docs.search.noneBody')} action={<Button onClick={onClear}>{t('docs.search.clear')}</Button>} />
  const mark = (s: string) => { const i = s.toLowerCase().indexOf(q.trim().toLowerCase()); return i < 0 ? s : <>{s.slice(0, i)}<mark className="docs-mark">{s.slice(i, i + q.trim().length)}</mark>{s.slice(i + q.trim().length)}</> }
  return (
    <div className="docs-results">
      <p className="faint docs-results-n" aria-live="polite">{t('docs.search.count', { n: hits.length, q })}</p>
      <div className="list docs-flat">
        {hits.map((h) => {
          const Ic = typeIcon(h.type)
          return (
            <button key={h.path} className="list-row docs-hit" onClick={() => onOpen(h.path)}>
              <span className="tile tile-md"><Ic size={18} strokeWidth={1.75} aria-hidden /></span>
              <span className="grow"><span className="docs-row-t clamp-1">{mark(h.title)}<ZoneMark zone={h.zone} /></span>
                {h.snippet && <span className="docs-snip clamp-2">{h.snippet.pre}<mark className="docs-mark">{h.snippet.hit}</mark>{h.snippet.post}</span>}
                <span className="faint docs-hit-p">{h.path}{h.line ? ` · ${t('docs.line', { n: h.line })}` : ''}</span></span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function NotFound({ path, onHome }: { path: string; onHome: () => void }) {
  const t = useT()
  return <EmptyState icon={FileQuestion} title={t('docs.nf.title')} body={t('docs.nf.body', { path })} action={<Button variant="primary" onClick={onHome}>{t('docs.nf.home')}</Button>} />
}

/* ---------- about panel ---------- */
export function AboutPanel({ node, zone, backlinks, revs, access, onAccessChange, onOpen, hideTitle }: { node: DocNode; zone: DocNode['zone']; backlinks: Flat[]; revs: Revision[]; access?: AgentAccess; onAccessChange?: (a: AgentAccess) => void; onOpen: (p: string) => void; hideTitle?: boolean }) {
  const t = useT(); const lang = useLang()
  const authors = useMemo(() => { const seen = new Map<string, boolean>(); revs.forEach((r) => { if (!seen.has(r.by)) seen.set(r.by, r.agent) }); return [...seen.entries()].slice(0, 4) }, [revs])
  return (
    <div className="stack gap-5 docs-about-in">
      {!hideTitle && <h3 className="docs-about-h">{t('docs.about.title')}</h3>}
      <section aria-label={t('docs.about.zone')}>
        <div className="eyebrow">{t('docs.about.zone')}</div>
        <div className="docs-about-b">
          <div className="row gap-2">{zone === 'personal' ? <Lock size={14} aria-hidden /> : zone === 'system' ? <Settings size={14} aria-hidden /> : <Folder size={14} aria-hidden />}<strong>{t(`docs.zone.${zone}`)}</strong></div>
          <p className="muted">{t(`docs.perm.${zone}`)}</p>
          <label className="stack gap-1 docs-agent-access">
            <span className="faint">{t('docs.about.agentAccess')}</span>
            <select className="select" value={access ?? 'open'} onChange={(e) => onAccessChange?.(e.target.value as AgentAccess)} aria-label={t('docs.about.agentAccess')}>
              <option value="open">{t('docs.about.agentAccess.open')}</option>
              <option value="read">{t('docs.about.agentAccess.read')}</option>
            </select>
            <span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>{t('docs.about.agentAccessHint')}</span>
          </label>
        </div>
      </section>
      <section aria-label={t('docs.about.authors')}>
        <div className="eyebrow">{t('docs.about.authors')}</div>
        <div className="row gap-2 wrap docs-about-b">
          {authors.map(([name, agent]) => <span key={name} className={cx('docs-about-who', agent && 'is-agent')}>{agent ? <AiMark size={12} aria-hidden /> : <UserRound size={12} aria-hidden />}{name}</span>)}
        </div>
      </section>
      <section aria-label={t('docs.about.backlinks')}>
        <div className="eyebrow">{t('docs.about.backlinks')}</div>
        {backlinks.length ? (
          <ul className="docs-about-list">{backlinks.map((b) => <li key={b.node.path}><button className="docs-wl docs-bl" onClick={() => onOpen(b.node.path)}>{b.node.title}</button></li>)}</ul>
        ) : <p className="faint docs-about-b">{t('docs.about.noBacklinks')}</p>}
      </section>
      <section aria-label={t('docs.about.history')}>
        <div className="eyebrow row gap-1"><History size={12} aria-hidden /> {t('docs.about.history')}</div>
        <ol className="docs-rev">
          {revs.map((r, i) => (
            <li key={i} className={cx(r.agent && 'is-agent')}>
              <span className="docs-rev-t"><span className={r.agent ? 'agent-mark' : 'muted'}>{r.by}</span> <span className="faint">· {relTime(r.at ?? isoAgo(r.ago), lang)}</span></span>
              <span className="docs-rev-s">{r.summary}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  )
}

/* ---------- editor ---------- */
export function Editor({ phone, title, body, draft, setDraft, attempted, issues, onSave, onDiscard, ctx, dirty }: {
  phone: boolean; title: string; body: string; draft: string; setDraft: (v: string) => void; attempted: boolean; issues: Issue[]; onSave: () => void; onDiscard: () => void; ctx: MdCtx; dirty: boolean
}) {
  const t = useT()
  const ta = useRef<HTMLTextAreaElement>(null)
  const gut = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<'edit' | 'preview'>('edit')
  const lineCount = draft.split('\n').length
  const errLines = useMemo(() => new Set(issues.map((i) => i.line)), [issues])
  const jump = (line: number) => {
    const go = () => {
      const el = ta.current; if (!el) return
      const ls = draft.split('\n'); const start = ls.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0)
      el.focus(); el.setSelectionRange(start, start + (ls[line - 1]?.length ?? 0))
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 21
      el.scrollTop = Math.max(0, (line - 3) * lh)
    }
    if (tab !== 'edit') { setTab('edit'); window.setTimeout(go, 30) } else go()
  }
  useEffect(() => { ta.current?.focus() }, [])
  const ed = (
    <div className="docs-ed">
      <div className="docs-gutter" ref={gut} aria-hidden><div>{Array.from({ length: lineCount }, (_, i) => <span key={i} className={cx(errLines.has(i + 1) && 'is-err')}>{i + 1}</span>)}</div></div>
      <textarea ref={ta} className="docs-ta" value={draft} spellCheck={false} wrap="off" aria-label={t('docs.ed.label')} aria-invalid={issues.length > 0}
        onChange={(e) => setDraft(e.target.value)}
        onScroll={(e) => { const g = gut.current?.firstElementChild as HTMLElement | null; if (g) g.style.transform = `translateY(${-e.currentTarget.scrollTop}px)` }}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); onSave() } }} />
    </div>
  )
  const preview = <div className="docs-prev scroll-y" aria-label={t('docs.ed.preview')} role="region" tabIndex={0}><Markdown body={draft} ctx={ctx} /></div>
  return (
    <div className="docs-editor">
      <div className="docs-edbar">
        <h3 className="clamp-1 grow">{t('docs.ed.title', { title })}</h3>
        {phone && <Segmented<'edit' | 'preview'> label={t('docs.ed.tabs')} value={tab} onChange={setTab} options={[{ value: 'edit', label: t('docs.ed.tabEdit') }, { value: 'preview', label: t('docs.ed.tabPreview') }]} />}
      </div>
      <div className={cx('docs-edbody', !phone && 'is-split')}>
        {phone ? (tab === 'edit' ? ed : preview) : <>{ed}{preview}</>}
      </div>
      {attempted && issues.length > 0 && (
        <div className="docs-issues" role="alert">
          <div className="docs-issues-h"><strong>{t('docs.err.head', { n: issues.length })}</strong><span className="muted">{t('docs.err.sub')}</span></div>
          <ol className="docs-issues-l">
            {issues.map((i, k) => (
              <li key={k}>
                <button className="docs-issue" onClick={() => jump(i.line)} aria-label={`${i.code} · ${t('docs.line', { n: i.line })} · ${t(`docs.err.${i.code}.msg`, i.params)}`}>
                  <span className="docs-issue-top"><span className="docs-ecode">{i.code}</span><span className="docs-eline">{t('docs.line', { n: i.line })}</span><span className="docs-ejump">{t('docs.err.jump')}</span></span>
                  <span className="docs-emsg">{t(`docs.err.${i.code}.msg`, i.params)}</span>
                  <span className="docs-eexp"><b>{t('docs.err.expect')}</b> {t(`docs.err.${i.code}.expect`, i.params)}</span>
                  <span className="docs-efix"><b>{t('docs.err.fix')}</b> {t(`docs.err.${i.code}.fix`, i.params)}</span>
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="docs-edact">
        <span className="faint docs-edstat" aria-live="polite">{attempted && issues.length === 0 ? t('docs.ed.valid') : dirty ? t('docs.ed.dirty') : t('docs.ed.clean')}</span>
        <Button variant="ghost" onClick={onDiscard}>{t('docs.ed.discard')}</Button>
        <Button variant="primary" onClick={onSave} disabled={!dirty && body === draft}>{t('docs.ed.save')} <Kbd>⌘S</Kbd></Button>
      </div>
    </div>
  )
}

export { validate }
