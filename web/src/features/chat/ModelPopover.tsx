/**
 * Cursor-style compact bottom-right Model / Effort / Context pill + upward floating popover card
 * with cascading side submenu (matching Cursor's exact hover/click cascading menu UX).
 *
 * Interaction:
 *  - Trigger pill (bottom-right of composer): `[Model Name] [Effort] ⌄`
 *  - Clicking trigger opens the main floating card upward:
 *      Context        200K  ›
 *      Effort   Extra High  ›
 *      ─────────────────────
 *      Model  Gemini 4 Neon ›
 *  - Hovering or clicking any row highlights that row and opens a cascading floating submenu card
 *    beside the main card (preferring right side like Cursor when viewport space allows, flipping
 *    cleanly to the left when near the right viewport edge, and clamping vertically).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'

export interface ModelOption {
  id: string
  name: string
}

export interface EffortOption {
  id: string
  name: string
}

type SubKey = 'context' | 'effort' | 'model'

function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) {
    const m = n / 1_000_000
    return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`
  }
  if (n >= 1_000) {
    const k = n / 1_000
    return `${k >= 100 || k % 1 === 0 ? Math.round(k) : k.toFixed(1)}K`
  }
  return String(Math.round(n))
}

export function ModelPopover({
  modelId,
  modelName,
  models,
  effortId,
  effortName,
  efforts,
  canSwitch = true,
  disabled = false,
  note,
  usage,
  onSelectModel,
  onSelectEffort,
  onCompact,
}: {
  modelId?: string
  modelName: string
  models: readonly ModelOption[]
  effortId?: string
  effortName?: string
  efforts: readonly EffortOption[]
  canSwitch?: boolean
  disabled?: boolean
  note?: string
  usage?: { used: number; window: number; estimated?: boolean }
  onSelectModel?: (id: string) => void
  onSelectEffort?: (id: string) => void
  onCompact?: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [activeSub, setActiveSub] = useState<SubKey | null>(null)
  const [cardShift, setCardShift] = useState(0)
  const [subSide, setSubSide] = useState<'right' | 'left'>('right')
  const [subPos, setSubPos] = useState<{ top: number; maxWidth?: number }>({ top: 0 })

  const wrapRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<Partial<Record<SubKey, HTMLButtonElement | null>>>({})
  const closeTimer = useRef<number | null>(null)

  const canPickModel = !disabled && canSwitch && models.length > 0 && !!onSelectModel
  const canPickEffort = !disabled && canSwitch && efforts.length > 0 && !!onSelectEffort
  const hasUsage = !!usage && usage.window > 0
  const interactive = canPickModel || canPickEffort || hasUsage || !!note

  const clearTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const closeAll = useCallback(() => {
    clearTimer()
    setOpen(false)
    setActiveSub(null)
  }, [clearTimer])

  const openSub = useCallback((key: SubKey) => {
    clearTimer()
    setActiveSub(key)
  }, [clearTimer])

  const scheduleCloseSub = useCallback(() => {
    clearTimer()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setActiveSub(null)
    }, 150)
  }, [clearTimer])

  useEffect(() => () => clearTimer(), [clearTimer])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) closeAll()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (activeSub) setActiveSub(null)
        else closeAll()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, activeSub, closeAll])

  // Reserve space on the right when opening so cascading submenus (Model / Effort / Context)
  // always expand cleanly to the RIGHT matching the `›` chevron without shifting under the cursor.
  useLayoutEffect(() => {
    if (!open) return
    const updateShift = () => {
      const wrap = wrapRef.current
      if (!wrap) return
      const wrapRect = wrap.getBoundingClientRect()
      const cardW = cardRef.current?.offsetWidth || 212
      const maxSubW = canPickModel ? 240 : hasUsage ? 216 : canPickEffort ? 168 : 0
      if (maxSubW === 0) {
        setCardShift(0)
        return
      }
      const spaceRight = window.innerWidth - wrapRect.right
      const neededRight = maxSubW + 6 + 14
      if (spaceRight >= neededRight) {
        setCardShift(0)
      } else {
        const wantShift = neededRight - spaceRight
        const maxShift = Math.max(0, wrapRect.right - cardW - 14)
        setCardShift(Math.round(Math.min(wantShift, maxShift)))
      }
    }
    updateShift()
    window.addEventListener('resize', updateShift)
    return () => window.removeEventListener('resize', updateShift)
  }, [open, canPickModel, canPickEffort, hasUsage])

  // Position cascading submenu on the right side aligned cleanly to the hovered row (clamped so it never
  // drops below the root card onto the composer bar or overflows the top of the viewport).
  useLayoutEffect(() => {
    if (!open || !activeSub) return
    const card = cardRef.current
    const row = rowRefs.current[activeSub]
    if (!card || !row) return

    const cardRect = card.getBoundingClientRect()
    const subRect = subRef.current?.getBoundingClientRect()
    const subW = subRect?.width && subRect.width > 0
      ? subRect.width
      : (activeSub === 'model' ? 240 : activeSub === 'context' ? 216 : 168)
    const subH = subRect?.height && subRect.height > 0 ? subRect.height : 160
    const spaceRight = window.innerWidth - cardRect.right
    const spaceLeft = cardRect.left

    const nextSide: 'right' | 'left' = spaceRight >= subW + 10 || spaceRight >= 156 || spaceRight >= spaceLeft ? 'right' : 'left'
    setSubSide(nextSide)

    const availW = nextSide === 'right' ? spaceRight - 14 : spaceLeft - 14
    const maxWidth = availW > 0 && availW < subW ? Math.max(152, Math.floor(availW)) : undefined

    const desiredTop = row.offsetTop - 5
    const maxTop = Math.min(cardRect.height - subH, window.innerHeight - cardRect.top - subH - 12)
    const minTop = -cardRect.top + 12
    setSubPos({ top: Math.round(Math.max(minTop, Math.min(desiredTop, maxTop))), ...(maxWidth ? { maxWidth } : {}) })
  }, [open, activeSub, cardShift, models.length, efforts.length])

  const pct = hasUsage ? Math.min(100, Math.round((usage!.used / usage!.window) * 100)) : 0
  const usedLabel = hasUsage
    ? `${usage!.estimated && usage!.used > 0 ? '~' : ''}${fmtTokens(usage!.used)}`
    : ''
  const contextSummary = hasUsage
    ? usage!.used > 0
      ? `${usedLabel} / ${fmtTokens(usage!.window)}`
      : fmtTokens(usage!.window)
    : ''
  const showTopSection = hasUsage || efforts.length > 0

  if (!modelName && !models.length && !hasUsage && !efforts.length && !note) return null

  return (
    <div className="cx-mp" ref={wrapRef}>
      <button
        type="button"
        className={cx('cx-mp-trigger', open && 'is-open', !interactive && 'is-static')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${t('cx.pref.model')}: ${modelName || contextSummary}${effortName ? ` · ${effortName}` : ''}`}
        title={note || `${modelName || contextSummary}${effortName ? ` · ${effortName}` : ''}`}
        disabled={!interactive}
        onClick={() => {
          if (open) closeAll()
          else {
            setActiveSub(null)
            setOpen(true)
          }
        }}
      >
        <span className="cx-mp-trigger-model">{modelName || (hasUsage ? contextSummary : '—')}</span>
        {effortName && <span className="cx-mp-trigger-effort">{effortName}</span>}
        {interactive && <ChevronDown size={13} className={cx('cx-mp-trigger-chev', open && 'is-open')} aria-hidden />}
      </button>

      {open && (
        <div
          className="cx-mp-card"
          ref={cardRef}
          style={cardShift > 0 ? { right: `${cardShift}px` } : undefined}
          role="menu"
          aria-label={t('cx.pref.model')}
          onMouseEnter={clearTimer}
          onMouseLeave={scheduleCloseSub}
        >
          <div className="cx-mp-root">
            {hasUsage && (
              <button
                ref={(el) => { rowRefs.current.context = el }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={activeSub === 'context'}
                className={cx('cx-mp-row', activeSub === 'context' && 'is-active')}
                onMouseEnter={() => openSub('context')}
                onFocus={() => openSub('context')}
                onClick={() => setActiveSub((cur) => (cur === 'context' ? null : 'context'))}
              >
                <span className="cx-mp-row-label">{t('cx.pref.context')}</span>
                <span className={cx('cx-mp-row-val', pct > 80 && 'is-hot')}>
                  <span>{contextSummary}</span>
                  <ChevronRight size={13} className="cx-mp-row-chev" aria-hidden />
                </span>
              </button>
            )}

            {efforts.length > 0 && (
              <button
                ref={(el) => { rowRefs.current.effort = el }}
                type="button"
                role="menuitem"
                aria-haspopup={canPickEffort ? 'menu' : undefined}
                aria-expanded={canPickEffort ? activeSub === 'effort' : undefined}
                className={cx('cx-mp-row', activeSub === 'effort' && 'is-active')}
                disabled={!canPickEffort}
                onMouseEnter={() => { if (canPickEffort) openSub('effort') }}
                onFocus={() => { if (canPickEffort) openSub('effort') }}
                onClick={() => { if (canPickEffort) setActiveSub((cur) => (cur === 'effort' ? null : 'effort')) }}
              >
                <span className="cx-mp-row-label">{t('cx.pref.effort')}</span>
                <span className="cx-mp-row-val">
                  <span>{effortName || '—'}</span>
                  {canPickEffort && <ChevronRight size={13} className="cx-mp-row-chev" aria-hidden />}
                </span>
              </button>
            )}

            {showTopSection && <div className="cx-mp-sep" role="separator" />}

            <button
              ref={(el) => { rowRefs.current.model = el }}
              type="button"
              role="menuitem"
              aria-haspopup={canPickModel ? 'menu' : undefined}
              aria-expanded={canPickModel ? activeSub === 'model' : undefined}
              className={cx('cx-mp-row', activeSub === 'model' && 'is-active')}
              disabled={!canPickModel}
              onMouseEnter={() => { if (canPickModel) openSub('model') }}
              onFocus={() => { if (canPickModel) openSub('model') }}
              onClick={() => { if (canPickModel) setActiveSub((cur) => (cur === 'model' ? null : 'model')) }}
            >
              <span className="cx-mp-row-label">{t('cx.pref.model')}</span>
              <span className="cx-mp-row-val">
                <span className="cx-mp-row-val-text">{modelName || '—'}</span>
                {canPickModel && <ChevronRight size={13} className="cx-mp-row-chev" aria-hidden />}
              </span>
            </button>

            {note && !canSwitch && <p className="cx-mp-note">{note}</p>}
          </div>

          {activeSub && (
            <div
              ref={subRef}
              className={cx(
                'cx-mp-submenu',
                `is-${subSide}`,
                activeSub === 'model' && 'is-wide',
                activeSub === 'context' && 'is-ctx',
              )}
              style={{ top: `${subPos.top}px`, ...(subPos.maxWidth ? { maxWidth: `${subPos.maxWidth}px` } : {}) }}
              role="menu"
              aria-label={t(`cx.pref.${activeSub}`)}
              onMouseEnter={clearTimer}
              onMouseLeave={scheduleCloseSub}
            >
              {activeSub === 'effort' && (
                <div className="cx-mp-list">
                  {efforts.map((ef) => {
                    const active = ef.id === effortId
                    return (
                      <button
                        key={ef.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={cx('cx-mp-opt', active && 'is-active')}
                        onClick={() => {
                          onSelectEffort?.(ef.id)
                          closeAll()
                        }}
                      >
                        <span className="cx-mp-opt-name">{ef.name}</span>
                        {active && <Check size={14} strokeWidth={2} className="cx-mp-opt-check" aria-hidden />}
                      </button>
                    )
                  })}
                </div>
              )}

              {activeSub === 'model' && (
                <div className="cx-mp-list">
                  {models.map((m) => {
                    const active = m.id === modelId
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={cx('cx-mp-opt', active && 'is-active')}
                        onClick={() => {
                          onSelectModel?.(m.id)
                          closeAll()
                        }}
                      >
                        <span className="cx-mp-opt-copy">
                          <span className="cx-mp-opt-name">{m.name}</span>
                          {m.name !== m.id && <span className="cx-mp-opt-id">{m.id}</span>}
                        </span>
                        {active && <Check size={14} strokeWidth={2} className="cx-mp-opt-check" aria-hidden />}
                      </button>
                    )
                  })}
                </div>
              )}

              {activeSub === 'context' && hasUsage && (
                <div className="cx-mp-ctx-box">
                  <div className="cx-mp-ctx-stat">
                    <span>{t('cx.pref.contextUsed', { used: usedLabel, total: fmtTokens(usage!.window), pct })}</span>
                  </div>
                  <div className="cx-mp-ctx-bar" aria-hidden>
                    <div className={cx('cx-mp-ctx-fill', pct > 80 && 'is-hot')} style={{ width: `${pct}%` }} />
                  </div>
                  {onCompact && (
                    <button
                      type="button"
                      className="cx-mp-ctx-action"
                      onClick={() => {
                        onCompact()
                        closeAll()
                      }}
                    >
                      {t('cx.cmd.compact')}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
