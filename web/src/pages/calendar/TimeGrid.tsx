// 24-hour time grid used by the week / day / three-day views. Events are placed with percentages of the 24h body
// (top = minutes/1440), overlapping events are split into side-by-side columns, and desktop mouse users can drag to reschedule.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent } from 'react'
import { AlertTriangle } from '../../ui/icons'
import { NOW } from '../../lib/clock'
import { useLang, useT } from '../../lib/i18n'
import { cx, useListLongPress, type ContextMenuAnchor } from '../../ui'
import { at, computeResizedDuration, hm, layoutDay, minutesOfDay, nextDayStart, onDay, sameDay, snap15, startOfDay, type Item } from './cal-utils'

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
  onBlankRange?: (day: Date, startMin: number, endMin: number) => void
  onMove: (id: string, start: Date, end: Date, via: 'drag' | 'kbd') => void
  onDayClick?: (d: Date) => void
  onContextEvent?: (item: Item, anchor: ContextMenuAnchor) => void
}

interface DragState { mode: 'move' | 'resize'; id: string; sx: number; sy: number; origDay: number; origMin: number; dur: number; moved: boolean }
interface Ghost { id: string; dayIdx: number; startMin: number; dur: number }
interface SelectDrag { dayIdx: number; startMin: number; curMin: number; sy: number; moved: boolean }

// §5.1: the only in-block marker is one small amber icon for a conflict. Agent = 2px purple line (CSS); sync state lives in the detail.
export function EvTags({ conflict }: { it?: Item; conflict: boolean }) {
  const t = useT()
  return conflict ? <AlertTriangle size={12} strokeWidth={2.2} className="calendar-ic calendar-ic-warn" aria-label={t('calendar.conflict')} /> : null
}

