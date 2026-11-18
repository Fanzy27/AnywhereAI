/**
 * INBOX — the single question this screen answers: "Which things need my decision? Let me clear them one by one, fast."
 * Progress bar (goal gradient) → filter → blocking group, then pending group, all as ProposalCards.
 * Desktop: J/K/A/X/E/Enter, edit panel on the right. Phone: edit sheet. Empty: a calm "done" moment.
 * De-noise (DESIGN.md §5.1): cards are separated by space only; with a keyboard only the focused card's primary action
 * is accent-filled (Von Restorff), the shortcut legend is folded behind one quiet toggle instead of a resident Kbd row.
 */
import './inbox.css'
import { useEffect, useId, useMemo, useState } from 'react'
import { ChevronDown, Inbox as InboxIcon, Keyboard, X } from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { clock, dayLabel } from '../../lib/format'
import { useActivePage } from '../../lib/active'
import type { CalEvent, InboxItem } from '../../data/types'
import { localIso } from '../../data/mock'
import { suggestSlot, toItem } from '../calendar/cal-utils'
import { ProposalCard } from '../../features/ProposalCard'
import { Button, Card, EmptyState, IconButton, Kbd, Overlay, Progress, Segmented, Skeleton, cx } from '../../ui'

type Filter = 'all' | 'need' | 'proposal' | 'suggestion'
const matches = (f: Filter, i: InboxItem) =>
  f === 'all' ? true
  : f === 'need' ? i.urgency === 'blocking'
  : f === 'proposal' ? i.kind === 'proposal' || i.kind === 'confirm' || i.kind === 'conflict'
  : i.kind === 'suggestion' || i.kind === 'question'

function useFakeLoad(ms = 300) {
  const [loading, setLoading] = useState(true)
  useEffect(() => { const id = setTimeout(() => setLoading(false), ms); return () => clearTimeout(id) }, [ms])
  return loading
}

