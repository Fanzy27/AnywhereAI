/**
 * INBOX — the single question this screen answers: "Which things need my decision? Let me clear them one by one, fast."
 * Two modes share the page:
 *  - demo (no hub): the mock proposals/confirmations, progress bar, filter, J/K/A/X/E/Enter and the edit panel.
 *  - live (hub configured): `GET /api/v1/inbox` — approvals/questions raised by *any* session, answerable right here
 *    (same docks + answer API as the chat), disappearing as soon as the hub acks. Empty = a calm "nothing waiting".
 * De-noise (DESIGN.md §5.1): cards are separated by space only; with a keyboard only the focused card's primary action
 * is accent-filled (Von Restorff), the shortcut legend is folded behind one quiet toggle instead of a resident Kbd row.
 */
import './inbox.css'
import { useEffect, useId, useMemo, useState } from 'react'
import { Keyboard } from 'lucide-react'
import { ChevronDown, Inbox as InboxIcon, RefreshCw, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { clock, dayLabel, relTime } from '../../lib/format'
import { useActivePage } from '../../lib/active'
import { getHub, HubClient, useLiveMode } from '../../lib/api'
import { inboxItemKey, useInboxAnswers, useLiveInbox, type InboxPending } from '../../lib/api/inbox'
import { extractionPendingCount, useExtractionInbox } from '../../lib/api/extraction'
import { ExtractionSection } from '../../features/extraction/ExtractionCards'
import { useLiveAgents } from '../../features/live/useLive'
import type { ApprovalNode, QuestionNode } from '../../lib/agentEvents'
import { errText } from '../../features/live/errors'
import { DecisionPanel, type DecisionHandlers, type DecisionItem } from '../../features/chat/decisionCards'
import { dockUi } from '../../features/chat/answerUi'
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

export default function Page({ param, go }: PageProps) {
  // The inbox is a different screen in live mode: the hub is the only source of pending requests (no mock merge).
  return useLiveMode() ? <LiveInbox go={go} /> : <DemoPage param={param} go={go} />
}

/** Live mode: everything waiting on you across all sessions, answerable here. */
function LiveInbox({ go }: { go: PageProps['go'] }) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const inbox = useLiveInbox()
  const ext = useExtractionInbox()
  const agents = useLiveAgents()
  const [done, setDone] = useState<Set<string>>(() => new Set())
  const [reviews, setReviews] = useState<{ id: number; title: string; body: string; ref: string | null }[]>([])
  const answers = useInboxAnswers((item) => {
    setDone((p) => { const n = new Set(p); n.add(inboxItemKey(item)); return n })
    toast(t('inbox.live.synced'))
    void inbox.refresh()
  })
  const loadReviews = () => {
    if (!getHub()) return
    void new HubClient({ hub: () => getHub() ?? null }).request<{ notifications: { id: number; kind: string; title: string; body: string; ref: string | null }[] }>('GET', '/api/v1/notifications', { query: { status: 'unread', limit: 20 } })
      .then((r) => setReviews(r.notifications.filter((n) => n.kind === 'task_review'))).catch(() => undefined)
  }
  useEffect(loadReviews, [])
  const decideReview = async (n: typeof reviews[number], decision: 'accept' | 'reject') => {
    if (!n.ref) return
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/tasks/${encodeURIComponent(n.ref)}/review`, { body: { decision, notification_id: n.id } })
      setReviews((p) => p.filter((x) => x.id !== n.id))
      toast(t(decision === 'accept' ? 'inbox.review.accepted' : 'inbox.review.rejected'))
    } catch { toast(t('inbox.review.failed'), { tone: 'danger' }) }
  }
  const items = useMemo(() => inbox.data.filter((i) => !done.has(inboxItemKey(i))), [inbox.data, done])
  const extCount = extractionPendingCount(ext.data)
  const total = items.length + extCount + reviews.length
  const refreshAll = async (): Promise<void> => { await Promise.all([inbox.refresh(), ext.refresh()]) }
  // Friendly agent name when the registry knows it; the wire id is the fallback (never invented).
  const agentLabel = (i: InboxPending): string => {
    const ui = i.deviceId ? `${i.deviceId}:${i.agentId}` : i.agentId
    return agents.data.find((a) => a.id === ui || a.id === i.agentId)?.name ?? i.agentId ?? i.deviceId ?? '—'
  }

  // Same panel as the chat composer takeover (surface 'inbox'): only the chrome differs — session title,
  // kind/time, agent and "open session"; answering state and errors share `dockUi`.
  const card = (item: InboxPending) => {
    const base = dockUi(t, answers.stateOf(item), () => { void answers.recheck(item) })
    const ui = item.kind === 'unknown' ? { ...base, busy: false } : base
    const handlers: DecisionHandlers = {
      ui: () => ui,
      decide: (_node, decision, optionId, message) => void answers.submit(item, { decision, ...(optionId ? { optionId } : {}), ...(message ? { message } : {}) }),
      answer: (_node, _labels, ids) => void answers.submit(item, { answers: ids }),
    }
    return (
      <DecisionPanel key={inboxItemKey(item)} item={toDecisionItem(item, t)} surface="inbox" handlers={handlers}
        eyebrow={`${t(`inbox.live.kind.${item.kind}`)} · ${t('inbox.live.asked', { when: relTime(new Date(item.askedAt).toISOString(), lang) })}`}
        sessionTitle={item.title?.trim() || t('inbox.live.untitled')}
        detailLine={t('inbox.live.agent', { id: agentLabel(item) })}
        onOpenSession={() => go('chat', item.sessionId)} />
    )
  }

  const loadingNow = (inbox.loading || ext.loading) && items.length === 0 && extCount === 0
  const emptyNow = items.length === 0 && extCount === 0 && reviews.length === 0
  const loadFailed = (inbox.error !== null || ext.error !== null) && emptyNow
  return (
    <div className="page page-narrow">
      <div className="inbox-head">
        <div className="row between gap-3 wrap">
          <div className="stack">
            <strong>{t('inbox.live.title')}</strong>
            <span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('inbox.live.sub')}</span>
          </div>
          <div className="row gap-2">
            {total > 0 && <span className="inbox-count" aria-label={t('inbox.live.count', { n: total })}>{t('inbox.live.count', { n: total })}</span>}
            <Button icon={RefreshCw} onClick={() => void refreshAll()} disabled={inbox.loading || ext.loading}>{t('inbox.live.refresh')}</Button>
          </div>
        </div>
        {inbox.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.live.loadError', { error: errText(t, inbox.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void inbox.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
        {ext.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.extract.loadError', { error: errText(t, ext.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void ext.refresh()}>{t('inbox.extract.retry')}</button>
          </p>
        )}
      </div>
      {loadingNow
        ? <div className="stack gap-3" role="status" aria-label={t('inbox.live.loading')}>{[0, 1].map((i) => <Card key={i}><div className="stack gap-3"><Skeleton w="45%" /><Skeleton h={16} /><Skeleton w="80%" /></div></Card>)}</div>
        : emptyNow
          ? loadFailed
            ? null
            : <EmptyState icon={InboxIcon} title={t('inbox.live.empty.title')} body={t('inbox.live.empty.body')} action={<Button onClick={() => go('today')}>{t('inbox.done.cta')}</Button>} />
          : <div className="stack gap-6" aria-label={t('inbox.live.title')}>
              {reviews.length > 0 && (
                <section className="stack gap-3" aria-label={t('inbox.review.section')}>
                  <h2 className="inbox-group"><span>{t('inbox.review.section')}</span><span className="inbox-count">{reviews.length}</span></h2>
                  {reviews.map((n) => <Card key={n.id}>
                    <div className="stack gap-2">
                      <strong>{n.title}</strong>
                      <p className="muted">{n.body}</p>
                      <div className="row gap-2">
                        <Button onClick={() => void decideReview(n, 'accept')}>{t('inbox.review.accept')}</Button>
                        <Button variant="ghost" onClick={() => void decideReview(n, 'reject')}>{t('inbox.review.reject')}</Button>
                      </div>
                    </div>
                  </Card>)}
                </section>
              )}
              {items.length > 0 && (
                <section className="stack gap-3" aria-label={t('inbox.live.section.decisions')}>
                  <h2 className="inbox-group"><span>{t('inbox.live.section.decisions')}</span><span className="inbox-count">{items.length}</span></h2>
                  {items.map(card)}
                </section>
              )}
              {extCount > 0 && <ExtractionSection data={ext.data} refresh={ext.refresh} />}
            </div>}
    </div>
  )
}

function toDecisionItem(i: InboxPending, t: TFn): DecisionItem {
  if (i.kind === 'approval') return { kind: 'approval', id: i.requestId, at: i.askedAt, node: approvalNode(i) }
  if (i.kind === 'question') return { kind: 'question', id: i.requestId, at: i.askedAt, node: questionNode(i) }
  return { kind: 'unknown', id: i.requestId, at: i.askedAt, hint: t('inbox.live.unknown.hint') }
}
function approvalNode(i: InboxPending): ApprovalNode {
  return { k: 'approval', id: i.requestId, action: i.action ?? '', ...(i.detail ? { detail: i.detail } : {}), options: i.options ?? [], state: 'pending', at: i.askedAt, turn: 0 }
}
function questionNode(i: InboxPending): QuestionNode {
  return { k: 'question', id: i.requestId, questions: i.questions ?? [], ...(i.persistent ? { persistent: true } : {}), at: i.askedAt, turn: 0 }
}

/** The demo inbox (mock store): behaviour unchanged. */
function DemoPage({ param, go }: PageProps) {
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const { inbox, handledIds, inboxTotal, approve, reject } = useStore()
  const t = useT()
  const bp = useBreakpoint()
  const desktop = bp === 'desktop'
  const kbd = bp !== 'phone'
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
    if (!param) return
    const i = flat.findIndex((x) => x.id === param)
    if (i < 0) return
    setFocusIdx(i)
    requestAnimationFrame(() => {
      const el = document.getElementById(`inbox-item-${param}`)
      el?.scrollIntoView({ block: 'center' })
      el?.focus({ preventScroll: true })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [param])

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