export function TimeGrid({ days, items, conflicts, selectedId, onlyPending, phone, canDrag, onSelect, onBlank, onBlankRange, onMove, onDayClick, onContextEvent }: GridProps) {
  const t = useT(); const lang = useLang()
  const scRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const colRefs = useRef<(HTMLDivElement | null)[]>([])
  const drag = useRef<DragState | null>(null)
  const selDrag = useRef<SelectDrag | null>(null)
  const clickGuard = useRef(false)
  const [ghost, setGhost] = useState<Ghost | null>(null)
  const [selGhost, setSelGhost] = useState<{ dayIdx: number; startMin: number; endMin: number } | null>(null)
  const loc = lang === 'zh' ? 'zh-CN' : 'en-US'
  const evLP = useListLongPress<Item>((ev, info) => {
    onContextEvent?.(ev, { kind: 'point', x: info.x, y: info.y })
  })

  // open at 07:00
  const firstKey = days[0]?.getTime()
  useLayoutEffect(() => {
    const sc = scRef.current, body = bodyRef.current
    if (sc && body) sc.scrollTop = Math.max(0, (body.offsetHeight / 24) * 7 - 12)
  }, [firstKey, days.length, phone])

  const allDay = days.map((d) => items.filter((i) => i.allDay && onDay(i, d)))
  const hasAllDay = allDay.some((a) => a.length)
  const nowMin = minutesOfDay(NOW)
  const nowCol = days.findIndex((d) => sameDay(d, NOW))

  const whenLabel = (day: Date, startMin: number, dur: number) =>
    `${day.toLocaleDateString(loc, { weekday: 'short' })} ${hm(at(day, startMin))}–${hm(at(day, startMin + dur))}`

  /* ---- drag to move / bottom-edge resize (mouse / pen only; touch keeps scrolling and uses form/context menu) ---- */
  const colIndexAt = (x: number) => {
    const first = colRefs.current[0]?.getBoundingClientRect(); if (!first) return 0
    const w = first.width
    return Math.max(0, Math.min(days.length - 1, Math.floor((x - first.left) / w)))
  }
  const down = (e: RPointerEvent<HTMLButtonElement>, it: Item, dayIdx: number, mode: 'move' | 'resize' = 'move') => {
    if (!canDrag || e.pointerType === 'touch' || e.button !== 0) return
    const dur = Math.max(15, Math.round((+it.end - +it.start) / 60000))
    drag.current = { mode, id: it.id, sx: e.clientX, sy: e.clientY, origDay: dayIdx, origMin: minutesOfDay(it.start), dur, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const move = (e: RPointerEvent<HTMLButtonElement>) => {
    const d = drag.current; if (!d) return
    if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 5) return
    d.moved = true
    const h = bodyRef.current?.getBoundingClientRect().height ?? 1
    if (d.mode === 'resize') {
      const nextDur = computeResizedDuration(d.origMin, d.dur, e.clientY - d.sy, h)
      setGhost((g) => (g && g.dayIdx === d.origDay && g.startMin === d.origMin && g.dur === nextDur ? g : { id: d.id, dayIdx: d.origDay, startMin: d.origMin, dur: nextDur }))
      return
    }
    const maxStartMin = Math.max(0, 1440 - Math.min(1440, d.dur))
    const startMin = Math.max(0, Math.min(maxStartMin, snap15(d.origMin + ((e.clientY - d.sy) / h) * 1440)))
    const dayIdx = days.length > 1 ? colIndexAt(e.clientX) : d.origDay
    setGhost((g) => (g && g.dayIdx === dayIdx && g.startMin === startMin && g.dur === d.dur ? g : { id: d.id, dayIdx, startMin, dur: d.dur }))
  }
  const finish = (commit: boolean) => {
    const d = drag.current, g = ghost
    drag.current = null; setGhost(null)
    if (!d?.moved) return
    clickGuard.current = true; window.setTimeout(() => { clickGuard.current = false }, 0)
    if (commit && g && (g.dayIdx !== d.origDay || g.startMin !== d.origMin || g.dur !== d.dur)) {
      const start = at(days[g.dayIdx], g.startMin)
      onMove(d.id, start, new Date(+start + g.dur * 60000), 'drag')
    }
  }
  useEffect(() => { drag.current = null; selDrag.current = null; setGhost(null); setSelGhost(null) }, [firstKey])

  /* ---- drag blank column area to marquee-select time range & create ---- */
  const minAtY = (el: HTMLDivElement, clientY: number) => {
    const r = el.getBoundingClientRect()
    return Math.max(0, Math.min(1440, snap15(((clientY - r.top) / Math.max(1, r.height)) * 1440)))
  }
  const colPointerDown = (e: RPointerEvent<HTMLDivElement>, di: number) => {
    if (!canDrag || e.pointerType === 'touch' || e.button !== 0 || e.target !== e.currentTarget) return
    const startMin = Math.min(1425, minAtY(e.currentTarget, e.clientY))
    selDrag.current = { dayIdx: di, startMin, curMin: startMin + 30, sy: e.clientY, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const colPointerMove = (e: RPointerEvent<HTMLDivElement>) => {
    const s = selDrag.current; if (!s) return
    if (!s.moved && Math.abs(e.clientY - s.sy) < 8) return
    s.moved = true
    const curMin = minAtY(e.currentTarget, e.clientY)
    s.curMin = curMin
    const a = Math.min(s.startMin, curMin)
    const b = Math.max(a + 15, Math.min(1440, Math.max(s.startMin, curMin)))
    setSelGhost((g) => (g && g.dayIdx === s.dayIdx && g.startMin === a && g.endMin === b ? g : { dayIdx: s.dayIdx, startMin: a, endMin: b }))
  }
  const colPointerUp = (commit: boolean, d: Date) => {
    const s = selDrag.current, g = selGhost
    selDrag.current = null; setSelGhost(null)
    if (!s?.moved) return
    clickGuard.current = true; window.setTimeout(() => { clickGuard.current = false }, 0)
    if (commit && g) {
      if (onBlankRange) onBlankRange(d, g.startMin, g.endMin)
      else onBlank(d, g.startMin)
    }
  }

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
    const dayEnd = nextDayStart(start)
    if (+start < +day0 || +start + dur > +dayEnd) return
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
              ? <button key={+d} className="calendar-dayhead" onClick={() => onDayClick(d)} aria-label={t('calendar.openDayEvents', { d: d.toLocaleDateString(loc, { month: 'long', day: 'numeric', weekday: 'long' }) })}>{inner}</button>
              : <div key={+d} className="calendar-dayhead">{inner}</div>
          })}
        </div>
        {hasAllDay && (
          <div className="calendar-row calendar-allrow">
            <div className="calendar-gutter-h calendar-allday-l">{t('calendar.allDay')}</div>
            {days.map((d, i) => (
              <div key={+d} className="calendar-allcell">
                {allDay[i].map((it) => (
                  <button
                    key={it.id}
                    className={cx('calendar-ad', it.status === 'pending' && 'is-pending', it.by === 'agent' && 'is-agent', conflicts.has(it.id) && 'is-conflict', selectedId === it.id && 'is-sel', onlyPending && it.status !== 'pending' && 'is-dim')}
                    onClick={() => onSelect(it.id)}
                    onContextMenu={(e) => {
                      if (!onContextEvent) return
                      e.preventDefault(); e.stopPropagation()
                      onContextEvent(it, { kind: 'point', x: e.clientX, y: e.clientY })
                    }}
                    {...(onContextEvent ? evLP.bind(it) : {})}
                    aria-label={`${it.title} · ${t('calendar.allDay')}`}
                  >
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
          const dayStart = startOfDay(d), dayEnd = nextDayStart(d)
          const timed = items.filter((i) => !i.allDay && onDay(i, d))
          const laid = layoutDay(timed.map((i) => ({ ...i, start: +i.start < +dayStart ? dayStart : i.start, end: +i.end > +dayEnd ? dayEnd : i.end })))
          return (
            <div key={+d} className={cx('calendar-col', sameDay(d, NOW) && 'is-today')} ref={(el) => { colRefs.current[di] = el }}
              onPointerDown={(e) => colPointerDown(e, di)}
              onPointerMove={colPointerMove}
              onPointerUp={() => colPointerUp(true, d)}
              onPointerCancel={() => colPointerUp(false, d)}
              onClick={(e) => {
                if (clickGuard.current || e.target !== e.currentTarget) return
                const r = e.currentTarget.getBoundingClientRect()
                onBlank(d, Math.max(0, Math.min(1380, Math.floor(((e.clientY - r.top) / r.height) * 48) * 30)))
              }}>
              {laid.map(({ item, col, cols }) => {
                const orig = items.find((x) => x.id === item.id)!
                const sMin = minutesOfDay(item.start)
                const dur = Math.min(Math.max(15, (+item.end - +item.start) / 60000), Math.max(15, 1440 - sMin))
                const conflict = conflicts.has(item.id)
                const dragging = ghost?.id === item.id
                return (
                  <button key={item.id} data-ev={item.id} data-start={hm(orig.start)}
                    className={cx('calendar-ev', orig.status === 'pending' && 'is-pending', orig.by === 'agent' && 'is-agent', conflict && 'is-conflict', selectedId === item.id && 'is-sel', onlyPending && orig.status !== 'pending' && 'is-dim', dragging && 'is-dragging', canDrag && 'is-draggable')}
                    style={{ top: `${(sMin / 1440) * 100}%`, height: `${(dur / 1440) * 100}%`, left: `calc(${(col / cols) * 100}% + 1px)`, width: `calc(${100 / cols}% - 3px)` }}
                    aria-pressed={selectedId === item.id}
                    aria-label={t('calendar.ev.aria', { title: orig.title, when: `${hm(orig.start)}–${hm(orig.end)}`, status: t(`calendar.status.${orig.status}`) + (conflict ? ` · ${t('calendar.conflict')}` : '') })}
                    onClick={() => { if (!clickGuard.current) onSelect(item.id) }}
                    onContextMenu={(e) => {
                      if (!onContextEvent) return
                      e.preventDefault(); e.stopPropagation()
                      onContextEvent(orig, { kind: 'point', x: e.clientX, y: e.clientY })
                    }}
                    {...(onContextEvent ? evLP.bind(orig) : {})}
                    onPointerDown={(e) => {
                      const target = e.target as HTMLElement | null
                      const isResize = Boolean(target?.closest?.('[data-resize-handle]'))
                      down(e, orig, di, isResize ? 'resize' : 'move')
                    }}
                    onPointerMove={move} onPointerUp={() => finish(true)} onPointerCancel={() => finish(false)}
                    onKeyDown={(e) => keyDown(e, orig)}>
                    <span className="calendar-ev-t"><span className="clamp-1">{orig.title}</span><EvTags it={orig} conflict={conflict} /></span>
                    <span className="calendar-ev-m"><span className="clamp-1">{hm(orig.start)}–{hm(orig.end)}{orig.status === 'pending' && <span className="calendar-pendword"> · {t('calendar.pendingTag')}</span>}</span></span>
                    {canDrag && (
                      <span
                        className="calendar-ev-resize"
                        data-resize-handle="true"
                        title={t('calendar.resizeHint')}
                        aria-hidden
                      />
                    )}
                  </button>
                )
              })}
              {selGhost && selGhost.dayIdx === di && (
                <div className="calendar-ghost is-select" aria-hidden style={{ top: `${(selGhost.startMin / 1440) * 100}%`, height: `${((selGhost.endMin - selGhost.startMin) / 1440) * 100}%` }}>
                  <span className="calendar-tip">{whenLabel(d, selGhost.startMin, selGhost.endMin - selGhost.startMin)}</span>
                </div>
              )}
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
