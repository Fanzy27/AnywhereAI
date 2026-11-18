/**
 * 文档 / Docs
 * 这一屏回答的单一问题：「我记过的东西在哪？找到、读懂、必要时改一点。」
 * The one question this screen answers: "Where is the thing I wrote down? Let me find it, read it, and tweak it if needed."
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Folder, FolderTree, Info, PanelLeft, PanelRightClose, PanelRightOpen, Pencil, Plus, Sparkles, X } from 'lucide-react'
import type { PageProps } from '../../App'
import type { DocNode } from '../../data/types'
import { ymd } from '../../data/mock'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, ConfirmDialog, IconButton, Overlay, Pill, SectionHeader, Skeleton } from '../../ui'
import { DocumentHub, documentArea, type DocumentArea } from '../../features/DocumentHub'
import { redirectPath } from '../../lib/shard'
import { defaultOpenPaths, orderFromBody, shapeTree } from '../../lib/docTree'
import { BODIES, fallbackBody, revisions, type Revision } from './data'
import { Markdown, type MdCtx } from './markdown'
import { useActivePage } from '../../lib/active'
import { applyNav, navView, NAV_PATH } from '../../lib/navDoc'
import { allFileRows, withBodyNodes } from '../../lib/allFiles'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { AllFiles } from './AllFiles'
import { NAV_ICON_MAP } from './navIcons'
import { AboutPanel, DocRow, Editor, NotFound, SearchBox, SearchResults, Tree, ZoneGuide, ZoneMark, agoMin, flatten, isoAgo, typeIcon, typeLabel, type Flat, type Hit } from './parts'
import { parseFrontmatter, validate } from './validate'
import './docs.css'

type Meta = { by: 'human' | 'agent'; ago: number; agent?: string }

const plain = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/[*`>|#]/g, '').replace(/^\s*[-*+]\s*(\[[ xX]\]\s*)?/, '').trim()

export default function Page({ param, go }: PageProps) {
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const { docs: baseDocs, toast, documentBodies: edits, putDocumentBody } = useStore()
  const t = useT(); const lang = useLang(); const bp = useBreakpoint()
  const phone = bp === 'phone', desktop = bp === 'desktop'

  const [loading, setLoading] = useState(true)
  // user-written notes: index kept locally (the store has no create-doc action), bodies via putDocumentBody
  const [notes, setNotes] = useState<{ path: string; title: string; at: string }[]>(() => { try { return JSON.parse(localStorage.getItem('aa.userNotes') || '[]') } catch { return [] } })
  useEffect(() => { try { localStorage.setItem('aa.userNotes', JSON.stringify(notes)) } catch {} }, [notes])
  const [newOpen, setNewOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const docsShaped = useMemo<DocNode[]>(() => shapeTree(notes.length ? [...baseDocs, { id: 'my-notes', title: t('docs.notes.folder'), path: 'my-notes', type: 'folder', zone: 'open', children: notes.map((n) => ({ id: n.path, title: n.title, path: n.path, type: 'note', zone: 'open' as const, by: 'human' as const, updatedAt: n.at })) }] : baseDocs, lang, { orderOf: (p) => orderFromBody(edits[p] ?? BODIES[lang][p]) }), [baseDocs, notes, t, lang, edits])
  // every document of the vault: tree nodes + bodies without a node (created by agents / outside the app), so they open, search and show in "All files"
  const docs = useMemo(() => withBodyNodes(docsShaped, [...Object.keys(BODIES[lang]), ...Object.keys(edits)], (p) => edits[p] ?? BODIES[lang][p], lang), [docsShaped, edits, lang])
  // the navigation: only what `system/nav` lists (core directories always, system included)
  const navV = useMemo(() => navView(edits[NAV_PATH] ?? BODIES[lang][NAV_PATH]), [edits, lang])
  const navDocs = useMemo(() => applyNav(docs, navV, lang), [docs, navV, lang])
  const fileRows = useMemo(() => allFileRows(docs, navV), [docs, navV])
  const [q, setQ] = useState('')
  const [metaEdits, setMetaEdits] = useState<Record<string, Meta>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [sysAsk, setSysAsk] = useState<string | null>(null)
  const [sysOk, setSysOk] = useState<Set<string>>(new Set())
  const [discardAsk, setDiscardAsk] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(true)
  const [aboutSheet, setAboutSheet] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [open, setOpen] = useState<Set<string>>(() => new Set(['projects', 'journal', 'people', ...defaultOpenPaths(docs)]))
  const [seen, setSeen] = useState<Set<string>>(() => new Set())   // docs whose agent change you've already opened
  const searchRef = useRef<HTMLInputElement>(null)
  const readRef = useRef<HTMLDivElement>(null)

  useEffect(() => { const h = window.setTimeout(() => setLoading(false), 300); return () => window.clearTimeout(h) }, [])

  /* ---------- data ---------- */
  const flat = useMemo(() => flatten(docs), [docs])
  const files = useMemo(() => flat.filter((f) => f.node.type !== 'folder'), [flat])
  const byPath = useMemo(() => new Map(flat.map((f) => [f.node.path, f])), [flat])
  const bodyOf = useCallback((f: Flat) => edits[f.node.path] ?? BODIES[lang][f.node.path] ?? fallbackBody(f.node.title, f.node.type, lang), [edits, lang])

  const revsOf = useCallback((f: Flat): Revision[] => {
    const base = revisions(f.node.path, lang)
    const m = metaEdits[f.node.path]
    const own: Revision[] = m ? [{ by: t('common.you'), agent: false, ago: m.ago, summary: t('docs.rev.edited') }] : []
    if (base) return [...own, ...base]
    const ago = agoMin(f.node.updatedAt)
    return [...own, { by: f.node.by === 'agent' ? t('common.agent') : t('common.you'), agent: f.node.by === 'agent', ago, summary: t('docs.rev.generic') }]
  }, [lang, metaEdits, t])
  const metaOf = useCallback((f: Flat): Meta => {
    if (metaEdits[f.node.path]) return metaEdits[f.node.path]
    const r = revsOf(f)[0]
    return { by: f.node.by ?? 'human', ago: agoMin(f.node.updatedAt), agent: f.node.by === 'agent' ? r?.by : undefined }
  }, [metaEdits, revsOf])
  const recentAgent = useCallback((n: DocNode) => { const f = byPath.get(n.path); if (!f || n.type === 'folder') return false; const m = metaOf(f); return m.by === 'agent' && m.ago <= 1440 && !seen.has(n.path) }, [byPath, metaOf, seen])

  const resolve = useCallback((target: string) => {
    const lc = target.toLowerCase()
    const f = byPath.get(redirectPath(target)) ?? files.find((x) => x.node.title.toLowerCase() === lc)
    return f && f.node.type !== 'folder' ? { path: f.node.path, title: f.node.title } : null
  }, [byPath, files])
  const openDoc = useCallback((p: string) => { setQ(''); setDrawer(false); go('docs', p) }, [go])

  const area: DocumentArea | undefined = ['projects', 'knowledge', 'life', 'journal', 'inbox'].includes(param?.slice(1) ?? '') && param?.startsWith('@') ? param.slice(1) as DocumentArea : undefined
  const showAll = param === '@all'
  const cur = param && !area && !showAll ? byPath.get(redirectPath(param)) : undefined
  const isDoc = !!cur && cur.node.type !== 'folder'
  const curBody = cur ? bodyOf(cur) : ''
  const backlinks = useMemo(() => {
    if (!cur) return []
    return files.filter((f) => f.node.path !== cur.node.path && [...bodyOf(f).matchAll(/\[\[([^\]|]+)/g)].some((m) => resolve(m[1].trim())?.path === cur.node.path))
  }, [cur, files, bodyOf, resolve])

  /* ---------- search (title + body) ---------- */
  const hits = useMemo<Hit[]>(() => {
    const s = q.trim().toLowerCase(); if (!s) return []
    const out: (Hit & { score: number })[] = []
    for (const f of files) {
      const inTitle = f.node.title.toLowerCase().includes(s)
      const fm = parseFrontmatter(bodyOf(f)); const start = fm && 'end' in fm ? fm.end + 1 : 0
      const ls = bodyOf(f).split('\n')
      let snippet: Hit['snippet'], line: number | undefined
      for (let i = start; i < ls.length; i++) {
        const p = plain(ls[i]); const idx = p.toLowerCase().indexOf(s)
        if (idx >= 0) { snippet = { pre: (idx > 28 ? '…' : '') + p.slice(Math.max(0, idx - 28), idx), hit: p.slice(idx, idx + s.length), post: p.slice(idx + s.length, idx + s.length + 60) }; line = i + 1; break }
      }
      if (inTitle || snippet) out.push({ path: f.node.path, title: f.node.title, type: f.node.type, zone: f.node.zone, inTitle, snippet, line, score: (inTitle ? 2 : 0) + (snippet ? 1 : 0) })
    }
    return out.sort((a, b) => b.score - a.score)
  }, [q, files, bodyOf])

  /* `/` focuses search (captured before the shell's own "/" → command palette) */
  useEffect(() => {
    if (!onActive) return
    const k = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement; const typing = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && searchRef.current) { e.preventDefault(); e.stopImmediatePropagation(); searchRef.current.focus() }
    }
    window.addEventListener('keydown', k, true); return () => window.removeEventListener('keydown', k, true)
  }, [onActive])
  useEffect(() => { readRef.current?.scrollTo({ top: 0 }); setQ(''); if (param) setSeen((s) => (s.has(param) ? s : new Set(s).add(param))) }, [param])
  useEffect(() => { if (!drawer || !onActive) return; const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false) }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k) }, [drawer, onActive])
  useEffect(() => {
    if (!param) return
    const parts = param.split('/'); setOpen((o) => { const n = new Set(o); parts.forEach((_, i) => n.add(parts.slice(0, i + 1).join('/'))); return n })
  }, [param])

  /* ---------- writes (all undoable) ---------- */
  const writeBody = (f: Flat, next: string, msg: string, by: Meta['by'] = 'human') => {
    const p = f.node.path; const prevBody = edits[p]; const prevMeta = metaEdits[p]
    putDocumentBody(p, next); setMetaEdits((m) => ({ ...m, [p]: { by, ago: 0 } }))
    toast(msg, { tone: 'ok', undo: () => {
      putDocumentBody(p, prevBody, { updatedAt: f.node.updatedAt, by: f.node.by })
      setMetaEdits((m) => { const n = { ...m }; if (prevMeta) n[p] = prevMeta; else delete n[p]; return n })
    } })
  }
  const undoAgent = (from: number, to: number, agent: string) => {
    if (!cur) return
    const ls = curBody.split('\n'); ls.splice(from, to - from + 1)
    writeBody(cur, ls.join('\n'), t('docs.toast.agentUndone', { agent }))
  }
  const startEdit = (f: Flat) => {
    if (f.node.zone === 'system' && !sysOk.has(f.node.path)) { setSysAsk(f.node.path); return }
    setAttempted(false); setEditing(f.node.path); setDrafts((d) => (d[f.node.path] === undefined ? { ...d, [f.node.path]: bodyOf(f) } : d))
  }
  const save = () => {
    if (!cur) return
    const draft = drafts[cur.node.path] ?? curBody
    setAttempted(true)
    if (validate(draft).length) return
    writeBody(cur, draft, t('docs.toast.saved', { title: cur.node.title }))
    setEditing(null); setDrafts((d) => { const n = { ...d }; delete n[cur.node.path]; return n })
  }
  const discard = () => { if (!cur) return; setEditing(null); setAttempted(false); setDrafts((d) => { const n = { ...d }; delete n[cur.node.path]; return n }) }
  const isEditing = !!cur && editing === cur.node.path
  const draft = cur ? drafts[cur.node.path] ?? curBody : ''
  const issues = useMemo(() => (isEditing ? validate(draft) : []), [isEditing, draft])

  const ctx: MdCtx = { resolve, open: openDoc, onUndoAgent: undoAgent }
  const previewCtx: MdCtx = { resolve, open: () => {} }
  const toggle = (p: string) => setOpen((o) => { const n = new Set(o); if (n.has(p)) n.delete(p); else n.add(p); return n })
  const home = () => go('docs')
  const createNote = () => {
    const title = newTitle.trim() || t('docs.notes.untitled', { n: notes.length + 1 })
    const path = `my-notes/${Date.now().toString(36)}`
    const body = `---\ntype: note\ncreated: ${ymd(0)}\n---\n\n# ${title}\n\n`
    putDocumentBody(path, body)
    setNotes((n) => [...n, { path, title, at: new Date().toISOString() }])
    setDrafts((d) => ({ ...d, [path]: body })); setEditing(path); setAttempted(false)
    setNewOpen(false); setNewTitle(''); setOpen((o) => new Set(o).add('my-notes'))
    go('docs', path)
  }

  /* ---------- pieces ---------- */
  const navIcon = useCallback((n: DocNode) => { const i = navV.shown.get(n.path)?.icon; return n.path.includes('/') || !i ? undefined : NAV_ICON_MAP[i] }, [navV])
  const tree = <Tree nodes={navDocs} current={param} open={open} toggle={toggle} onOpen={openDoc} recentAgent={recentAgent} iconOf={navIcon} />
  const search = <SearchBox ref={searchRef} value={q} onChange={setQ} />
  const recent = useMemo(() => [...files].map((f) => ({ f, m: metaOf(f) })).sort((a, b) => a.m.ago - b.m.ago).slice(0, 6), [files, metaOf])

  const homeView = (
    <div className="docs-home stack gap-6">
      <div className="docs-home-heading"><h2>{t('docs.hub.browse')}</h2><span className="row gap-2"><Button variant="ghost" icon={FolderTree} onClick={() => go('docs', '@all')}>{t('docs.all.entry')}</Button><Button variant="ghost" onClick={() => go('today')}>{t('docs.hub.home')}</Button></span></div>
      {!navV.ok && <div className="docs-sysnote" role="note"><Info size={16} aria-hidden /><span>{t('docs.nav.broken')}</span></div>}
      <section className="docs-newnote" aria-label={t('docs.notes.new')}>
        {newOpen ? (
          <form className="row gap-2 wrap" onSubmit={(e) => { e.preventDefault(); createNote() }}>
            <input className="input grow" autoFocus value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder={t('docs.notes.ph')} aria-label={t('docs.notes.ph')} />
            <Button variant="primary" type="submit">{t('docs.notes.create')}</Button>
            <Button variant="ghost" type="button" onClick={() => setNewOpen(false)}>{t('common.cancel')}</Button>
          </form>
        ) : (
          <div className="row gap-3 wrap"><Button variant="primary" icon={Plus} onClick={() => setNewOpen(true)}>{t('docs.notes.new')}</Button><span className="faint">{t('docs.notes.hint')}</span></div>
        )}
      </section>
      <DocumentHub go={go} navigationOnly />
      <section aria-label={t('docs.home.recent')}>
        <SectionHeader title={t('docs.home.recent')} />
        <div className="list docs-flat">{recent.map(({ f, m }) => <DocRow key={f.node.path} flat={f} by={m.by} ago={m.ago} agent={m.agent} onOpen={() => openDoc(f.node.path)} />)}</div>
      </section>
      {phone && <section aria-label={t('docs.home.all')}><SectionHeader title={t('docs.home.all')} /><div className="docs-treecard">{tree}</div></section>}
    </div>
  )
  const areaView = area && (
    <div className="docs-home stack gap-4">
      <div className="docs-home-heading"><h2>{t('docs.hub.' + area)}</h2><Button variant="ghost" onClick={home}>{t('docs.hub.browse')}</Button></div>
      <DocumentHub go={go} navigationOnly />
      <div className="list docs-flat">{files.filter((f) => documentArea(f.node) === area).map((f) => { const m = metaOf(f); return <DocRow key={f.node.path} flat={f} by={m.by} ago={m.ago} agent={m.agent} onOpen={() => openDoc(f.node.path)} /> })}</div>
      {!files.some((f) => documentArea(f.node) === area) && <p className="muted">{t('docs.hub.noDocuments')}</p>}
    </div>
  )

  const folderView = cur && !isDoc && (
    <div className="stack gap-4">
      <h2 className="docs-folder-h"><Folder size={20} aria-hidden /> {cur.node.title}</h2>
      <div className="list docs-flat">
        {(cur.node.children ?? []).filter((c) => c.zone !== 'sealed').map((c) => { const f = byPath.get(c.path)!; const m = metaOf(f); return <DocRow key={c.path} flat={f} by={m.by} ago={m.ago} agent={m.agent} onOpen={() => openDoc(c.path)} /> })}
      </div>
    </div>
  )

  const docMeta = (f: Flat) => {
    const fm = parseFrontmatter(curBody); const fields = fm && 'fields' in fm ? fm.fields : {}
    const m = metaOf(f)
    return (
      <div className="docs-props row gap-2 wrap">
        <Pill icon={typeIcon(f.node.type)}>{typeLabel(t, f.node.type)}</Pill>
        {fields.created && <Pill>{t('docs.prop.created', { d: fields.created })}</Pill>}
        {fields.status && <Pill>{fields.status}</Pill>}
        {f.node.zone !== 'open' && <Pill><ZoneMark zone={f.node.zone} />{t(`docs.zone.${f.node.zone}`)}</Pill>}
        <span className="docs-upd faint">{m.by === 'agent' ? <span className="agent-mark"><Sparkles size={12} aria-hidden />{m.agent ?? t('common.agent')}</span> : t('common.you')} · {relTime(isoAgo(m.ago), lang)}</span>
      </div>
    )
  }

  const docView = (f: Flat) => (
    <article className="docs-article" aria-label={f.node.title}>
      {docMeta(f)}
      {f.node.zone === 'system' && <div className="docs-sysnote" role="note"><Info size={16} aria-hidden /><span>{t('docs.sys.note')}</span></div>}
      <Markdown body={curBody} ctx={ctx} />
    </article>
  )

  const toolbar = (f: Flat) => (
    <div className="docs-toolbar">
      {phone && <IconButton icon={ArrowLeft} label={t('docs.back')} onClick={home} />}
      {phone
        ? <h2 className="docs-tb-title clamp-1 grow">{f.node.title}</h2>
        : <nav className="docs-crumb grow" aria-label={t('docs.crumb')}>
            <button className="docs-crumb-b" onClick={home}>{t('nav.docs')}</button>
            {f.trail.map((x) => <span key={x.path} className="row gap-1"><span aria-hidden>/</span><button className="docs-crumb-b" onClick={() => openDoc(x.path)}>{x.title}</button></span>)}
            <span aria-hidden>/</span><span className="docs-crumb-cur clamp-1" aria-current="page">{f.node.title}</span>
          </nav>}
      {isDoc && !isEditing && (desktop
        ? <IconButton icon={aboutOpen ? PanelRightClose : PanelRightOpen} label={t(aboutOpen ? 'docs.about.hide' : 'docs.about.show')} onClick={() => setAboutOpen((v) => !v)} aria-pressed={aboutOpen} />
        : <IconButton icon={Info} label={t('docs.about.title')} onClick={() => setAboutSheet(true)} />)}
      {isDoc && !isEditing && (phone
        ? <IconButton icon={Pencil} label={t('common.edit')} onClick={() => startEdit(f)} />
        : <Button icon={Pencil} onClick={() => startEdit(f)}>{t('common.edit')}</Button>)}
    </div>
  )

  let center: ReactNode
  if (loading) center = <div className="docs-skel" aria-busy="true" aria-label={t('common.loading')}>{[60, 100, 90, 100, 70, 100].map((w, i) => <Skeleton key={i} w={`${w}%`} h={i === 0 ? 28 : 16} />)}</div>
  else if (q.trim()) center = <div className="docs-pad"><SearchResults q={q} hits={hits} onOpen={openDoc} onClear={() => { setQ(''); searchRef.current?.focus() }} /></div>
  else if (showAll) center = <div className="docs-pad"><AllFiles rows={fileRows} onOpen={openDoc} onBack={home} onAsk={(dir) => { prefillDraft(CHIEF_SESSION, t('docs.all.prefill', { dir })); go('chat', CHIEF_SESSION) }} /></div>
  else if (area) center = <div className="docs-pad">{areaView}</div>
  else if (param && !cur) center = <NotFound path={param} onHome={home} />
  else if (cur && isEditing) center = <Editor phone={phone} title={cur.node.title} body={curBody} draft={draft} setDraft={(v) => setDrafts((d) => ({ ...d, [cur.node.path]: v }))} attempted={attempted} issues={issues} onSave={save}
    onDiscard={() => (draft !== curBody ? setDiscardAsk(true) : discard())} ctx={previewCtx} dirty={draft !== curBody} />
  else if (cur && isDoc) center = <div className="docs-pad">{docView(cur)}</div>
  else if (cur) center = <div className="docs-pad">{folderView}</div>
  else center = <div className="docs-pad">{homeView}</div>

  const showToolbar = cur && !loading && !q.trim() && !isEditing
  const sideAbout = desktop && isDoc && aboutOpen && !isEditing && !q.trim() && cur

  // phone: list view = search + home; doc view = full-screen reader
  if (phone) {
    return (
      <div className="page-full docs-page docs-phone">
        {cur && !q.trim() ? (
          <>
            {!isEditing && showToolbar && toolbar(cur)}
            <div className="docs-center" ref={readRef}>{center}</div>
          </>
        ) : (
          <>
            <div className="docs-topsearch">{search}</div>
            <div className="docs-center" ref={readRef}>{center}</div>
          </>
        )}
        {modals()}
      </div>
    )
  }

  return (
    <div className="page-full docs-page">
      {desktop && <aside className="docs-side" aria-label={t('docs.tree.label')}><div className="docs-side-top">{search}<IconButton icon={Plus} label={t('docs.notes.new')} onClick={() => { setNewOpen(true); go('docs') }} /></div><div className="docs-side-tree scroll-y">{tree}</div></aside>}
      <div className="docs-main">
        {!desktop && <div className="docs-topsearch"><IconButton icon={PanelLeft} label={t('docs.tree.open')} onClick={() => setDrawer(true)} />{search}</div>}
        {showToolbar && toolbar(cur!)}
        <div className="docs-center" ref={readRef}>{center}</div>
      </div>
      {sideAbout && (
        <aside className="panel docs-about" aria-label={t('docs.about.title')}>
          <div className="panel-body"><AboutPanel node={cur!.node} zone={cur!.node.zone} backlinks={backlinks} revs={revsOf(cur!)} onOpen={openDoc} /></div>
        </aside>
      )}
      {modals()}
    </div>
  )

  function modals() {
    return (
      <>
        {drawer && !desktop && !phone && (
          <>
            <div className="scrim" onClick={() => setDrawer(false)} />
            <aside className="docs-drawer" role="dialog" aria-modal="true" aria-label={t('docs.tree.label')}>
              <div className="docs-drawer-h"><h3 className="grow">{t('nav.docs')}</h3><IconButton icon={X} label={t('common.close')} onClick={() => setDrawer(false)} /></div>
              <div className="docs-side-tree scroll-y">{tree}</div>
            </aside>
          </>
        )}
        {aboutSheet && cur && isDoc && !desktop && (
          <Overlay open title={t('docs.about.title')} onClose={() => setAboutSheet(false)}>
            <AboutPanel node={cur.node} zone={cur.node.zone} backlinks={backlinks} revs={revsOf(cur)} onOpen={(p) => { setAboutSheet(false); openDoc(p) }} hideTitle />
          </Overlay>
        )}
        <ConfirmDialog open={!!sysAsk} title={t('docs.sys.askTitle')} body={t('docs.sys.askBody')} confirmLabel={t('docs.sys.askOk')} onClose={() => setSysAsk(null)}
          onConfirm={() => { const p = sysAsk!; const f = byPath.get(p); setSysOk((s) => new Set(s).add(p)); if (f) { setAttempted(false); setEditing(p); setDrafts((d) => (d[p] === undefined ? { ...d, [p]: bodyOf(f) } : d)) } }} />
        <ConfirmDialog open={discardAsk} danger title={t('docs.ed.discardTitle')} body={t('docs.ed.discardBody')} confirmLabel={t('docs.ed.discardOk')} onClose={() => setDiscardAsk(false)} onConfirm={discard} />
      </>
    )
  }
}

