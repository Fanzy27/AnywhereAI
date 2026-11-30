import { useEffect, useMemo, useState } from 'react'
import { ExternalLink, Play } from 'lucide-react'
import { FileText, X } from '../../ui/icons'
import type { DocNode, TodoItem } from '../../data/types'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { todoStateOf } from '../../lib/todoSessions'
import { Button, Overlay, Segmented } from '../../ui'
import './todo-launch.css'

type Prio = NonNullable<TodoItem['priority']> | 'none'
const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])
const lines = (text: string) => text.split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean)

/**
 * Detail sheet for one todo (modal on desktop, bottom sheet on phone). Edits the fields the launch prompt already uses —
 * notes, acceptance, links, priority, due — plus the assigned agent (`launch.agentId`, the launch dialog's default).
 * Everything is saved into the todo's Markdown line in one patch (store.updateTodo); nothing new is invented in the format.
 */
export function TodoDetailSheet({ todo, open, onClose, onStart, onOpenDoc }: {
  todo: TodoItem
  open: boolean
  onClose: () => void
  /** "Save and start": called with the saved todo id after the patch (the page opens the launch dialog). */
  onStart?: () => void
  onOpenDoc?: (path: string) => void
}) {
  const t = useT()
  const { updateTodo, ensureTodoDetailDoc, agents, devices, docs, toast } = useStore()
  const deviceLabel = (a: (typeof agents)[number]) => a.deviceName ?? (a.deviceId ? devices.find((d) => d.id === a.deviceId)?.name : undefined)
  const [text, setText] = useState(todo.text)
  const [notes, setNotes] = useState(todo.notes ?? '')
  const [accept, setAccept] = useState((todo.acceptance ?? []).join('\n'))
  const [links, setLinks] = useState<string[]>(todo.links ?? [])
  const [linkDraft, setLinkDraft] = useState('')
  const [prio, setPrio] = useState<Prio>(todo.priority ?? 'none')
  const [due, setDue] = useState(todo.due ?? '')
  const [agentId, setAgentId] = useState(todo.launch?.agentId ?? '')

  useEffect(() => {
    if (!open) return
    setText(todo.text); setNotes(todo.notes ?? ''); setAccept((todo.acceptance ?? []).join('\n')); setLinks(todo.links ?? [])
    setLinkDraft(''); setPrio(todo.priority ?? 'none'); setDue(todo.due ?? ''); setAgentId(todo.launch?.agentId ?? '')
    // reset only when the sheet opens or another todo is shown, not on every live re-parse of the same line
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, todo.id])

  const files = useMemo(() => flat(docs).filter((n) => n.type !== 'folder' && !n.path.startsWith('system/')), [docs])
  const titleOf = (path: string) => files.find((f) => f.path === path)?.title
  const eligible = useMemo(() => agents.filter((a) => a.kind === 'cli' || a.kind === 'server-bot' || a.kind === 'device-bot'), [agents])
  const addLink = (raw: string) => {
    const v = raw.trim().replace(/^\[\[|\]\]$/g, '')
    if (!v) return
    const hit = files.find((f) => f.path === v) ?? files.find((f) => f.title.toLowerCase() === v.toLowerCase())
    const path = hit?.path ?? v
    if (!links.includes(path)) setLinks([...links, path])
    setLinkDraft('')
  }

  const draftPatch = () => {
    const pending = linkDraft.trim() ? [...links, linkDraft.trim()] : links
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
  return (
    <Overlay open={open} onClose={onClose} title={t('todoDetail.title')}>
      <form className="tl td" onSubmit={(e) => { e.preventDefault(); if (save()) onClose() }}>
        <div className="tl-row">
          <label className="tl-label" htmlFor="td-text">{t('todoDetail.text')}</label>
          <input id="td-text" className="td-input" value={text} onChange={(e) => setText(e.target.value)} />
          <span className="td-meta">{t('todoDetail.state', { state: t(`todoLaunch.state.${state}`) })}{todo.source ? ' · ' + t('todoDetail.source', { source: todo.source.source }) : ''}</span>
        </div>

        {(todo.detailDoc || onOpenDoc) && (
          <div className="tl-row">
            <span className="tl-label">{t('todoDetail.detailDoc')}</span>
            {todo.detailDoc ? (
              <div className="td-detail-doc">
                <FileText size={13} aria-hidden />
                <span className="td-detail-path">{titleOf(todo.detailDoc) ?? todo.detailDoc}</span>
                <code>{todo.detailDoc}</code>
                {onOpenDoc && (
                  <Button type="button" size="sm" variant="secondary" icon={ExternalLink} onClick={openOrCreateDetailDoc}>
                    {t('todoDetail.detailDocOpen')}
                  </Button>
                )}
              </div>
            ) : (
              <div className="td-detail-doc is-empty">
                <span className="td-meta">{t('todoDetail.detailDocHint')}</span>
                <Button type="button" size="sm" variant="secondary" icon={ExternalLink} onClick={openOrCreateDetailDoc}>
                  {t('todoDetail.detailDocCreate')}
                </Button>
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
            <div className="td-due">
              <input id="td-due" type="date" className="td-input" value={due} onChange={(e) => setDue(e.target.value)} />
              {due && <button type="button" className="td-x" aria-label={t('todoDetail.dueClear')} onClick={() => setDue('')}><X size={14} aria-hidden /></button>}
            </div>
          </div>
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-agent">{t('todoDetail.agent')}</label>
          <select id="td-agent" className="td-input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">{t('todoDetail.agentAuto')}</option>
            {eligible.map((a) => {
              const dev = deviceLabel(a)
              return <option key={a.id} value={a.id}>{a.state === 'offline' ? t('todoDetail.agentOffline', { name: a.name }) : a.name}{dev ? ` · ${dev}` : ''}</option>
            })}
            {agentId && !eligible.some((a) => a.id === agentId) && <option value={agentId}>{agentId}</option>}
          </select>
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-notes">{t('todoDetail.notes')}</label>
          <textarea id="td-notes" className="tl-prompt-input" rows={3} value={notes} placeholder={t('todoDetail.notesPh')} onChange={(e) => setNotes(e.target.value)} />
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-accept">{t('todoDetail.accept')}</label>
          <textarea id="td-accept" className="tl-prompt-input" rows={3} value={accept} placeholder={t('todoDetail.acceptPh')} onChange={(e) => setAccept(e.target.value)} />
        </div>

        <div className="tl-row">
          <label className="tl-label" htmlFor="td-link">{t('todoDetail.links')}</label>
          {links.length > 0 && (
            <ul className="td-links">
              {links.map((p) => (
                <li key={p} className="td-link">
                  <button type="button" className="td-link-open" disabled={!onOpenDoc || /^https?:/.test(p)} onClick={() => onOpenDoc?.(p)} aria-label={t('todoDetail.linkOpen', { path: p })}>
                    <FileText size={13} aria-hidden /><span>{titleOf(p) ?? p}</span>{titleOf(p) && <code>{p}</code>}
                  </button>
                  <button type="button" className="td-x" aria-label={t('todoDetail.linkRemove', { path: p })} onClick={() => setLinks(links.filter((x) => x !== p))}><X size={13} aria-hidden /></button>
                </li>
              ))}
            </ul>
          )}
          <div className="td-due">
            <input id="td-link" className="td-input" list="td-doclist" value={linkDraft} placeholder={t('todoDetail.linksPh')}
              onChange={(e) => setLinkDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addLink(linkDraft) } }} />
            <Button type="button" disabled={!linkDraft.trim()} onClick={() => addLink(linkDraft)}>{t('todoDetail.linkAdd')}</Button>
          </div>
          <datalist id="td-doclist">{files.slice(0, 400).map((f) => <option key={f.path} value={f.path}>{f.title}</option>)}</datalist>
        </div>

        <div className="tl-foot">
          <Button type="button" variant="ghost" onClick={onClose}>{t('todoDetail.cancel')}</Button>
          {onStart && <Button type="button" icon={Play} onClick={() => { save(); onClose(); onStart() }}>{t('todoDetail.saveStart')}</Button>}
          <Button type="submit" variant="primary">{t('todoDetail.save')}</Button>
        </div>
      </form>
    </Overlay>
  )
}