export default function Page({ param, go }: PageProps) {
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const { inbox, handledIds, inboxTotal, approve, reject } = useStore()
  const t = useT()
  const bp = useBreakpoint()
  const desktop = bp === 'desktop'
  const kbd = bp !== 'phone'
  const loading = useFakeLoad()
  const [filter, setFilter] = useState<Filter>('all')
  const [focusIdx, setFocusIdx] = useState(0)
  const [editId, setEditId] = useState<string | null>(null)
  const [showKeys, setShowKeys] = useState(false)

  const visible = useMemo(() => inbox.filter((i) => matches(filter, i)), [inbox, filter])
  const groups = useMemo(() => ([
    { key: 'blocking' as const, items: visible.filter((i) => i.urgency === 'blocking') },
    { key: 'pending' as const, items: visible.filter((i) => i.urgency !== 'blocking') },
  ]), [visible])
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups])
  const fi = flat.length ? Math.min(focusIdx, flat.length - 1) : -1
  const focusedId = fi >= 0 ? flat[fi].id : null
  const editItem = inbox.find((i) => i.id === editId) ?? null
  useEffect(() => { if (editId && !editItem) setEditId(null) }, [editId, editItem])

  // Deep link: #/inbox/<id> scrolls to and focuses that card.
  useEffect(() => {
    if (loading || !param) return
    const i = flat.findIndex((x) => x.id === param)
    if (i < 0) return
    setFocusIdx(i)
    requestAnimationFrame(() => {
      const el = document.getElementById(`inbox-item-${param}`)
      el?.scrollIntoView({ block: 'center' })
      el?.focus({ preventScroll: true })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, param])

  // Keep the keyboard-focused card in view.
  useEffect(() => {
    if (!kbd || !focusedId) return
    document.getElementById(`inbox-item-${focusedId}`)?.scrollIntoView({ block: 'nearest' })
  }, [focusedId, kbd])

  // Keyboard: only when no text field has focus and no dialog is open.
  useEffect(() => {
    if (!kbd || !onActive) return
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Escape' && editId && desktop) { setEditId(null); return }
      const el = e.target as HTMLElement | null
      if (el?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (document.querySelector('[role="dialog"]')) return
      if (editId) return
      const cur = fi >= 0 ? flat[fi] : null
      const k = e.key.toLowerCase()
      if (k === 'j') { e.preventDefault(); setFocusIdx(Math.min(fi + 1, flat.length - 1)) }
      else if (k === 'k') { e.preventDefault(); setFocusIdx(Math.max(fi - 1, 0)) }
      else if (!cur) return
      else if (k === 'a') { if (cur.kind === 'question') return; e.preventDefault(); cur.kind === 'conflict' || cur.external ? setEditId(cur.id) : approve(cur.id) }
      else if (k === 'x') { e.preventDefault(); reject(cur.id) }
      else if (k === 'e') { if (cur.kind === 'question') return; e.preventDefault(); setEditId(cur.id) }
      else if (e.key === 'Enter') {
        if (el?.closest('button, a, [role="tab"]')) return
        e.preventDefault()
        document.getElementById(`inbox-item-${cur.id}`)?.querySelector<HTMLElement>('.pc-toggle')?.click()
      }
    }
    document.addEventListener('keydown', on)
    return () => document.removeEventListener('keydown', on)
  }, [kbd, onActive, desktop, editId, flat, fi, approve, reject])

  if (loading) return (
    <div className="page page-narrow" role="status" aria-label={t('inbox.loading')}>
      <div className="stack gap-3"><Skeleton w={140} h={16} /><Skeleton h={6} /></div>
      {[0, 1, 2].map((i) => <Card key={i}><div className="stack gap-3"><Skeleton w="40%" /><Skeleton h={18} /><Skeleton w="75%" /><Skeleton w="60%" /></div></Card>)}
    </div>
  )

  if (inbox.length === 0) return <Done count={handledIds.length} go={go} />

  const done = handledIds.length
  const list = (
    <>
      <div className="inbox-head">
        <div className="row gap-3" style={{ justifyContent: 'space-between' }}>
          <strong className="inbox-progress-text">{t('inbox.progress', { done, total: Math.max(inboxTotal, done + inbox.length) })}</strong>
        </div>
        <div aria-label={t('inbox.progressLabel')}><Progress value={done / Math.max(1, Math.max(inboxTotal, done + inbox.length))} /></div>
        <div className="inbox-filter">
          <Segmented<Filter> label={t('inbox.filter.label')} value={filter} onChange={(f) => { setFilter(f); setFocusIdx(0) }}
            options={(['all', 'need', 'proposal', 'suggestion'] as Filter[]).map((f) => ({ value: f, label: t(`inbox.filter.${f}`) }))} />
        </div>
      </div>

      {flat.length === 0 ? (
        <EmptyState icon={InboxIcon} title={t('inbox.filterEmpty')} body={t('inbox.filterEmptyBody')}
          action={<Button onClick={() => setFilter('all')}>{t('inbox.showAll')}</Button>} />
      ) : (
        <div className="stack gap-6" aria-label={t('inbox.listLabel')}>
          {groups.filter((g) => g.items.length).map((g) => (
            <section key={g.key} className="stack gap-3" aria-label={t(`inbox.group.${g.key}`)}>
              <h2 className="inbox-group"><span>{t(`inbox.group.${g.key}`)}</span><span className="inbox-count">{g.items.length}</span></h2>
              {g.items.map((it) => (
                <div key={it.id} id={`inbox-item-${it.id}`} className="inbox-item" tabIndex={-1}
                  onClick={() => kbd && setFocusIdx(flat.findIndex((x) => x.id === it.id))}>
                  <ProposalCard item={it} focused={kbd && it.id === focusedId} emphasis={!kbd || it.id === focusedId} onOpen={() => setEditId(it.id)} />
                </div>
              ))}
            </section>
          ))}
        </div>
      )}

      {kbd && (
        <div className="inbox-kbd">
          <button className="inbox-kbd-toggle" aria-expanded={showKeys} onClick={() => setShowKeys(!showKeys)}>
            <Keyboard size={14} aria-hidden />{t('inbox.kbd.label')}<ChevronDown size={14} style={{ transform: showKeys ? 'rotate(180deg)' : undefined }} aria-hidden />
          </button>
          {showKeys && (
            <div className="inbox-kbd-list kbd-show" role="note" aria-label={t('inbox.kbd.label')}>
              <span><Kbd>J</Kbd><Kbd>K</Kbd> {t('inbox.kbd.move')}</span>
              <span><Kbd>A</Kbd> {t('inbox.kbd.approve')}</span>
              <span><Kbd>X</Kbd> {t('inbox.kbd.reject')}</span>
              <span><Kbd>E</Kbd> {t('inbox.kbd.edit')}</span>
              <span><Kbd>Enter</Kbd> {t('inbox.kbd.expand')}</span>
            </div>
          )}
        </div>
      )}
    </>
  )

  const title = editItem?.kind === 'conflict' ? t('inbox.conflict.title') : t('inbox.edit.title')
  if (desktop) return (
    <div className="page-full">
      <div className="split">
        <div className="split-list"><div className="page page-narrow">{list}</div></div>
        {editItem && (
          <aside className="split-detail panel" aria-label={title}>
            <div className="panel-head"><h3>{title}</h3><IconButton icon={X} label={t('common.close')} onClick={() => setEditId(null)} /></div>
            <div className="panel-body"><EditForm key={editItem.id} item={editItem} onClose={() => setEditId(null)} /></div>
          </aside>
        )}
      </div>
    </div>
  )
  return (
    <div className="page page-narrow">
      {list}
      {editItem && (
        <Overlay open onClose={() => setEditId(null)} title={title}>
          <EditForm key={editItem.id} item={editItem} onClose={() => setEditId(null)} />
        </Overlay>
      )}
    </div>
  )
}

/* ---------- edit / conflict form (panel on desktop, sheet elsewhere) ---------- */
const CONFLICT_IDS = ['ev_5', 'ev_p1'] as const
const toLocalInput = (s: string) => s.slice(0, 16)

function EditForm({ item, onClose }: { item: InboxItem; onClose: () => void }) {
  const { events, agents, approve } = useStore()
  const t = useT(); const lang = useLang()
  const uid = useId()
  const att = (item.attachedEvents ?? []).map((id) => events.find((e) => e.id === id)).filter((e): e is CalEvent => !!e)
  const [title, setTitle] = useState(item.title)
  const [times, setTimes] = useState<Record<string, { s: string; e: string }>>(() => Object.fromEntries(att.map((e) => [e.id, { s: toLocalInput(e.start), e: toLocalInput(e.end) }])))
  const [exec, setExec] = useState(() => (agents.find((a) => item.impact.some((x) => x.includes(a.name))) ?? agents.find((a) => a.id === item.agentId))?.id ?? '')

  if (item.kind === 'conflict') {
    const evs = CONFLICT_IDS.map((id) => events.find((e) => e.id === id)).filter((e): e is CalEvent => !!e)
    const moved = (id: string): CalEvent[] | undefined => {
      const event = evs.find((e) => e.id === id)
      if (!event) return
      const start = suggestSlot(toItem(event), events.map(toItem))
      if (!start) return
      const end = new Date(start.getTime() + new Date(event.end).getTime() - new Date(event.start).getTime())
      return evs.map((e) => ({ ...e, ...(e.id === id ? { start: localIso(start), end: localIso(end), by: 'human' as const } : {}), status: 'confirmed', conflictWith: undefined }))
    }
    const keepLab = moved(CONFLICT_IDS[1]), keepSync = moved(CONFLICT_IDS[0])
    const choose = (updates: CalEvent[]) => { approve(item.id, { events: updates }); onClose() }
    return (
      <div className="stack gap-4">
        <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('inbox.conflict.intro')}</p>
        <div className="stack gap-2">
          {evs.map((e) => (
            <div key={e.id} className={cx('inbox-conflict-ev', e.status === 'pending' && 'is-pending')}>
              <div className="row gap-2 wrap"><strong>{e.title}</strong><span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>{t(e.status === 'pending' ? 'inbox.conflict.pending' : 'inbox.conflict.confirmed')}</span></div>
              <div className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{dayLabel(e.start, lang)} {clock(e.start)}–{clock(e.end)}</div>
            </div>
          ))}
        </div>
        <div className="stack gap-2" role="group" aria-label={t('inbox.conflict.title')}>
          <Button block disabled={!keepLab} onClick={() => keepLab && choose(keepLab)}>{t('inbox.conflict.keepLab')}{keepLab && <span className="faint"> · {clock(keepLab[1].start)}</span>}</Button>
          <Button block disabled={!keepSync} onClick={() => keepSync && choose(keepSync)}>{t('inbox.conflict.keepSync')}{keepSync && <span className="faint"> · {clock(keepSync[0].start)}</span>}</Button>
          <Button block onClick={() => choose(evs.map((e) => ({ ...e, status: 'confirmed' })))}>{t('inbox.conflict.keepBoth')}</Button>
        </div>
        <Button variant="ghost" block onClick={onClose}>{t('common.cancel')}</Button>
      </div>
    )
  }

  const badTime = att.some((e) => { const x = times[e.id]; return !x || !x.s || !x.e || x.e <= x.s })
  const valid = title.trim().length > 0 && !badTime
  return (
    <form className="stack gap-4" onSubmit={(ev) => {
      ev.preventDefault(); if (!valid) return
      approve(item.id, { edited: true, title, agentId: exec, events: att.map((e) => ({ ...e, ...(att.length === 1 ? { title: title.trim() } : {}), start: times[e.id].s + ':00', end: times[e.id].e + ':00', status: 'confirmed', by: 'human' })) })
      onClose()
    }}>
      <div>
        <label className="field-label" htmlFor={`${uid}-title`}>{t('inbox.edit.titleField')}</label>
        <input id={`${uid}-title`} className="input" value={title} onChange={(e) => setTitle(e.target.value)} data-autofocus />
      </div>

      <div>
        <div className="field-label">{t('inbox.edit.impact')}</div>
        <ul className="pc-impact">{item.impact.slice(0, 4).map((x, i) => <li key={i}>{x}</li>)}</ul>
      </div>

      {att.length > 0 && (
        <fieldset className="inbox-fieldset">
          <legend className="field-label">{t('inbox.edit.when')}</legend>
          {att.map((e) => (
            <div key={e.id} className="inbox-times">
              <div>
                <label className="field-hint" htmlFor={`${uid}-${e.id}-s`}>{t('inbox.edit.start', { title: e.title })}</label>
                <input id={`${uid}-${e.id}-s`} type="datetime-local" className="input" value={times[e.id]?.s ?? ''} onChange={(ev) => setTimes((p) => ({ ...p, [e.id]: { ...p[e.id], s: ev.target.value } }))} />
              </div>
              <div>
                <label className="field-hint" htmlFor={`${uid}-${e.id}-e`}>{t('inbox.edit.end', { title: e.title })}</label>
                <input id={`${uid}-${e.id}-e`} type="datetime-local" className="input" value={times[e.id]?.e ?? ''} onChange={(ev) => setTimes((p) => ({ ...p, [e.id]: { ...p[e.id], e: ev.target.value } }))} />
              </div>
            </div>
          ))}
          {badTime && <p className="inbox-error" role="alert">{t('inbox.edit.badTime')}</p>}
        </fieldset>
      )}

      <div>
        <label className="field-label" htmlFor={`${uid}-exec`}>{t('inbox.edit.executor')}</label>
        <select id={`${uid}-exec`} className="select" value={exec} onChange={(e) => setExec(e.target.value)}>
          {agents.filter((a) => a.state !== 'offline').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </div>

      <div className="inbox-form-actions">
        <Button type="submit" variant="primary" disabled={!valid}>{t('inbox.edit.apply')}</Button>
        <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
      </div>
    </form>
  )
}

/* ---------- the "done" moment (peak-end) ---------- */
function Done({ count, go }: { count: number; go: PageProps['go'] }) {
  const t = useT()
  return (
    <div className="page page-narrow">
      <div className="inbox-done" role="status">
        <svg className="inbox-done-mark" viewBox="0 0 64 64" width="72" height="72" aria-hidden>
          <circle cx="32" cy="32" r="29" className="inbox-done-ring" />
          <path d="M20 33.5 28.5 42 44.5 24" className="inbox-done-tick" />
        </svg>
        <h2>{t('inbox.done.title')}</h2>
        <p className="muted">{count > 0 ? t('inbox.done.summary', { n: count }) : t('inbox.done.none')}</p>
        <p className="faint inbox-done-note">{t('inbox.done.note')}</p>
        <Button variant="primary" onClick={() => go('today')}>{t('inbox.done.cta')}</Button>
      </div>
    </div>
  )
}
