import { useLiveMode } from '../../lib/api/hub'
import { hubClient } from '../../lib/api'
import type { AgentAccess } from '../../lib/api/docBackend'
/**
 * 文档 / Docs
 * 这一屏回答的单一问题：「我记过的东西在哪？找到、读懂、必要时改一点。」
 * The one question this screen answers: "Where is the thing I wrote down? Let me find it, read it, and tweak it if needed."
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, BookOpen, FilePlus2, FolderPlus, FolderTree, LayoutGrid, PanelLeft, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { Folder, Info, Pencil, Plus, Settings, AiMark, Trash2, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import type { DocNode } from '../../data/types'
import { localIso } from '../../data/mock'
import { currentTime, ymd } from '../../lib/clock'
import { openDailyDoc } from '../../lib/dailyDoc'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, ConfirmDialog, IconButton, Overlay, Pill, SectionHeader, Segmented, cx } from '../../ui'
import { DocumentHub, documentArea, type DocumentArea } from '../../features/DocumentHub'
import { redirectPath } from '../../lib/shard'
import { orderFromBody, shapeTree } from '../../lib/docTree'
import { BODIES, fallbackBody, revisions, type Revision } from './data'
import { type MdCtx } from './markdown'
import { LiveDoc } from './LiveDoc'
import { TodoDetailSheet } from '../../features/todo-launch/TodoDetailSheet'
import { TodoLaunchPopover } from '../../features/todo-launch/TodoLaunchPopover'
import { Eye, FileCode2 } from 'lucide-react'
import { useActivePage } from '../../lib/active'
import { applyNav, navView, NAV_PATH } from '../../lib/navDoc'
import { allFileRows, withBodyNodes } from '../../lib/allFiles'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { AllFiles } from './AllFiles'
import { NAV_ICON_MAP } from './navIcons'
import { AboutPanel, DocRow, Editor, NotFound, SearchBox, SearchResults, Tree, ZoneGuide, ZoneMark, agoMin, flatten, isoAgo, typeIcon, typeLabel, type Flat, type Hit } from './parts'
import { Workbench } from './Workbench'
import { DOC_TEMPLATES, templateById, type TemplateId } from './templates'
import { loadLocalDocs, mergeLocalDocs, newDocPath, saveLocalDocs, type LocalDoc } from './userDocs'
import { parseFrontmatter, validate } from './validate'
import './docs.css'

type Meta = { by: 'human' | 'agent'; ago: number; agent?: string }
type ApiRevision = { revision: number; session: string; change_type: string; created_at: number }

const isGuidePath = (path: string): boolean => path === 'AGENTS.md' || path.endsWith('/AGENTS.md')
const plain = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/[*`>|#]/g, '').replace(/^\s*[-*+]\s*(\[[ xX]\]\s*)?/, '').trim()

export default function Page({ param, go }: PageProps) {
  const live = useLiveMode()
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const { docs: baseDocs, todos, toast, documentBodies: edits, putDocumentBody } = useStore()
  const [detailTodoId, setDetailTodoId] = useState<string | null>(null)
  const [launchingTodoId, setLaunchingTodoId] = useState<string | null>(null)
  const detailTodo = useMemo(() => (detailTodoId ? todos.find((x) => x.id === detailTodoId) ?? null : null), [detailTodoId, todos])
  const launchingTodo = useMemo(() => (launchingTodoId ? todos.find((x) => x.id === launchingTodoId) ?? null : null), [launchingTodoId, todos])
  const t = useT(); const lang = useLang(); const bp = useBreakpoint()
  const phone = bp === 'phone', desktop = bp === 'desktop'

  // user-written notes: index kept locally (the store has no create-doc action), bodies via putDocumentBody
  const [notes, setNotes] = useState<{ path: string; title: string; at: string }[]>(() => { try { return JSON.parse(localStorage.getItem('aa.userNotes') || '[]') } catch { return [] } })
  useEffect(() => { try { localStorage.setItem('aa.userNotes', JSON.stringify(notes)) } catch {} }, [notes])
  // Frontend-only user documents/folders, merged into the server tree at render time.
  const [localDocs, setLocalDocs] = useState<LocalDoc[]>(loadLocalDocs)
  useEffect(() => { saveLocalDocs(localDocs) }, [localDocs])
  const [create, setCreate] = useState<{ kind: 'doc' | 'folder'; parent: string } | null>(null)
  const [createTitle, setCreateTitle] = useState('')
  const [createTpl, setCreateTpl] = useState<TemplateId>('note')
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; node?: DocNode; parent: string } | null>(null)
  const [renameTarget, setRenameTarget] = useState<LocalDoc | null>(null)
  const [renameTitle, setRenameTitle] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<LocalDoc | null>(null)
  const [deleteNode, setDeleteNode] = useState<DocNode | null>(null)
  const [deletedPaths, setDeletedPaths] = useState<Set<string>>(() => new Set())
  const [newOpen, setNewOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const docsShaped = useMemo<DocNode[]>(() => shapeTree(notes.length ? [...baseDocs, { id: 'my-notes', title: t('docs.notes.folder'), path: 'my-notes', type: 'folder', zone: 'open', children: notes.map((n) => ({ id: n.path, title: n.title, path: n.path, type: 'note', zone: 'open' as const, by: 'human' as const, updatedAt: n.at })) }] : baseDocs, lang, { orderOf: (p) => orderFromBody(edits[p] ?? (live ? {} : BODIES[lang])[p]) }), [baseDocs, notes, t, lang, edits, live])
  // every document of the vault: tree nodes + bodies without a node (created by agents / outside the app), so they open, search and show in "All files"
  const serverDocs = useMemo(() => withBodyNodes(docsShaped, [...Object.keys((live ? {} : BODIES[lang])), ...Object.keys(edits)], (p) => edits[p] ?? (live ? {} : BODIES[lang])[p], lang), [docsShaped, edits, lang, live])
  // Frontend-created documents/folders ride along with the server tree (and are searchable / board-visible like any doc).
  const mergedLocal = useMemo(() => mergeLocalDocs(serverDocs, localDocs), [serverDocs, localDocs])
  const hideDeleted = useCallback((nodes: DocNode[]): DocNode[] => nodes.filter((n) => !deletedPaths.has(n.path)).map((n) => n.children ? { ...n, children: hideDeleted(n.children) } : n), [deletedPaths])
  const docs = useMemo(() => hideDeleted(mergedLocal.nodes), [mergedLocal.nodes, hideDeleted])
  const localBodies = mergedLocal.bodies
  // the navigation: only what `system/nav` lists (core directories always, system included)
  const navV = useMemo(() => navView(edits[NAV_PATH] ?? (live ? {} : BODIES[lang])[NAV_PATH]), [edits, lang, live])
  const navDocs = useMemo(() => {
    const applied = applyNav(docs, navV, lang)
    // `system/nav` may omit labels for the core directories; show the owner's language instead of raw paths.
    const ZH: Record<string, string> = { inbox: '收件箱', journal: '日记', calendar: '日历', projects: '项目', people: '人物', notes: '笔记', papers: '论文', system: '系统', 'my-notes': '我的笔记' }
    if (lang !== 'zh') return applied
    return applied.map((n) => n.type === 'folder' && n.title === n.path && ZH[n.path] ? { ...n, title: ZH[n.path] } : n)
  }, [docs, navV, lang])
  const fileRows = useMemo(() => allFileRows(docs, navV), [docs, navV])
  const [q, setQ] = useState('')
  const [metaEdits, setMetaEdits] = useState<Record<string, Meta>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [sysAsk, setSysAsk] = useState<string | null>(null)
  const [sysOk, setSysOk] = useState<Set<string>>(new Set())
  const [discardAsk, setDiscardAsk] = useState(false)
  const [sourceMode, setSourceMode] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(true)
  const [aboutSheet, setAboutSheet] = useState(false)
  const [liveRevs, setLiveRevs] = useState<Record<string, ApiRevision[]>>({})
  const [liveAccess, setLiveAccess] = useState<Record<string, AgentAccess>>({})
  const [drawer, setDrawer] = useState(false)
  const [open, setOpen] = useState<Set<string>>(() => new Set(['@vault']))
  const [seen, setSeen] = useState<Set<string>>(() => new Set())   // docs whose agent change you've already opened
  const searchRef = useRef<HTMLInputElement>(null)
  const readRef = useRef<HTMLDivElement>(null)

  /* ---------- data ---------- */
  const flat = useMemo(() => flatten(docs), [docs])
  const files = useMemo(() => flat.filter((f) => f.node.type !== 'folder'), [flat])
  const byPath = useMemo(() => new Map(flat.map((f) => [f.node.path, f])), [flat])
  const bodyOf = useCallback((f: Flat) => edits[f.node.path] ?? localBodies[f.node.path] ?? (live ? {} : BODIES[lang])[f.node.path] ?? fallbackBody(f.node.title, f.node.type, lang), [edits, localBodies, lang, live])
  /** Guides are directory settings, not documents: hidden from every document list; shown as a 设置 row in the tree. */
  const visibleFiles = useMemo(() => files.filter((f) => !isGuidePath(f.node.path)), [files])
  const visibleFileRows = useMemo(() => fileRows.filter((r) => !isGuidePath(r.path)), [fileRows])
  const settingsNodes = useCallback((nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => {
    if (isGuidePath(n.path)) return []
    if (n.type !== 'folder') return [n]
    const guidePath = n.guide ?? (n.children ?? []).find((c) => isGuidePath(c.path))?.path
    const kids = settingsNodes(n.children ?? [])
    if (guidePath) {
      const g = byPath.get(guidePath)
      if (g) kids.push({ ...g.node, title: t('docs.guide.settings'), type: 'setting' })
    }
    return [{ ...n, children: kids }]
  }), [byPath, t])

  const revsOf = useCallback((f: Flat): Revision[] => {
    const real = live ? liveRevs[f.node.path] : undefined
    if (live && real !== undefined) {
      return real.map((r) => {
        const agent = r.session !== 'ui'
        const who = r.session === 'ui' ? t('common.you') : r.session === 'vault-files' ? 'Vault' : r.session === 'extract' ? t('docs.rev.extractor') : r.session.startsWith('agent:') ? t('common.agent') : r.session
        return { by: who, agent, ago: Math.max(0, Math.floor((Date.now() - r.created_at) / 60_000)), at: new Date(r.created_at).toISOString(), summary: `${t(`docs.rev.change.${r.change_type}`)} · #${r.revision}` }
      })
    }
    const base = live ? null : revisions(f.node.path, lang)
    const m = metaEdits[f.node.path]
    const own: Revision[] = m ? [{ by: t('common.you'), agent: false, ago: m.ago, summary: t('docs.rev.edited') }] : []
    if (base) return [...own, ...base]
    const ago = agoMin(f.node.updatedAt)
    return [...own, { by: f.node.by === 'agent' ? t('common.agent') : t('common.you'), agent: f.node.by === 'agent', ago, summary: t('docs.rev.generic') }]
  }, [lang, live, liveRevs, metaEdits, t])
  const metaOf = useCallback((f: Flat): Meta => {
    if (metaEdits[f.node.path]) return metaEdits[f.node.path]
    const r = revsOf(f)[0]
    return { by: f.node.by ?? 'human', ago: agoMin(f.node.updatedAt), agent: f.node.by === 'agent' ? r?.by : undefined }
  }, [metaEdits, revsOf])
  const accessOf = useCallback((f: Flat): AgentAccess => (live ? liveAccess[f.node.path] ?? 'open' : 'open'), [live, liveAccess])
  const setAccess = useCallback(async (f: Flat, access: AgentAccess): Promise<void> => {
    if (!live) return
    try {
      await hubClient.patch<{ access: AgentAccess }>('/api/v1/doc-access', { path: f.node.path, access })
      setLiveAccess((m) => ({ ...m, [f.node.path]: access }))
      toast(t('docs.about.agentAccessSaved'))
    } catch { toast(t('docs.about.agentAccessFailed')) }
  }, [live, t, toast])
  const recentAgent = useCallback((n: DocNode) => { const f = byPath.get(n.path); if (!f || n.type === 'folder') return false; const m = metaOf(f); return m.by === 'agent' && m.ago <= 1440 && !seen.has(n.path) }, [byPath, metaOf, seen])

  const resolve = useCallback((target: string) => {
    const lc = target.toLowerCase()
    const f = byPath.get(redirectPath(target)) ?? files.find((x) => x.node.title.toLowerCase() === lc)
    return f && f.node.type !== 'folder' ? { path: f.node.path, title: f.node.title } : null
  }, [byPath, files])
  const openDoc = useCallback((p: string) => { setQ(''); setDrawer(false); go('docs', p) }, [go])

  /** Journal entry for a calendar day (created on first visit, with the shared bilingual daily template). */
  const openDaily = useCallback((d: Date = currentTime()) => {
    setOpen((o) => new Set(o).add('journal'))
    openDailyDoc(d, { docs, putDocumentBody, go, lang })
  }, [docs, putDocumentBody, go, lang])

  /* ---------- create / rename / delete (Vault-synced in live mode; localStorage in demo mode) ---------- */
  const localPaths = useMemo(() => new Set(localDocs.map((d) => d.path)), [localDocs])
  const localByPath = useMemo(() => new Map(localDocs.map((d) => [d.path, d])), [localDocs])
  const takenPaths = useMemo(() => new Set(flat.map((f) => f.node.path)), [flat])
  const userFolderPaths = useMemo(() => new Set(localDocs.filter((d) => d.type === 'folder').map((d) => d.path)), [localDocs])
  const writableSystemFolder = useCallback((f: Flat): boolean => {
    if (f.node.type !== 'folder' || f.node.zone === 'system' || f.node.zone === 'sealed') return false
    const root = f.node.path.split('/')[0] ?? ''
    return root !== 'system' && root !== 'journal' && root !== 'calendar'
  }, [])
  const folderOptions = useMemo(() => {
    const base = [{ path: '', title: t('docs.tree.mine') }]
    const seen = new Set<string>([''])
    const extra = flat
      .filter((f) => f.node.type === 'folder' && (userFolderPaths.has(f.node.path) || (live && writableSystemFolder(f))))
      .filter((f) => { if (seen.has(f.node.path)) return false; seen.add(f.node.path); return true })
      .map((f) => ({ path: f.node.path, title: f.node.title }))
    return [...base, ...extra]
  }, [flat, t, userFolderPaths, live, writableSystemFolder])
  const parentOf = useCallback((n: DocNode): string => n.type === 'folder' ? n.path : n.path.includes('/') ? n.path.slice(0, n.path.lastIndexOf('/')) : '', [])
  const startCreate = useCallback((kind: 'doc' | 'folder', parent = '') => {
    let initialParent = parent
    if (live && kind === 'doc' && initialParent === '') {
      if (byPath.has('notes')) initialParent = 'notes'
    }
    setCreate({ kind, parent: initialParent }); setCreateTitle(''); setCreateTpl('note'); setCtxMenu(null); setNewOpen(false)
  }, [live, byPath])
  const submitCreate = useCallback(() => {
    if (!create || createTitle.trim() === '') return
    const title = createTitle.trim()
    const nowDate = currentTime()
    const nowIso = nowDate.toISOString()
    const tpl = templateById(createTpl)
    if (live && create.kind === 'doc') {
      // Live mode: persist directly to Core + Vault so all devices and the Super Agent see it immediately.
      if (createTpl === 'daily') {
        setCreate(null)
        openDaily(nowDate)
        return
      }
      const defaultParent = create.parent || (createTpl === 'project' && byPath.has('projects') ? 'projects'
        : createTpl === 'person' && byPath.has('people') ? 'people'
        : createTpl === 'paper' && byPath.has('papers') ? 'papers'
        : byPath.has('notes') ? 'notes' : '')
      const path = newDocPath(defaultParent, title, takenPaths)
      const body = tpl.body(title, ymd(0))
      putDocumentBody(path, body, { updatedAt: localIso(nowDate), by: 'human' })
      setCreate(null)
      if (defaultParent !== '') setOpen((o) => new Set(o).add(defaultParent))
      go('docs', path)
      return
    }
    const path = newDocPath(create.parent, title, takenPaths)
    const entry: LocalDoc = create.kind === 'folder'
      ? { path, title, type: 'folder', body: '', createdAt: nowIso, ...(create.parent ? { parent: create.parent } : {}) }
      : { path, title, type: tpl.type, body: tpl.body(title, ymd(0)), createdAt: nowIso, ...(create.parent ? { parent: create.parent } : {}) }
    setLocalDocs((current) => [...current, entry])
    setCreate(null)
    if (create.parent !== '') setOpen((o) => new Set(o).add(create.parent))
    if (create.kind === 'doc') { go('docs', path) }
    else toast(t('docs.create.folderDone', { name: title }))
  }, [create, createTitle, createTpl, takenPaths, live, openDaily, byPath, putDocumentBody, go, toast, t])
  const submitRename = useCallback(() => {
    if (!renameTarget || renameTitle.trim() === '') return
    const title = renameTitle.trim()
    setLocalDocs((current) => current.map((d) => d.path === renameTarget.path ? { ...d, title } : d))
    setRenameTarget(null)
    toast(t('docs.rename.done'))
  }, [renameTarget, renameTitle, toast, t])
  const deleteLocal = useCallback((target: LocalDoc) => {
    const prefix = target.type === 'folder' ? `${target.path}/` : ''
    setLocalDocs((current) => current.filter((d) => d.path !== target.path && !(prefix !== '' && d.path.startsWith(prefix))))
    if (param !== undefined && (param === target.path || (prefix !== '' && param.startsWith(prefix)))) go('docs')
    toast(t('docs.delete.done', { name: target.title }))
  }, [param, go, toast, t])
  const openCtx = useCallback((e: React.MouseEvent, n: DocNode) => {
    const f = byPath.get(n.path)
    const canParent = localPaths.has(n.path) || (live && f !== undefined && writableSystemFolder(f))
    setCtxMenu({ x: Math.min(e.clientX + 4, window.innerWidth - 220), y: Math.min(e.clientY + 4, window.innerHeight - 200), node: n, parent: canParent ? (n.type === 'folder' ? n.path : parentOf(n)) : '' })
  }, [parentOf, localPaths, live, byPath, writableSystemFolder])
  useEffect(() => {
    if (!ctxMenu) return
    const close = () => setCtxMenu(null)
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(null) }
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', esc) }
  }, [ctxMenu])

  /** Obsidian-like sidebar: system directories stay system; documents/folders created by the owner live in a separate section. */
  const userRootNodes = useMemo<DocNode[]>(() => {
    const byPath = new Map(docs.map((n) => [n.path, n]))
    const roots = localDocs.filter((d) => !d.parent).map((d) => d.path)
    if (roots.length === 0 && notes.length === 0) return []
    return [...roots.map((p) => byPath.get(p)).filter((n): n is DocNode => n !== undefined), ...(notes.length ? docs.filter((n) => n.path === 'my-notes') : [])]
  }, [docs, localDocs, notes])


  const area: DocumentArea | undefined = ['projects', 'knowledge', 'life', 'journal', 'inbox'].includes(param?.slice(1) ?? '') && param?.startsWith('@') ? param.slice(1) as DocumentArea : undefined
  const showAll = param === '@all'
  const cur = param && !area && !showAll ? byPath.get(redirectPath(param)) : undefined
  const curPath = cur?.node.path
  const curUpdated = cur?.node.updatedAt
  useEffect(() => {
    if (!live || curPath === undefined) return
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const r = await hubClient.get<{ revisions: ApiRevision[] }>(`/api/v1/docs/revisions/${encodeURIComponent(curPath)}`, { query: { limit: 30 } })
        if (!cancelled) setLiveRevs((m) => ({ ...m, [curPath]: r.revisions }))
      } catch { /* leave the panel empty rather than showing invented history */ }
      try {
        const a = await hubClient.get<{ access: AgentAccess }>('/api/v1/doc-access', { query: { path: curPath } })
        if (!cancelled) setLiveAccess((m) => ({ ...m, [curPath]: a.access }))
      } catch { /* older server: default open */ }
    }
    void load()
    return () => { cancelled = true }
  }, [live, curPath, curUpdated])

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
    for (const f of visibleFiles) {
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
  }, [q, visibleFiles, bodyOf])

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
  /** Live editor autosave: one quiet write per pause in typing (no toast; undo is the editor's own Cmd+Z). */
  const saveLive = (f: Flat, next: string) => {
    putDocumentBody(f.node.path, next, { updatedAt: localIso(currentTime()), by: 'human' })
    setMetaEdits((m) => ({ ...m, [f.node.path]: { by: 'human', ago: 0 } }))
  }
  /** System documents keep the explicit edit → approval flow; everything else is edited in place. */
  const liveEditable = (f: Flat) => f.node.zone !== 'system' && f.node.zone !== 'sealed'
  const discard = () => { if (!cur) return; setEditing(null); setAttempted(false); setDrafts((d) => { const n = { ...d }; delete n[cur.node.path]; return n }) }
  const isEditing = !!cur && editing === cur.node.path
  const draft = cur ? drafts[cur.node.path] ?? curBody : ''
  const issues = useMemo(() => (isEditing ? validate(draft) : []), [isEditing, draft])

  const ctx: MdCtx = { resolve, open: openDoc, docPath: cur?.node.path, onOpenTodoDetail: (td) => setDetailTodoId(td.id), onUndoAgent: undoAgent }
  const previewCtx: MdCtx = { resolve, open: () => {} }
  const toggle = (p: string) => setOpen((o) => { const n = new Set(o); if (n.has(p)) n.delete(p); else n.add(p); return n })
  const home = () => go('docs')
  const createNote = () => {
    const title = newTitle.trim() || t('docs.notes.untitled', { n: notes.length + 1 })
    const path = `my-notes/${Date.now().toString(36)}`
    const body = `---\ntype: note\ncreated: ${ymd(0)}\n---\n\n# ${title}\n\n`
    putDocumentBody(path, body)
    setNotes((n) => [...n, { path, title, at: new Date().toISOString() }])
    setNewOpen(false); setNewTitle(''); setOpen((o) => new Set(o).add('my-notes'))
    go('docs', path)
  }

  /* ---------- pieces ---------- */
  const navIcon = useCallback((n: DocNode) => { if (n.type === 'setting') return Settings; const i = navV.shown.get(n.path)?.icon; return n.path.includes('/') || !i ? undefined : NAV_ICON_MAP[i] }, [navV])
  // One physical-looking vault root: 「文档库」 holds the system directories; owner-created folders are its siblings.
  const treeRootNodes = useMemo<DocNode[]>(() => {
    const rootKids: DocNode[] = settingsNodes(navDocs)
    const rootGuide = byPath.get('AGENTS.md')
    if (rootGuide) rootKids.push({ ...rootGuide.node, title: t('docs.guide.settings'), type: 'setting' })
    return [{ id: 'vault-root', title: t('docs.vault.root'), path: '@vault', type: 'folder', zone: 'open', children: rootKids }, ...settingsNodes(userRootNodes)]
  }, [navDocs, userRootNodes, settingsNodes, byPath, t])
  const tree = <Tree nodes={treeRootNodes} current={param} open={open} toggle={toggle} onOpen={openDoc} onContextMenu={openCtx} recentAgent={recentAgent} iconOf={navIcon} />
  const search = <SearchBox ref={searchRef} value={q} onChange={setQ} />
  const recent = useMemo(() => [...visibleFiles].map((f) => ({ f, m: metaOf(f) })).sort((a, b) => a.m.ago - b.m.ago).slice(0, 6), [files, metaOf])

  /** Entry-point cards for the workbench home: one per top-level system directory and per owner-created folder. */
  const workbenchFolders = useMemo(() => {
    const under = (p: string) => visibleFiles.filter((f) => f.node.type !== 'folder' && f.node.path.startsWith(p + '/')).map((f) => ({ f, m: metaOf(f) })).sort((a, b) => a.m.ago - b.m.ago)
    return navDocs.filter((n) => n.type === 'folder').map((node) => { const list = under(node.path); return { node, count: list.length, ...(list[0] ? { recent: list[0].f } : {}) } })
  }, [navDocs, visibleFiles, metaOf])
  const workbenchUserFolders = useMemo(() => userRootNodes.filter((n) => n.type === 'folder').map((node) => {
    const list = visibleFiles.filter((f) => f.node.type !== 'folder' && f.node.path.startsWith(node.path + '/')).sort((a, b) => metaOf(a).ago - metaOf(b).ago)
    return { node, count: list.length, ...(list[0] ? { recent: list[0] } : {}) }
  }), [userRootNodes, files, metaOf])
  const homeView = (
    <Workbench folders={workbenchFolders} userFolders={workbenchUserFolders} files={visibleFiles} metaOf={metaOf}
      onOpen={openDoc} onNewDoc={() => startCreate('doc', '')} onNewFolder={() => startCreate('folder', '')} onToday={() => openDaily()} />
  )
  const areaView = area && (
    <div className="docs-home stack gap-4">
      <div className="docs-home-heading"><h2>{t('docs.hub.' + area)}</h2><Button variant="ghost" onClick={home}>{t('docs.hub.browse')}</Button></div>
      <DocumentHub go={go} navigationOnly />
      <div className="list docs-flat">{visibleFiles.filter((f) => documentArea(f.node) === area).map((f) => { const m = metaOf(f); return <DocRow key={f.node.path} flat={f} by={m.by} ago={m.ago} agent={m.agent} onOpen={() => openDoc(f.node.path)} /> })}</div>
      {!files.some((f) => documentArea(f.node) === area) && <p className="muted">{t('docs.hub.noDocuments')}</p>}
    </div>
  )

  const titleOf = (n: DocNode): string => (isGuidePath(n.path) ? t('docs.guide.settings') : n.title)
  const folderView = cur && !isDoc && (() => {
    const dir = cur.node
    const guidePath = dir.guide ?? (dir.path === '@vault' ? 'AGENTS.md' : undefined)
    const children = (dir.children ?? []).filter((c) => c.zone !== 'sealed' && !isGuidePath(c.path))
    return (
      <div className="docs-folder-page">
        <header className="docs-folder-head">
          <div className="docs-folder-title"><Folder size={20} aria-hidden /><div><h2>{titleOf(dir)}</h2><p className="faint">{dir.path === '@vault' ? t('docs.vault.root') : dir.path} · {t('docs.folder.count', { n: children.length })}</p></div></div>
          <div className="docs-folder-actions">
            <Button variant="primary" icon={FilePlus2} onClick={() => startCreate('doc', dir.path === '@vault' ? '' : dir.path)}>{t('docs.create.doc')}</Button>
            <Button icon={FolderPlus} onClick={() => startCreate('folder', dir.path === '@vault' ? '' : dir.path)}>{t('docs.create.folder')}</Button>
            {guidePath && byPath.has(guidePath) && <Button icon={Settings} onClick={() => openDoc(guidePath)}>{t('docs.guide.settings')}</Button>}
          </div>
        </header>
        {children.length === 0
          ? <p className="docs-folder-empty">{t('docs.folder.empty')}</p>
          : <div className="docs-folder-grid">{children.map((c) => {
              const f = byPath.get(c.path)
              if (!f) return null
              const m = metaOf(f)
              const isDir = c.type === 'folder'
              const Ic = isDir ? Folder : typeIcon(c.type)
              return (
                <button key={c.path} type="button" className={cx('docs-folder-card', isDir && 'is-dir')} onClick={() => openDoc(c.path)} title={c.path}>
                  <span className="docs-folder-card-ic"><Ic size={17} aria-hidden /></span>
                  <span className="docs-folder-card-main"><span className="clamp-1 docs-folder-card-title">{titleOf(c)}</span><span className="faint clamp-1">{isDir ? t('docs.folder.dirHint') : typeLabel(t, c.type)}</span></span>
                  <span className="docs-folder-card-meta">{m.by === 'agent' ? <><AiMark size={11} aria-hidden />{m.agent ?? t('common.agent')}</> : t('common.you')} · {relTime(isoAgo(m.ago), lang)}</span>
                </button>
              )
            })}</div>}
      </div>
    )
  })()

  const docMeta = (f: Flat) => {
    const fm = parseFrontmatter(curBody); const fields = fm && 'fields' in fm ? fm.fields : {}
    const m = metaOf(f)
    return (
      <div className="docs-props row gap-2 wrap">
        <Pill icon={typeIcon(f.node.type)}>{typeLabel(t, f.node.type)}</Pill>
        {fields.created && <Pill>{t('docs.prop.created', { d: fields.created })}</Pill>}
        {fields.status && <Pill>{fields.status}</Pill>}
        {f.node.zone !== 'open' && <Pill><ZoneMark zone={f.node.zone} />{t(`docs.zone.${f.node.zone}`)}</Pill>}
        <span className="docs-upd faint">{m.by === 'agent' ? <span className="agent-mark"><AiMark size={12} aria-hidden />{m.agent ?? t('common.agent')}</span> : t('common.you')} · {relTime(isoAgo(m.ago), lang)}</span>
      </div>
    )
  }

  const docView = (f: Flat) => (
    <article className="docs-article" aria-label={titleOf(f.node)}>
      {docMeta(f)}
      {f.node.zone === 'system' && <div className="docs-sysnote" role="note"><Info size={16} aria-hidden /><span>{t('docs.sys.note')}</span></div>}
      <LiveDoc key={f.node.path} path={f.node.path} body={curBody} ctx={ctx} live={live} readOnly={!liveEditable(f)} source={sourceMode}
        onSave={(next) => saveLive(f, next)} />
    </article>
  )

  const toolbar = (f: Flat) => (
    <div className="docs-toolbar">
      {phone && <IconButton icon={ArrowLeft} label={t('docs.back')} onClick={home} />}
      {phone
        ? <h2 className="docs-tb-title clamp-1 grow">{titleOf(f.node)}</h2>
        : <nav className="docs-crumb grow" aria-label={t('docs.crumb')}>
            <button className="docs-crumb-b" onClick={home}>{t('nav.docs')}</button>
            {f.trail.map((x) => <span key={x.path} className="row gap-1"><span aria-hidden>/</span><button className="docs-crumb-b" onClick={() => openDoc(x.path)}>{x.title}</button></span>)}
            <span aria-hidden>/</span><span className="docs-crumb-cur clamp-1" aria-current="page">{titleOf(f.node)}</span>
          </nav>}
      {isDoc && !isEditing && (desktop
        ? <IconButton icon={aboutOpen ? PanelRightClose : PanelRightOpen} label={t(aboutOpen ? 'docs.about.hide' : 'docs.about.show')} onClick={() => setAboutOpen((v) => !v)} aria-pressed={aboutOpen} />
        : <IconButton icon={Info} label={t('docs.about.title')} onClick={() => setAboutSheet(true)} />)}
      {isDoc && !isEditing && liveEditable(f) && (
        <IconButton icon={sourceMode ? Eye : FileCode2} label={t(sourceMode ? 'docs.live.toPreview' : 'docs.live.toSource')} onClick={() => setSourceMode((v) => !v)} aria-pressed={sourceMode} />)}
      {isDoc && !isEditing && !liveEditable(f) && (phone
        ? <IconButton icon={Pencil} label={t('common.edit')} onClick={() => startEdit(f)} />
        : <Button icon={Pencil} onClick={() => startEdit(f)}>{t('common.edit')}</Button>)}
    </div>
  )

  let center: ReactNode
  if (q.trim()) center = <div className="docs-pad"><SearchResults q={q} hits={hits} onOpen={openDoc} onClear={() => { setQ(''); searchRef.current?.focus() }} /></div>
  else if (showAll) center = <div className="docs-pad"><AllFiles rows={visibleFileRows} onOpen={openDoc} onBack={home} onAsk={(dir) => { prefillDraft(CHIEF_SESSION, t('docs.all.prefill', { dir })); go('chat', CHIEF_SESSION) }} /></div>
  else if (area) center = <div className="docs-pad">{areaView}</div>
  else if (param && !cur) center = <NotFound path={param} onHome={home} />
  else if (cur && isEditing) center = <Editor phone={phone} title={cur.node.title} body={curBody} draft={draft} setDraft={(v) => setDrafts((d) => ({ ...d, [cur.node.path]: v }))} attempted={attempted} issues={issues} onSave={save}
    onDiscard={() => (draft !== curBody ? setDiscardAsk(true) : discard())} ctx={previewCtx} dirty={draft !== curBody} />
  else if (cur && isDoc) center = <div className="docs-pad">{docView(cur)}</div>
  else if (cur) center = <div className="docs-pad">{folderView}</div>
  else center = <div className="docs-pad">{homeView}</div>

  const showToolbar = cur && !q.trim() && !isEditing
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
        {ctxMenu && ctxView()}
        {modals()}
      </div>
    )
  }

  return (
    <div className="page-full docs-page">
      {desktop && <aside className="docs-side" aria-label={t('docs.tree.label')}><div className="docs-side-top">{search}<IconButton icon={Plus} label={t('docs.create.title')} onClick={() => startCreate('doc', '')} /><IconButton icon={FolderPlus} label={t('docs.create.folder')} onClick={() => startCreate('folder', '')} /></div><div className="docs-side-tree scroll-y">{tree}</div></aside>}
      <div className="docs-main">
        {!desktop && <div className="docs-topsearch"><IconButton icon={PanelLeft} label={t('docs.tree.open')} onClick={() => setDrawer(true)} />{search}</div>}
        {showToolbar && toolbar(cur!)}
        <div className="docs-center" ref={readRef}>{center}</div>
      </div>
      {sideAbout && (
        <aside className="panel docs-about" aria-label={t('docs.about.title')}>
          <div className="panel-body"><AboutPanel node={cur!.node} zone={cur!.node.zone} backlinks={backlinks} revs={revsOf(cur!)} access={accessOf(cur!)} onAccessChange={(a) => void setAccess(cur!, a)} onOpen={openDoc} /></div>
        </aside>
      )}
      {ctxMenu && ctxView()}
      {modals()}
    </div>
  )

  function ctxView() {
    const node = ctxMenu!.node
    const local = node ? localByPath.get(node.path) : undefined
    return createPortal((
      <div className="docs-ctxmenu" style={{ left: ctxMenu!.x, top: ctxMenu!.y }} role="menu"
        onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
        <button role="menuitem" onClick={() => startCreate('doc', ctxMenu!.parent)}><FilePlus2 size={14} aria-hidden />{t('docs.create.doc')}</button>
        <button role="menuitem" onClick={() => startCreate('folder', ctxMenu!.parent)}><FolderPlus size={14} aria-hidden />{t('docs.create.folder')}</button>
        {local && <>
          <div className="docs-ctxsep" role="separator" />
          <button role="menuitem" onClick={() => { setRenameTarget(local); setRenameTitle(local.title); setCtxMenu(null) }}><Pencil size={14} aria-hidden />{t('docs.rename.action')}</button>
          <button role="menuitem" className="is-danger" onClick={() => { setDeleteTarget(local); setCtxMenu(null) }}><Trash2 size={14} aria-hidden />{t('docs.delete.action')}</button>
        </>}
        {!local && node && node.type !== 'folder' && node.zone !== 'system' && !isGuidePath(node.path) && <>
          <div className="docs-ctxsep" role="separator" />
          <button role="menuitem" className="is-danger" onClick={() => { setDeleteNode(node); setCtxMenu(null) }}><Trash2 size={14} aria-hidden />{t('docs.delete.action')}</button>
        </>}
      </div>
    ), document.body)
  }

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
            <AboutPanel node={cur.node} zone={cur.node.zone} backlinks={backlinks} revs={revsOf(cur)} access={accessOf(cur)} onAccessChange={(a) => void setAccess(cur, a)} onOpen={(p) => { setAboutSheet(false); openDoc(p) }} hideTitle />
          </Overlay>
        )}
        <ConfirmDialog open={!!sysAsk} title={t('docs.sys.askTitle')} body={t('docs.sys.askBody')} confirmLabel={t('docs.sys.askOk')} onClose={() => setSysAsk(null)}
          onConfirm={() => { const p = sysAsk!; const f = byPath.get(p); setSysOk((s) => new Set(s).add(p)); if (f) { setAttempted(false); setEditing(p); setDrafts((d) => (d[p] === undefined ? { ...d, [p]: bodyOf(f) } : d)) } }} />
        <ConfirmDialog open={discardAsk} danger title={t('docs.ed.discardTitle')} body={t('docs.ed.discardBody')} confirmLabel={t('docs.ed.discardOk')} onClose={() => setDiscardAsk(false)} onConfirm={discard} />
        <Overlay open={!!create} onClose={() => setCreate(null)} title={create?.kind === 'folder' ? t('docs.create.folder') : t('docs.create.doc')}>
          {create && (
            <form className="stack gap-3" onSubmit={(e) => { e.preventDefault(); submitCreate() }}>
              <Segmented value={create.kind} label={t('docs.create.kind')} onChange={(kind) => setCreate({ ...create, kind: kind as 'doc' | 'folder' })}
                options={[{ value: 'doc', label: t('docs.create.doc') }, { value: 'folder', label: t('docs.create.folder') }]} />
              <label className="stack gap-1">
                <span className="faint">{t('docs.create.parent')}</span>
                <select className="select" value={create.parent} onChange={(e) => setCreate({ ...create, parent: e.target.value })} aria-label={t('docs.create.parent')}>
                  {folderOptions.map((f) => <option key={f.path || '@root'} value={f.path}>{f.path === '' ? f.title : `${f.title} (${f.path})`}</option>)}
                </select>
              </label>
              <label className="stack gap-1">
                <span className="faint">{t('docs.create.name')}</span>
                <input className="input" autoFocus value={createTitle} onChange={(e) => setCreateTitle(e.target.value)} placeholder={t('docs.create.namePh')} aria-label={t('docs.create.name')} />
              </label>
              {create.kind === 'doc' && (
                <div className="stack gap-1">
                  <span className="faint">{t('docs.create.template')}</span>
                  <div className="docs-tpl-grid" role="radiogroup" aria-label={t('docs.create.template')}>
                    {DOC_TEMPLATES.map((tpl) => (
                      <button key={tpl.id} type="button" role="radio" aria-checked={createTpl === tpl.id} className={cx('docs-tpl', createTpl === tpl.id && 'is-on')} onClick={() => setCreateTpl(tpl.id)}>
                        <strong>{t(tpl.labelKey)}</strong>
                        <span>{t(tpl.descKey)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                <Button variant="ghost" type="button" onClick={() => setCreate(null)}>{t('common.cancel')}</Button>
                <Button variant="primary" type="submit" disabled={createTitle.trim() === ''}>{create.kind === 'folder' ? t('docs.create.folder') : t('docs.create.doc')}</Button>
              </div>
            </form>
          )}
        </Overlay>
        <Overlay open={!!renameTarget} onClose={() => setRenameTarget(null)} title={t('docs.rename.title')}>
          <form className="stack gap-3" onSubmit={(e) => { e.preventDefault(); submitRename() }}>
            <input className="input" autoFocus value={renameTitle} onChange={(e) => setRenameTitle(e.target.value)} aria-label={t('docs.rename.title')} />
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button variant="ghost" type="button" onClick={() => setRenameTarget(null)}>{t('common.cancel')}</Button>
              <Button variant="primary" type="submit" disabled={renameTitle.trim() === ''}>{t('docs.rename.save')}</Button>
            </div>
          </form>
        </Overlay>
        <ConfirmDialog open={!!deleteTarget} danger title={t('docs.delete.title')} body={t('docs.delete.body', { name: deleteTarget?.title ?? '' })} confirmLabel={t('docs.delete.action')} onClose={() => setDeleteTarget(null)}
          onConfirm={() => { if (deleteTarget) deleteLocal(deleteTarget) }} />
        <ConfirmDialog open={!!deleteNode} danger title={t('docs.delete.title')} body={t('docs.delete.bodyDoc', { name: deleteNode?.title ?? '' })} confirmLabel={t('docs.delete.action')} onClose={() => setDeleteNode(null)}
          onConfirm={() => {
            if (!deleteNode) return
            const target = deleteNode
            setDeleteNode(null)
            setDeletedPaths((prev) => new Set(prev).add(target.path))
            putDocumentBody(target.path, undefined, { updatedAt: new Date().toISOString(), by: 'human' })
            if (param === target.path) go('docs')
            toast(t('docs.delete.done', { name: target.title }))
          }} />
        {detailTodo && (
          <TodoDetailSheet
            todo={detailTodo}
            open
            onClose={() => setDetailTodoId(null)}
            onStart={() => setLaunchingTodoId(detailTodo.id)}
            onOpenDoc={(path) => { setDetailTodoId(null); openDoc(path) }}
          />
        )}
        {launchingTodo && (
          <TodoLaunchPopover
            todo={launchingTodo}
            open
            onClose={() => setLaunchingTodoId(null)}
            onLaunched={(r) => go('chat', r.sessionId)}
          />
        )}
      </>
    )
  }
}

