// Detail + create/reschedule form for the calendar page. Same content in the desktop side panel and the phone/tablet Overlay.
import { useId, useState } from 'react'
import { CalendarClock, Cloud, MapPin, UserRound, Users } from 'lucide-react'
import { AlertTriangle, Check, FileText, AiMark } from '../../ui/icons'
import type { DocNode } from '../../data/types'
import { NOW } from '../../data/mock'
import { useLang, useT } from '../../lib/i18n'
import { Button, Dot, Kbd, Switch } from '../../ui'
import { addDays, hm, pad, parseNL, startOfDay, ymdStr, type Item } from './cal-utils'
import { syncProviderName } from '../../lib/api/calendarSync'

export const findDocPath = (docs: DocNode[], title?: string): string | undefined => {
  if (!title) return
  for (const n of docs) {
    if (n.title === title && n.type !== 'folder') return n.path
    const c = n.children && findDocPath(n.children, title); if (c) return c
  }
}

export const whenText = (it: Item, loc: string, t: (k: string, p?: Record<string, string | number>) => string) => {
  const d = it.start.toLocaleDateString(loc, { month: 'long', day: 'numeric', weekday: 'short' })
  return it.allDay ? `${d} · ${t('calendar.allDay')}` : `${d} · ${hm(it.start)}–${hm(it.end)}`
}

export interface Provenance { agent?: string; when?: string; note?: string; viaSource?: string }

export function EventDetail({ item, conflicts, suggestion, suggestFor, prov, docPath, canKeys, onConfirm, onReschedule, onCancel, onSuggest, onDoc }: {
  item: Item; conflicts: Item[]; suggestion: Date | null; suggestFor: Item; prov: Provenance; docPath?: string; canKeys: boolean
  onConfirm: () => void; onReschedule: () => void; onCancel: () => void; onSuggest: (d: Date) => void; onDoc: (path: string) => void
}) {
  const t = useT(); const lang = useLang(); const loc = lang === 'zh' ? 'zh-CN' : 'en-US'
  const pending = item.status === 'pending'
  const conflictNames = conflicts.map((c) => `${lang === 'zh' ? `「${c.title}」` : `“${c.title}”`} ${hm(c.start)}–${hm(c.end)}`).join(lang === 'zh' ? '、' : ', ')
  return (
    <div className="stack gap-4 calendar-detail">
      <div className="row gap-2 wrap">
        <span className="calendar-status"><Dot state={pending ? 'warn' : 'ok'} />{t(pending ? 'calendar.status.pending' : 'calendar.status.confirmed')}</span>
        {item.by === 'agent' && <span className="calendar-status calendar-ic-agent"><AiMark size={14} aria-hidden />{t('calendar.byAgent')}</span>}
      </div>

      <ul className="calendar-facts" aria-label={t('calendar.detail')}>
        <li><CalendarClock size={16} aria-hidden /><span>{whenText(item, loc, t)}</span></li>
        {item.location && <li><MapPin size={16} aria-hidden /><span>{item.location}</span></li>}
        {!!item.people?.length && <li><Users size={16} aria-hidden /><span>{item.people.join(lang === 'zh' ? '、' : ', ')}</span></li>}
        {item.project && (
          <li><FileText size={16} aria-hidden />
            {docPath ? <button className="calendar-link" onClick={() => onDoc(docPath)}>{t('calendar.project', { name: item.project })}</button> : <span>{t('calendar.project', { name: item.project })}</span>}
          </li>
        )}
        <li>
          {item.by === 'agent' ? <AiMark size={16} aria-hidden className="calendar-ic-agent" /> : <UserRound size={16} aria-hidden />}
          <span>
            {item.by === 'agent'
              ? t('calendar.src.agent', { agent: prov.agent ?? '', when: prov.when ?? '' })
              : item.by === 'sync'
                ? (item.syncedTo ? t('calendar.src.syncProvider', { name: syncProviderName(item.syncedTo, t) }) : t('calendar.src.sync'))
                : t('calendar.src.human')}
            {prov.viaSource && <span className="faint"> · {t('calendar.src.via', { source: prov.viaSource })}</span>}
            {!prov.viaSource && prov.note && <span className="faint"> · {prov.note}</span>}
          </span>
        </li>
        <li>
          <Cloud size={16} aria-hidden />
          <span>
            {item.syncedTo
              ? (pending
                ? t('calendar.sync.afterConfirmProvider', { name: syncProviderName(item.syncedTo, t) })
                : t('calendar.synced', { name: syncProviderName(item.syncedTo, t) }))
              : (pending ? t('calendar.sync.afterConfirm') : t('calendar.sync.local'))}
          </span>
        </li>
        {item.reminder && item.reminder !== 'none' && <li><CalendarClock size={16} aria-hidden /><span>{t('calendar.reminder', { r: t(`calendar.rem.${item.reminder}`) })}</span></li>}
      </ul>

      {conflicts.length > 0 && (
        <div className="calendar-conflict" role="alert">
          <div className="row gap-2"><AlertTriangle size={16} aria-hidden /><strong>{t('calendar.conflictWith', { names: conflictNames })}</strong></div>
          <p className="muted">{suggestion ? t('calendar.suggest', { time: `${suggestion.toLocaleDateString(loc, { weekday: 'short' })} ${hm(suggestion)}`, title: suggestFor.title }) : t('calendar.suggestNone', { title: suggestFor.title })}</p>
          {suggestion && <Button onClick={() => onSuggest(suggestion)}>{t('calendar.suggestApply', { time: hm(suggestion) })}</Button>}
        </div>
      )}

      <div className="calendar-actions">
        {pending && <Button variant="primary" onClick={onConfirm} icon={Check} data-autofocus>{t('calendar.act.confirm')}</Button>}
        <Button onClick={onReschedule}>{t('calendar.act.reschedule')}</Button>
        <Button variant="ghost" onClick={onCancel}>{t('calendar.act.cancel')}</Button>
      </div>
      {canKeys && <p className="field-hint"><Kbd>↑</Kbd> <Kbd>↓</Kbd> {t('calendar.keyHint')}</p>}
    </div>
  )
}

