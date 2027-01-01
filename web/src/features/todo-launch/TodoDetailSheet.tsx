import { useEffect, useMemo, useRef, useState } from 'react'
import { Briefcase, ChevronDown, ChevronUp, Compass, ExternalLink, MessageCircle, Play, Trash2 } from 'lucide-react'
import { AiMark, FileText, Plus, X } from '../../ui/icons'
import type { DocNode, TodoItem } from '../../data/types'
import { docBackend, useDemoMode, useLiveMode } from '../../lib/api'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useMonitor } from '../../lib/api/monitor'
import { todoStateOf } from '../../lib/todoSessions'
import { BODIES } from '../../kernel/demoDocs'
import { Markdown, type MdCtx } from '../../kernel/markdownBridge'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { filterEligibleTodoAgents, mergeTodoLinks, resolveTodoLink } from './todoDetailModel'
import {
  AgentTile,
  AutoGrowTextarea,
  Button,
  DateField,
  Overlay,
  Pill,
  Segmented,
  SelectField,
  type SelectOption,
} from '../../ui'
import '../../pages/docs/docs.css'
import './todo-launch.css'

type Prio = NonNullable<TodoItem['priority']> | 'none'
const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])
const lines = (text: string) => text.split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean)

/**
 * Detail sheet for one todo (modal on desktop, bottom sheet on phone). Edits the fields the launch prompt already uses —
 * notes, acceptance, links, priority, due — plus the assigned agent (`launch.agentId`, the launch dialog's default).
 * Also previews the linked `detailDoc` inline so users never have to jump into Docs just to read context.
 */
