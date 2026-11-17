// 24-hour time grid used by the week / day / three-day views. Events are placed with percentages of the 24h body
// (top = minutes/1440), overlapping events are split into side-by-side columns, and desktop mouse users can drag to reschedule.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent } from 'react'
import { AlertTriangle, Cloud, Sparkles } from 'lucide-react'
import { NOW } from '../../data/mock'
import { useLang, useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { DAY_MS, at, hm, layoutDay, minutesOfDay, onDay, sameDay, snap15, startOfDay, type Item } from './cal-utils'

export interface GridProps {
  days: Date[]
  items: Item[]
  conflicts: Map<string, Item[]>
  selectedId: string | null
  onlyPending: boolean
  phone: boolean
  canDrag: boolean
  onSelect: (id: string) => void
  onBlank: (day: Date, minutes: number) => void
  onMove: (id: string, start: Date, end: Date, via: 'drag' | 'kbd') => void
  onDayClick?: (d: Date) => void
}

interface DragState { id: string; sx: number; sy: number; origDay: number; origMin: number; dur: number; moved: boolean }
interface Ghost { id: string; dayIdx: number; startMin: number; dur: number }

export function EvTags({ it, conflict }: { it: Item; conflict: boolean }) {
  const t = useT()
  return (
    <>
      {conflict && <AlertTriangle size={12} strokeWidth={2.2} className="calendar-ic calendar-ic-warn" aria-label={t('calendar.conflict')} />}
      {it.by === 'agent' && <Sparkles size={12} strokeWidth={2} className="calendar-ic calendar-ic-agent" aria-label={t('calendar.byAgent')} />}
      {it.syncedTo && <Cloud size={12} strokeWidth={2} className="calendar-ic" aria-label={t('calendar.synced', { name: it.syncedTo === 'Feishu' ? t('calendar.feishu') : it.syncedTo })} />}
    </>
  )
}

export function TimeGrid({ days, items, conflicts, selectedId, onlyPending, phone, canDrag, onSelect, onBlank, onMove, onDayClick }: GridProps) {
  const t = useT(); const lang = useLang()
  const scRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const colRefs = useRef<(HTMLDivElement | null)[]>([])
  const drag = useRef<DragState | null>(null)
  const clickGuard = useRef(false)
  const [ghost, setGhost] = useState<Ghost | null>(null)
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US'

  // open at 07:00
  const firstKey = days[0]?.getTime()
  useLayoutEffect(() => {
    const sc = scRef.current, body = bodyRef.current
    if (sc && body) sc.scrollTop = (body.offsetHeight / 24) * 7
  }, [firstKey, days.length, phone])

  const allDay = days.map((d) => items.filter((i) => i.allDay && onDay(i, d)))
  const hasAllDay = allDay.some((a) => a.length)
  const nowMin = minutesOfDay(NOW)
  const nowCol = days.findIndex((d) => sameDay(d, NOW))

  const whenLabel = (day: Date, startMin: number, dur: number) =>
    `${day.toLocaleDateString(loc, { weekday: 'short' })} ${hm(at(day, startMin))}–${hm(at(day, startMin + dur))}`

  /* ---- drag to reschedule (mouse / pen only; touch keeps scrolling and uses the "reschedule" action) ---- */
  const colIndexAt = (x: number) => {
    const first = colRefs.current[0]?.getBoundingClientRect(); if (!first) return 0
    const w = first.width
    return Math.max(0, Math.min(days.length - 1, Math.floor((x - first.left) / w)))
  }
  const down = (e: RPointerEvent<HTMLButtonElement>, it: Item, dayIdx: number) => {
    if (!canDrag || e.pointerType === 'touch' || e.button !== 0) return
    const dur = Math.max(15, Math.round((+it.end - +it.start) / 60000))
    drag.current = { id: it.id, sx: e.clientX, sy: e.clientY, origDay: dayIdx, origMin: minutesOfDay(it.start), dur, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const move = (e: RPointerEvent<HTMLButtonElement>) => {
    const d = drag.current; if (!d) return
    if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 5) return
    d.moved = true
    const h = bodyRef.current?.getBoundingClientRect().height ?? 1
    const startMin = Math.max(0, Math.min(1440 - d.dur, snap15(d.origMin + ((e.clientY - d.sy) / h) * 1440)))
    const dayIdx = days.length > 1 ? colIndexAt(e.clientX) : d.origDay
    setGhost((g) => (g && g.dayIdx === dayIdx && g.startMin === startMin ? g : { id: d.id, dayIdx, startMin, dur: d.dur }))
  }
  const finish = (commit: boolean) => {
    const d = drag.current, g = ghost
    drag.current = null; setGhost(null)
    if (!d?.moved) return
    clickGuard.current = true; window.setTimeout(() => { clickGuard.current = false }, 0)
    if (commit && g && (g.dayIdx !== d.origDay || g.startMin !== d.origMin)) {
      const start = at(days[g.dayIdx], g.startMin)
      onMove(d.id, start, new Date(+start + d.dur * 60000), 'drag')
    }
  }
  useEffect(() => { drag.current = null; setGhost(null) }, [firstKey])

  const keyDown = (e: RKeyboardEvent<HTMLButtonElement>, it: Item) => {
    if (e.key === 'Escape' && drag.current) { e.stopPropagation(); finish(false); return }
    if (!canDrag || it.allDay) return
    const dur = +it.end - +it.start
    let dMin = 0, dDay = 0
    if (e.key === 'ArrowUp') dMin = -15
    else if (e.key === 'ArrowDown') dMin = 15
    else if (e.key === 'ArrowLeft') dDay = -1
    else if (e.key === 'ArrowRight') dDay = 1
    else return
    e.preventDefault()
    const base = new Date(it.start); base.setDate(base.getDate() + dDay)
    const start = new Date(+base + dMin * 60000)
    const day0 = startOfDay(start)
    if (+start < +day0 || +start + dur > +day0 + DAY_MS) return
    onMove(it.id, start, new Date(+start + dur), 'kbd')
  }

  const gutterTicks = Array.from({ length: 23 }, (_, i) => i + 1)

  return (
    <div className="calendar-grid" ref={scRef} style={{ ['--cal-cols' as string]: days.length }}>
      <div className="calendar-gh" ref={headRef}>
        <div className="calendar-row">
          <div className="calendar-gutter-h" />
          {days.map((d) => {
            const today = sameDay(d, NOW)
            const inner = (
              <>
                <span className="calendar-dow">{d.toLocaleDateString(loc, { weekday: 'short' })}</span>
                <span className={cx('calendar-dnum', today && 'is-today')}>{d.getDate()}</span>
              </>
            )
            return onDayClick
              ? <button key={+d} className="calendar-dayhead" onClick={() => onDayClick(d)} aria-label={t('calendar.openDay', { d: d.toLocaleDateString(loc, { month: 'long', day: 'numeric', weekday: 'long' }) })}>{inner}</button>
              : <div key={+d} className="calendar-dayhead">{inner}</div>
          })}
        </div>
        {hasAllDay && (
          <div className="calendar-row calendar-allrow">
            <div className="calendar-gutter-h calendar-allday-l">{t('calendar.allDay')}</div>
            {days.map((d, i) => (
              <div key={+d} className="calendar-allcell">
                {allDay[i].map((it) => (
                  <button key={it.id} className={cx('calendar-ad', it.status === 'pending' && 'is-pending', it.by === 'agent' && 'is-agent', conflicts.has(it.id) && 'is-conflict', selectedId === it.id && 'is-sel', onlyPending && it.status !== 'pending' && 'is-dim')} onClick={() => onSelect(it.id)} aria-label={`${it.title} · ${t('calendar.allDay')}`}>
                    <span className="clamp-1">{it.title}</span><EvTags it={it} conflict={conflicts.has(it.id)} />
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="calendar-body" ref={bodyRef}>
        <div className="calendar-gutter" aria-hidden>
          {gutterTicks.map((h) => <span key={h} className="calendar-hour" style={{ top: `${(h / 24) * 100}%` }}>{`${String(h).padStart(2, '0')}:00`}</span>)}
          {nowCol >= 0 && <span className="calendar-nowtag" style={{ top: `${(nowMin / 1440) * 100}%` }}>{hm(NOW)}</span>}
        </div>
        {days.map((d, di) => {
          const timed = items.filter((i) => !i.allDay && onDay(i, d))
          const laid = layoutDay(timed.map((i) => ({ ...i, start: +i.start < +startOfDay(d) ? startOfDay(d) : i.start, end: +i.end > +startOfDay(d) + DAY_MS ? new Date(+startOfDay(d) + DAY_MS) : i.end })))
          return (
            <div key={+d} className={cx('calendar-col', sameDay(d, NOW) && 'is-today')} ref={(el) => { colRefs.current[di] = el }}
              onClick={(e) => {
                if (e.target !== e.currentTarget) return
                const r = e.currentTarget.getBoundingClientRect()
                onBlank(d, Math.max(0, Math.min(1380, Math.floor(((e.clientY - r.top) / r.height) * 48) * 30)))
              }}>
              {laid.map(({ item, col, cols }) => {
                const orig = items.find((x) => x.id === item.id)!
                const sMin = minutesOfDay(item.start), dur = Math.max(15, (+item.end - +item.start) / 60000)
                const conflict = conflicts.has(item.id)
                const dragging = ghost?.id === item.id
                return (
                  <button key={item.id} data-ev={item.id} data-start={hm(orig.start)}
                    className={cx('calendar-ev', orig.status === 'pending' && 'is-pending', orig.by === 'agent' && 'is-agent', conflict && 'is-conflict', selectedId === item.id && 'is-sel', onlyPending && orig.status !== 'pending' && 'is-dim', dragging && 'is-dragging', canDrag && 'is-draggable')}
                    style={{ top: `${(sMin / 1440) * 100}%`, height: `${(dur / 1440) * 100}%`, left: `calc(${(col / cols) * 100}% + 1px)`, width: `calc(${100 / cols}% - 3px)` }}
                    aria-pressed={selectedId === item.id}
                    aria-label={t('calendar.ev.aria', { title: orig.title, when: `${hm(orig.start)}–${hm(orig.end)}`, status: t(`calendar.status.${orig.status}`) + (conflict ? ` · ${t('calendar.conflict')}` : '') })}
                    onClick={() => { if (!clickGuard.current) onSelect(item.id) }}
                    onPointerDown={(e) => down(e, orig, di)} onPointerMove={move} onPointerUp={() => finish(true)} onPointerCancel={() => finish(false)}
                    onKeyDown={(e) => keyDown(e, orig)}>
                    <span className="calendar-ev-t"><span className="clamp-1">{orig.title}</span><EvTags it={orig} conflict={conflict} /></span>
                    <span className="calendar-ev-m"><span className="clamp-1">{hm(orig.start)}–{hm(orig.end)}</span>{orig.status === 'pending' && <b className="calendar-evtag">{t('calendar.pendingTag')}</b>}</span>
                  </button>
                )
              })}
              {ghost && ghost.dayIdx === di && (
                <div className="calendar-ghost" aria-hidden style={{ top: `${(ghost.startMin / 1440) * 100}%`, height: `${(ghost.dur / 1440) * 100}%` }}>
                  <span className="calendar-tip">{whenLabel(d, ghost.startMin, ghost.dur)}</span>
                </div>
              )}
              {sameDay(d, NOW) && <div className="calendar-nowline" style={{ top: `${(nowMin / 1440) * 100}%` }} aria-hidden />}
            </div>
          )
        })}
      </div>
    </div>
  )
}