const addMin = (hmStr: string, min: number) => { const [h, m] = hmStr.split(':').map(Number); const t = Math.min(1439, h * 60 + m + min); return `${pad(Math.floor(t / 60))}:${pad(t % 60)}` }

export interface FormValues { title: string; start: Date; end: Date; allDay: boolean; reminder: string }

export function EventForm({ mode, initial, onSubmit, onBack }: {
  mode: 'create' | 'reschedule'; initial: { title?: string; start: Date; end: Date; allDay: boolean; reminder?: string }
  onSubmit: (v: FormValues) => void; onBack: () => void
}) {
  const t = useT(); const lang = useLang(); const loc = lang === 'zh' ? 'zh-CN' : 'en-US'
  const id = useId()
  const [title, setTitle] = useState(initial.title ?? '')
  const [date, setDate] = useState(ymdStr(initial.start))
  const [startT, setStartT] = useState(hm(initial.start))
  const [endT, setEndT] = useState(hm(initial.end))
  const [endTouched, setEndTouched] = useState(false)
  const [allDay, setAllDay] = useState(initial.allDay)
  const [reminder, setReminder] = useState(initial.reminder ?? '10m')
  const [error, setError] = useState<string | null>(null)
  const nl = mode === 'create' ? parseNL(title, NOW) : null

  const onTitle = (v: string) => {
    setTitle(v); setError(null)
    const p = parseNL(v, NOW)
    if (p.date) setDate(ymdStr(p.date))
    if (p.h !== undefined) { const s = `${pad(p.h)}:${pad(p.m ?? 0)}`; setStartT(s); if (!endTouched) setEndT(addMin(s, 60)) }
  }
  const build = () => {
    const [y, mo, d] = date.split('-').map(Number)
    const day = new Date(y, mo - 1, d)
    if (Number.isNaN(+day)) return null
    if (allDay) return { start: startOfDay(day), end: new Date(+startOfDay(day) + 86400000 - 60000) }
    const [sh, sm] = startT.split(':').map(Number), [eh, em] = endT.split(':').map(Number)
    const start = new Date(y, mo - 1, d, sh, sm), end = new Date(y, mo - 1, d, eh, em)
    return { start, end }
  }
  const submit = () => {
    const r = build()
    if (!r) return setError(t('calendar.form.errDate'))
    if (mode === 'create' && !(nl?.found && nl.title ? nl.title : title.trim())) return setError(t('calendar.form.errTitle'))
    if (!allDay && r.end <= r.start) return setError(t('calendar.form.errOrder'))
    onSubmit({ title: nl?.found && nl.title ? nl.title : title.trim(), start: r.start, end: r.end, allDay, reminder })
  }
  const preview = build()
  const echo = nl?.found && preview ? `${preview.start.toLocaleDateString(loc, { month: 'long', day: 'numeric', weekday: 'short' })}${nl.h !== undefined ? ` ${startT}` : ''}` : ''
  return (
    <form className="stack gap-4 calendar-form" onSubmit={(e) => { e.preventDefault(); submit() }} noValidate>
      {mode === 'create' && (
        <div>
          <label className="field-label" htmlFor={`${id}-t`}>{t('calendar.form.title')}</label>
          <input id={`${id}-t`} className="input" data-autofocus value={title} onChange={(e) => onTitle(e.target.value)} placeholder={t('calendar.form.titlePh')} autoComplete="off" />
          <div className="field-hint calendar-echo" aria-live="polite">
            {nl?.found ? <><AiMark size={12} aria-hidden /> {t('calendar.form.echo', { when: echo })}{nl.title ? ` · ${t('calendar.form.echoTitle', { title: nl.title })}` : ''}</> : t('calendar.form.nlHint')}
          </div>
        </div>
      )}
      <div className="row gap-3 between">
        <label className="field-label" style={{ margin: 0 }} id={`${id}-ad`}>{t('calendar.form.allDay')}</label>
        <Switch checked={allDay} onChange={setAllDay} label={t('calendar.form.allDay')} />
      </div>
      <div>
        <label className="field-label" htmlFor={`${id}-d`}>{t('calendar.form.date')}</label>
        <input id={`${id}-d`} type="date" className="input" value={date} onChange={(e) => { setDate(e.target.value); setError(null) }} />
      </div>
      {!allDay && (
        <div className="calendar-timepair">
          <div>
            <label className="field-label" htmlFor={`${id}-s`}>{t('calendar.form.start')}</label>
            <input id={`${id}-s`} type="time" step={900} className="input" value={startT} onChange={(e) => { setStartT(e.target.value); setError(null); if (!endTouched) setEndT(addMin(e.target.value, 60)) }} />
          </div>
          <div>
            <label className="field-label" htmlFor={`${id}-e`}>{t('calendar.form.end')}</label>
            <input id={`${id}-e`} type="time" step={900} className="input" value={endT} onChange={(e) => { setEndT(e.target.value); setEndTouched(true); setError(null) }} />
          </div>
        </div>
      )}
      {mode === 'create' && (
        <div>
          <label className="field-label" htmlFor={`${id}-r`}>{t('calendar.form.reminder')}</label>
          <select id={`${id}-r`} className="select" value={reminder} onChange={(e) => setReminder(e.target.value)}>
            {['none', 'start', '10m', '1h', '1d'].map((r) => <option key={r} value={r}>{t(`calendar.rem.${r}`)}</option>)}
          </select>
        </div>
      )}
      {error && <div className="calendar-err" role="alert"><AlertTriangle size={14} aria-hidden /> {error}</div>}
      <div className="calendar-actions">
        <Button variant="primary" type="submit">{mode === 'create' ? t('calendar.form.create') : t('calendar.form.reschedule')}</Button>
        <Button variant="ghost" type="button" onClick={onBack}>{t('calendar.form.back')}</Button>
      </div>
    </form>
  )
}

export const defaultSlot = (day: Date, minutes: number) => {
  const start = new Date(startOfDay(day)); start.setMinutes(minutes)
  return { start, end: new Date(+start + 3600000) }
}
export { addDays }