export function TodoDetailSheet({ todo, open, onClose, onStart, onOpenDoc, onOpenSession, onPreviewDoc }: {
  todo: TodoItem
  open: boolean
  onClose: () => void
  /** "Save and start": called with the saved todo id after the patch (the page opens the launch dialog). */
  onStart?: () => void
  onOpenDoc?: (path: string) => void
  onOpenSession?: (sessionId: string) => void
  onPreviewDoc?: (path: string) => void
}) {
  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const demo = useDemoMode()
  const { updateTodo, deleteTodo, ensureTodoDetailDoc, agents, devices, docs, documentBodies, sessions, toast } = useStore()
  const monitorAgentId = useMonitor().data?.agentId ?? null
  const deviceLabel = (a: (typeof agents)[number]) => a.deviceName ?? (a.deviceId ? devices.find((d) => d.id === a.deviceId)?.name : undefined)
  const [text, setText] = useState(todo.text)
  const [notes, setNotes] = useState(todo.notes ?? '')
  const [accept, setAccept] = useState((todo.acceptance ?? []).join('\n'))
  const [links, setLinks] = useState<string[]>(todo.links ?? [])
  const [linkDraft, setLinkDraft] = useState('')
  const [prio, setPrio] = useState<Prio>(todo.priority ?? 'none')
  const [due, setDue] = useState(todo.due ?? '')
  const [agentId, setAgentId] = useState(todo.launch?.agentId ?? '')
  const [detailExpanded, setDetailExpanded] = useState(false)
  const [fetchedDetail, setFetchedDetail] = useState<{ path: string; body: string | null }>({ path: '', body: null })
  const fetchSeqRef = useRef(0)

  useEffect(() => {
    if (!open) return
    setText(todo.text); setNotes(todo.notes ?? ''); setAccept((todo.acceptance ?? []).join('\n')); setLinks(todo.links ?? [])
    setLinkDraft(''); setPrio(todo.priority ?? 'none'); setDue(todo.due ?? ''); setAgentId(todo.launch?.agentId ?? '')
    setDetailExpanded(false)
    // reset only when the sheet opens or another todo is shown, not on every live re-parse of the same line
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, todo.id])

  const detailDocPath = todo.detailDoc
  const cachedDetailBody = detailDocPath
    ? (documentBodies[detailDocPath] ?? (demo ? BODIES[lang]?.[detailDocPath] : undefined))
    : undefined

  useEffect(() => {
    if (!open || !detailDocPath) return
    if (typeof cachedDetailBody === 'string') return
    if (!live) return
    const seq = ++fetchSeqRef.current
    void docBackend().get(detailDocPath)
      .then((res) => {
        if (fetchSeqRef.current !== seq) return
        setFetchedDetail({ path: detailDocPath, body: res?.body ?? null })
      })
      .catch(() => {
        if (fetchSeqRef.current !== seq) return
        setFetchedDetail({ path: detailDocPath, body: null })
      })
  }, [open, detailDocPath, cachedDetailBody, live])

  const detailDocBody = typeof cachedDetailBody === 'string'
    ? cachedDetailBody
    : (detailDocPath && fetchedDetail.path === detailDocPath ? fetchedDetail.body : null)
  const detailDocHasBody = Boolean(detailDocBody && detailDocBody.replace(/^---[\s\S]*?---\s*/, '').trim().length > 0)
  const detailDocLong = Boolean(detailDocBody && detailDocBody.split('\n').length > 9)

  const files = useMemo(() => flat(docs).filter((n) => n.type !== 'folder' && !n.path.startsWith('system/')), [docs])
  const titleOf = (path: string) => files.find((f) => f.path === path)?.title
  const previewPath = (path: string) => {
    if (onPreviewDoc) onPreviewDoc(path)
    else openDocQuickPreview({ path, title: titleOf(path) })
  }
  const detailMdCtx = useMemo<MdCtx>(() => ({
    resolve: (target: string) => {
      const clean = target.trim().replace(/\.md$/i, '')
      const lc = clean.toLowerCase()
      const hit = files.find((f) => f.path === clean || f.path.toLowerCase() === lc || f.title.toLowerCase() === lc)
      return hit ? { path: hit.path, title: hit.title } : null
    },
    open: (path: string) => previewPath(path),
    docPath: detailDocPath,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [files, detailDocPath, onPreviewDoc])

  const boundSession = useMemo(() => {
    if (todo.activeSessionId) {
      const active = sessions.find((s) => s.id === todo.activeSessionId && s.state !== 'archived')
      if (active) return active
    }
    return undefined
  }, [todo.activeSessionId, sessions])

  const eligible = useMemo(() => filterEligibleTodoAgents(agents, monitorAgentId), [agents, monitorAgentId])

  const agentOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      {
        value: '',
        label: t('todoDetail.agentAuto'),
        icon: <Compass size={16} strokeWidth={1.75} aria-hidden />,
      },
      ...eligible.map((a) => {
        const dev = deviceLabel(a)
        const offline = a.state === 'offline'
        return {
          value: a.id,
          label: a.name,
          hint: dev,
          meta: offline ? t('status.agent.offline') : undefined,
          icon: <AgentTile agent={a} size="sm" />,
          keywords: [a.name, dev, a.role, a.model].filter(Boolean).join(' '),
        }
      }),
    ]
    if (agentId && !eligible.some((a) => a.id === agentId)) {
      list.push({ value: agentId, label: agentId })
    }
    return list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible, agentId, devices, t])

  const linkDocOptions = useMemo<SelectOption[]>(() => {
    const existing = new Set(links)
    return files
      .filter((f) => !existing.has(f.path))
      .slice(0, 400)
      .map((f) => ({
        value: f.path,
        label: f.title || f.path,
        hint: f.path,
        icon: <FileText size={15} strokeWidth={1.75} aria-hidden />,
        keywords: `${f.title} ${f.path}`,
      }))
  }, [files, links])

  const addLink = (raw: string) => {
    const path = resolveTodoLink(raw, files)
    if (!path) return
    if (!links.includes(path)) setLinks([...links, path])
    setLinkDraft('')
  }

  const draftPatch = () => {
    const pending = mergeTodoLinks(links, linkDraft, files)
    return {
      ...(text.trim() && text.trim() !== todo.text ? { text: text.trim() } : {}),
      notes: notes.trim() || undefined,
      acceptance: lines(accept).length ? lines(accept) : undefined,
      links: pending.length ? pending : undefined,
      priority: prio === 'none' ? undefined : prio,
      due: due || undefined,
      launch: { ...todo.launch, agentId: agentId || undefined },
    }
  }

  const save = (): boolean => {
    const ok = updateTodo(todo.id, draftPatch())
    if (ok) toast(t('todoDetail.saved'), { tone: 'ok' })
    return true
  }

  const openOrCreateDetailDoc = () => {
    if (!onOpenDoc) return
    const path = ensureTodoDetailDoc(todo.id, draftPatch())
    if (path) onOpenDoc(path)
  }

  const state = todoStateOf(todo)
  const stateTone = state === 'done' ? 'ok' : state === 'running' ? 'accent' : state === 'review' ? 'warn' : undefined

  return (
    <Overlay open={open} onClose={onClose} title={t('todoDetail.title')}>
      <form className="tl td" onSubmit={(e) => { e.preventDefault(); if (save()) onClose() }}>
        <div className="tl-row td-hero-row">
          <label className="tl-label" htmlFor="td-text">{t('todoDetail.text')}</label>
          <input id="td-text" className="td-input td-title-input" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="td-meta-bar">
            <Pill tone={stateTone}>{t(`todoLaunch.state.${state}`)}</Pill>
            {todo.project && (
              <span className="td-meta-chip">
                <Briefcase size={11} aria-hidden />
                <span>{todo.project}</span>
              </span>
            )}
            {todo.source && <span className="td-meta">{t('todoDetail.source', { source: todo.source.source })}</span>}
            {!todo.source && todo.by === 'agent' && (
              <span className="td-meta td-meta-agent">
                <AiMark size={11} aria-hidden />
                <span>{t('todoDetail.byAgent')}</span>
              </span>
            )}
          </div>
        </div>

        {(todo.detailDoc || onOpenDoc) && (
          <div className="tl-row">
            <span className="tl-label">{t('todoDetail.detailDoc')}</span>
            {todo.detailDoc ? (
              <div className="td-detail-card" data-testid="todo-detail-doc-card">
                <div className="td-detail-doc">
                  <span className="td-doc-ic" aria-hidden><FileText size={16} strokeWidth={1.75} /></span>
                  <div className="td-doc-copy">
                    <span className="td-detail-path">{titleOf(todo.detailDoc) ?? todo.detailDoc}</span>
                    <code>{todo.detailDoc}</code>
                  </div>
                  {onOpenDoc && (
                    <button type="button" className="td-doc-pill" onClick={openOrCreateDetailDoc}>
                      <span>{t('todoDetail.editInDocs')}</span>
                      <ExternalLink size={12} strokeWidth={1.9} aria-hidden />
                    </button>
                  )}
                </div>
                {detailDocHasBody && detailDocBody && (
                  <div className="td-detail-preview-wrap">
                    <div className={`td-detail-preview${detailExpanded ? ' is-expanded' : ''}`} data-testid="todo-detail-doc-inline">
                      <Markdown body={detailDocBody} ctx={detailMdCtx} />
                    </div>
                    {detailDocLong && (
                      <button
                        type="button"
                        className="td-detail-expand"
                        onClick={() => setDetailExpanded((v) => !v)}
                      >
                        {detailExpanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
                        <span>{t(detailExpanded ? 'todoDetail.collapseDoc' : 'todoDetail.expandDoc')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="td-detail-doc is-empty">
                <span className="td-doc-ic" aria-hidden><FileText size={16} strokeWidth={1.75} /></span>
                <div className="td-doc-copy">
                  <span className="td-meta">{t('todoDetail.detailDocHint')}</span>
                </div>
                <button type="button" className="td-doc-pill" onClick={openOrCreateDetailDoc}>
                  <Plus size={13} strokeWidth={2} aria-hidden />
                  <span>{t('todoDetail.detailDocCreate')}</span>
                </button>
              </div>
            )}
          </div>
        )}

        <div className="td-grid">
          <div className="tl-row">
            <span className="tl-label">{t('todoDetail.prio')}</span>
            <Segmented label={t('todoDetail.prio')} value={prio} onChange={setPrio}
              options={(['none', 'high', 'medium', 'low'] as Prio[]).map((v) => ({ value: v, label: t(`todoLaunch.prio.${v}`) }))} />
          </div>
          <div className="tl-row">
            <label className="tl-label" htmlFor="td-due">{t('todoDetail.due')}</label>
            <DateField
              id="td-due"
              value={due}
              onChange={setDue}
              ariaLabel={t('todoDetail.due')}
              sheetTitle={t('todoDetail.due')}
              clearable
            />
          </div>
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-agent">{t('todoDetail.agent')}</label>
          <SelectField
            id="td-agent"
            value={agentId}
            options={agentOptions}
            onChange={setAgentId}
            ariaLabel={t('todoDetail.agent')}
            sheetTitle={t('todoDetail.agent')}
          />
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-notes">{t('todoDetail.notes')}</label>
          <AutoGrowTextarea
            id="td-notes"
            className="tl-prompt-input"
            minRows={3}
            value={notes}
            placeholder={t('todoDetail.notesPh')}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-accept">{t('todoDetail.accept')}</label>
          <AutoGrowTextarea
            id="td-accept"
            className="tl-prompt-input"
            minRows={2}
            value={accept}
            placeholder={t('todoDetail.acceptPh')}
            onChange={(e) => setAccept(e.target.value)}
          />
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-link">{t('todoDetail.links')}</label>
          {links.length > 0 && (
            <ul className="td-links">
              {links.map((p) => (
                <li key={p} className="td-link">
                  <button type="button" className="td-link-open" disabled={/^https?:/.test(p)} onClick={() => previewPath(p)} aria-label={t('todoDetail.linkOpen', { path: p })}>
                    <FileText size={14} aria-hidden />
                    <span>{titleOf(p) ?? p}</span>
                    {titleOf(p) && <code>{p}</code>}
                  </button>
                  <button type="button" className="td-x" aria-label={t('todoDetail.linkRemove', { path: p })} onClick={() => setLinks(links.filter((x) => x !== p))}><X size={14} aria-hidden /></button>
                </li>
              ))}
            </ul>
          )}
          {linkDocOptions.length > 0 && (
            <SelectField
              value=""
              options={linkDocOptions}
              onChange={(picked) => addLink(picked)}
              placeholder={t('todoDetail.linksPh')}
              ariaLabel={t('todoDetail.links')}
              sheetTitle={t('todoDetail.links')}
              searchable
              className="td-doc-select"
            />
          )}
          <div className="td-due">
            <input
              id="td-link"
              className="td-input"
              value={linkDraft}
              placeholder={t('todoDetail.linksPh')}
              onChange={(e) => setLinkDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addLink(linkDraft) } }}
            />
            <Button type="button" size="sm" disabled={!linkDraft.trim()} onClick={() => addLink(linkDraft)}>{t('todoDetail.linkAdd')}</Button>
          </div>
        </div>

        <div className="tl-foot">
          <Button
            type="button"
            variant="danger"
            icon={Trash2}
            style={{ marginRight: 'auto' }}
            data-testid="todo-detail-delete-btn"
            onClick={() => {
              deleteTodo(todo.id)
              onClose()
            }}
          >
            {t('todo.ctx.delete')}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>{t('todoDetail.cancel')}</Button>
          {boundSession && onOpenSession ? (
            <Button type="button" variant="secondary" icon={MessageCircle} onClick={() => { save(); onClose(); onOpenSession(boundSession.id) }}>
              {t('todoDetail.openSession')}
            </Button>
          ) : onStart ? (
            <Button type="button" variant="secondary" icon={Play} onClick={() => { save(); onClose(); onStart() }}>{t('todoDetail.saveStart')}</Button>
          ) : null}
          <Button type="submit" variant="primary">{t('todoDetail.save')}</Button>
        </div>
      </form>
    </Overlay>
  )
}
