/**
 * HOME / 首页 — personal workbench.
 * Route id stays 'today'; nav label is "首页 / Home".
 *
 * Design contract (DESIGN.md):
 *   - Quiet by default: status pill only highlights when something needs you.
 *   - Each widget answers exactly one question. No widget embeds raw markdown.
 *   - Cards only for things that need an action. Widgets use frameless rows.
 *   - ≤1 accent fill per screen. Purple = agent mark only.
 *   - Edit mode: add/remove/reorder widgets, choose cols/density/presets.
 *     Persisted to localStorage via lib/workbench.ts.
 */
import './today.css'
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { CircleAlert, CircleCheck, Pencil, X, ChevronUp, ChevronDown, Plus } from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { NOW } from '../../data/mock'
import {
  loadLayout, saveLayout, resetLayout, applyPreset,
  WIDGET_REGISTRY, WORKBENCH_PRESETS,
  type WorkbenchLayout, type WidgetSlot, type WidgetId, type WidgetSize,
} from '../../lib/workbench'
import { WIDGET_COMPONENTS } from '../../widgets'
import { Button, IconButton, Pill, Skeleton, Switch, cx } from '../../ui'

// ---- loading skeleton -------------------------------------------------------

function HomeSkeleton({ label }: { label: string }) {
  return (
    <div className="page page-narrow" role="status" aria-label={label}>
      <div className="stack gap-2 mb-4"><Skeleton w={180} h={30} /><Skeleton w={130} h={16} /></div>
      <div className="wb-grid" style={{ '--wb-cols': 2 } as React.CSSProperties}>
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="wb-widget"><Skeleton h={120} /></div>
        ))}
      </div>
    </div>
  )
}

// ---- main page --------------------------------------------------------------

