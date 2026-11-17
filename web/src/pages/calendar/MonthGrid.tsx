// Desktop month view: a plain CSS-grid of days with up to 3 event chips per day.
import { NOW } from '../../data/mock'
import { useLang, useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { addDays, hm, onDay, sameDay, type Item } from './cal-utils'
import { EvTags } from './TimeGrid'

export function MonthGrid({ days, month, items, conflicts, selectedId, onlyPending, onSelect, onDay: openDay }: {
  days: Date[]; month: number; items: Item[]; conflicts: Map<string, Item[]>; selectedId: string | null; onlyPending: boolean
  onSelect: (id: string) => void; onDay: (d: Date) => void
}) {
  const t = useT(); const lang = useLang()
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US'
  const heads = days.slice(0, 7)
  const rows = days.length / 7
  return (
    <div className="calendar-month" style={{ ['--cal-rows' as string]: rows }}>
      <div className="calendar-mhead">
        {heads.map((d) => <div key={+d} className="calendar-mdow">{d.toLocaleDateString(loc, { weekday: 'short' })}</div>)}
      </div>
      <div className="calendar-mgrid">
        {days.map((d) => {
          const list = items.filter((i) => onDay(i, d)).sort((a, b) => Number(b.allDay) - Number(a.allDay) || +a.start - +b.start)
          const shown = list.slice(0, 3), more = list.length - shown.length
          return (
            <div key={+d} className={cx('calendar-mcell', d.getMonth() !== month && 'is-out', sameDay(d, NOW) && 'is-today')}>
              <button className="calendar-mnum" onClick={() => openDay(d)} aria-label={t('calendar.openDay', { d: d.toLocaleDateString(loc, { month: 'long', day: 'numeric', weekday: 'long' }) })}>{d.getDate()}</button>
              {shown.map((it) => (
                <button key={it.id} className={cx('calendar-chip', it.status === 'pending' && 'is-pending', it.by === 'agent' && 'is-agent', conflicts.has(it.id) && 'is-conflict', selectedId === it.id && 'is-sel', onlyPending && it.status !== 'pending' && 'is-dim')}
                  onClick={() => onSelect(it.id)} aria-label={t('calendar.ev.aria', { title: it.title, when: it.allDay ? t('calendar.allDay') : `${hm(it.start)}–${hm(it.end)}`, status: t(`calendar.status.${it.status}`) })}>
                  {!it.allDay && <span className="calendar-chip-t">{hm(it.start)}</span>}
                  <span className="clamp-1 grow">{it.title}</span>
                  <EvTags it={it} conflict={conflicts.has(it.id)} />
                </button>
              ))}
              {more > 0 && <button className="calendar-more" onClick={() => openDay(d)}>{t('calendar.more', { n: more })}</button>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
export const monthDays = (anchor: Date): { days: Date[]; month: number } => {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1)
  const start = addDays(first, -((first.getDay() + 6) % 7))
  const last = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0)
  const rows = Math.ceil((((first.getDay() + 6) % 7) + last.getDate()) / 7)
  return { days: Array.from({ length: rows * 7 }, (_, i) => addDays(start, i)), month: anchor.getMonth() }
}