export default function Page({ go }: PageProps) {
  const s = useStore()
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const phone  = bp === 'phone'
  const tablet = bp === 'tablet'

  // fake load
  const [loading, setLoading] = useState(true)
  useEffect(() => { const id = setTimeout(() => setLoading(false), 280); return () => clearTimeout(id) }, [])

  // workbench layout (persisted)
  const [layout, setLayout] = useState<WorkbenchLayout>(loadLayout)
  const persist = (next: WorkbenchLayout) => { setLayout(next); saveLayout(next) }

  // edit mode
  const [editing, setEditing] = useState(false)
  const [addOpen, setAddOpen] = useState(false)

  // drag-and-drop (HTML5, no extra deps)
  const dragId = useRef<string | null>(null)

  const onDragStart = (e: DragEvent, slotId: string) => {
    dragId.current = slotId
    e.dataTransfer.effectAllowed = 'move'
  }
  const onDrop = (e: DragEvent, targetId: string) => {
    e.preventDefault()
    const srcId = dragId.current
    if (!srcId || srcId === targetId) return
    const slots = [...layout.slots]
    const srcIdx = slots.findIndex((s) => s.id === srcId)
    const tgtIdx = slots.findIndex((s) => s.id === targetId)
    if (srcIdx < 0 || tgtIdx < 0) return
    // swap order values
    const srcOrd = slots[srcIdx].order
    slots[srcIdx] = { ...slots[srcIdx], order: slots[tgtIdx].order }
    slots[tgtIdx] = { ...slots[tgtIdx], order: srcOrd }
    persist({ ...layout, slots })
    dragId.current = null
  }
  const onDragOver = (e: DragEvent) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move' }

  // keyboard move
  const moveSlot = (slotId: string, dir: -1 | 1) => {
    const slots = [...layout.slots].sort((a, b) => a.order - b.order)
    const idx = slots.findIndex((s) => s.id === slotId)
    const tgt = idx + dir
    if (tgt < 0 || tgt >= slots.length) return
    const srcOrd = slots[idx].order
    const newSlots = layout.slots.map((s) => {
      if (s.id === slots[idx].id) return { ...s, order: slots[tgt].order }
      if (s.id === slots[tgt].id) return { ...s, order: srcOrd }
      return s
    })
    persist({ ...layout, slots: newSlots })
  }

  const removeSlot = (slotId: string) =>
    persist({ ...layout, slots: layout.slots.filter((s) => s.id !== slotId) })

  const addWidget = (widgetId: WidgetId) => {
    const def = WIDGET_REGISTRY.find((w) => w.id === widgetId)
    if (!def) return
    const maxOrder = layout.slots.reduce((m, s) => Math.max(m, s.order), -1)
    const newSlot: WidgetSlot = {
      id: `slot_${widgetId}_${Date.now()}`,
      widgetId,
      size: def.defaultSize,
      order: maxOrder + 1,
    }
    persist({ ...layout, slots: [...layout.slots, newSlot] })
    setAddOpen(false)
  }

  const setSlotSize = (slotId: string, size: WidgetSize) =>
    persist({ ...layout, slots: layout.slots.map((s) => s.id === slotId ? { ...s, size } : s) })

  // greeting
  const hour = NOW.getHours()
  const greetKey = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
  const dateText = NOW.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'long', day: 'numeric', weekday: 'long',
  })

  // inbox status
  const blocking = s.inbox.filter((i) => i.urgency === 'blocking')
  const pending  = s.inbox.length

  // effective cols: phone always 1, tablet max 2
  const maxCols = phone ? 1 : tablet ? 2 : 3
  const effectiveCols = Math.min(layout.cols, maxCols) as 1 | 2 | 3

  // sorted slots
  const sortedSlots = [...layout.slots].sort((a, b) => a.order - b.order)

  // widgets not yet on board (for add menu)
  const activeWidgetIds = new Set(layout.slots.map((s) => s.widgetId))
  const availableToAdd = WIDGET_REGISTRY.filter((w) => !activeWidgetIds.has(w.id))

  if (loading) return <HomeSkeleton label={t('today.loading')} />

  return (
    <div
      className={cx('page', 'wb-page', editing && 'wb-editing', `wb-density-${layout.density}`)}
      style={{ '--wb-cols': effectiveCols } as React.CSSProperties}
    >
      {/* ---- header ---- */}
      <header className="wb-head">
        <div className="wb-head-left">
          {layout.showGreeting && (
            <h1 className="wb-title">{t(`today.greet.${greetKey}`)}</h1>
          )}
          {!layout.showGreeting && (
            <h1 className="wb-title">{t('today.home.title')}</h1>
          )}
          <p className="wb-date">{dateText}</p>
        </div>

        <div className="wb-head-right">
          {/* inbox status pill */}
          {blocking.length > 0 ? (
            <button className="wb-pill-btn" onClick={() => go('inbox')}>
              <Pill tone="warn" icon={CircleAlert}>
                {t('today.pill.blocking', { n: blocking.length })}
              </Pill>
            </button>
          ) : pending > 0 ? (
            <button className="wb-pill-btn wb-pill-plain" onClick={() => go('inbox')}>
              {t('today.pill.pending', { n: pending })}
            </button>
          ) : (
            <span className="wb-pill-plain">
              <CircleCheck size={14} aria-hidden /> {t('today.pill.ok')}
            </span>
          )}

          {/* edit toggle */}
          {editing ? (
            <Button variant="primary" size="sm" onClick={() => setEditing(false)}>
              {t('home.edit.done')}
            </Button>
          ) : (
            <IconButton icon={Pencil} label={t('home.edit')} onClick={() => setEditing(true)} />
          )}
        </div>
      </header>

      {/* ---- edit controls bar ---- */}
      {editing && (
        <div className="wb-controls" role="toolbar" aria-label={t('home.edit')}>
          {/* column count */}
          <div className="wb-ctl-group">
            <span className="wb-ctl-label">{t('home.edit.cols')}</span>
            {([1, 2, 3] as const).map((n) => (
              <button
                key={n}
                className={cx('wb-ctl-btn', layout.cols === n && 'is-active')}
                onClick={() => persist({ ...layout, cols: n })}
                aria-pressed={layout.cols === n}
              >
                {t(`home.edit.cols.${n}`)}
              </button>
            ))}
          </div>

          {/* density */}
          <div className="wb-ctl-group">
            <span className="wb-ctl-label">{t('home.edit.density')}</span>
            {(['compact', 'normal', 'relaxed'] as const).map((d) => (
              <button
                key={d}
                className={cx('wb-ctl-btn', layout.density === d && 'is-active')}
                onClick={() => persist({ ...layout, density: d })}
                aria-pressed={layout.density === d}
              >
                {t(`home.edit.density.${d}`)}
              </button>
            ))}
          </div>

          {/* greeting toggle */}
          <div className="wb-ctl-group">
            <label className="wb-ctl-sw-label">
              <Switch checked={layout.showGreeting} onChange={(v) => persist({ ...layout, showGreeting: v })} label={t('home.edit.greeting')} />
              <span className="wb-ctl-label">{t('home.edit.greeting')}</span>
            </label>
          </div>

          {/* presets */}
          <div className="wb-ctl-group">
            <span className="wb-ctl-label">{t('home.edit.presets')}</span>
            {Object.keys(WORKBENCH_PRESETS).map((name) => (
              <button
                key={name}
                className="wb-ctl-btn"
                onClick={() => persist(applyPreset(layout, name))}
              >
                {t(`home.preset.${name}`)}
              </button>
            ))}
          </div>

          {/* reset */}
          <button className="wb-ctl-btn wb-ctl-danger" onClick={() => persist(resetLayout())}>
            {t('home.edit.reset')}
          </button>
        </div>
      )}

      {/* ---- widget grid ---- */}
      <main className="wb-grid" aria-label={t('today.home.title')}>
        {sortedSlots.map((slot, idx) => {
          const Comp = WIDGET_COMPONENTS[slot.widgetId]
          if (!Comp) return null
          const isFirst = idx === 0
          const isLast  = idx === sortedSlots.length - 1
          return (
            <div
              key={slot.id}
              className={cx(
                'wb-slot',
                `wb-slot-${slot.size}`,
                editing && 'wb-slot-edit',
              )}
              draggable={editing}
              onDragStart={editing ? (e) => onDragStart(e, slot.id) : undefined}
              onDrop={editing ? (e) => onDrop(e, slot.id) : undefined}
              onDragOver={editing ? onDragOver : undefined}
            >
              {editing && (
                <div className="wb-slot-toolbar" aria-label={t(`home.widget.${slot.widgetId}`)}>
                  <span className="wb-slot-drag" aria-hidden title="Drag to reorder">⠿</span>
                  <span className="wb-slot-name">{t(`home.widget.${slot.widgetId}`)}</span>

                  {/* size picker */}
                  <div className="wb-size-pick">
                    {(['sm', 'md', 'lg'] as WidgetSize[]).map((sz) => (
                      <button
                        key={sz}
                        className={cx('wb-size-btn', slot.size === sz && 'is-active')}
                        onClick={() => setSlotSize(slot.id, sz)}
                        aria-pressed={slot.size === sz}
                        aria-label={sz}
                      >
                        {sz}
                      </button>
                    ))}
                  </div>

                  <IconButton icon={ChevronUp}   label={t('home.edit.moveUp')}   size={14} onClick={() => moveSlot(slot.id, -1)} disabled={isFirst} />
                  <IconButton icon={ChevronDown} label={t('home.edit.moveDown')} size={14} onClick={() => moveSlot(slot.id,  1)} disabled={isLast}  />
                  <IconButton icon={X}           label={t('home.edit.removeWidget')} size={14} onClick={() => removeSlot(slot.id)} />
                </div>
              )}
              <Comp go={go} settings={slot.settings} />
            </div>
          )
        })}

        {/* add widget button (edit mode only) */}
        {editing && availableToAdd.length > 0 && (
          <div className="wb-add-cell">
            <button className="wb-add-btn" onClick={() => setAddOpen((v) => !v)} aria-expanded={addOpen} aria-label={t('home.edit.addWidget')}>
              <Plus size={16} aria-hidden /> {t('home.edit.addWidget')}
            </button>
            {addOpen && (
              <ul className="wb-add-menu" role="menu">
                {availableToAdd.map((w) => (
                  <li key={w.id} role="none">
                    <button role="menuitem" onClick={() => addWidget(w.id)}>
                      {t(`home.widget.${w.id}`)}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </main>
    </div>
  )
}
