/**
 * Lightweight borderless-first Pickers & AutoGrowTextarea matching the McpAddModal visual language:
 *  - `SelectField`: custom lightweight picker (airy bottom sheet on <720px phone, floating popover on desktop)
 *    replacing rough native `<select>` dialogs (especially Android WebView radio AlertDialogs).
 *  - `DateField`: monochrome Alabaster calendar picker with quick chips (Today / Tomorrow / Next Mon),
 *    replacing rough native `<input type="date">` Material-1 dialogs.
 *  - `TimeField`: lightweight 2-column hour/minute picker replacing native `<input type="time">` clocks.
 *  - `AutoGrowTextarea`: zero-internal-scroll textarea that expands with its content so touch swipes on mobile
 *    sheets always scroll the sheet instead of trapping scroll inside a tiny textarea window.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import { Calendar, Clock } from 'lucide-react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search, X } from './icons'
import { useLang, useT } from '../lib/i18n'
import { createImeGuard, isImeEvent, type ImeGuard } from './ime'
import { useSheetDragToClose } from './sheetDrag'

const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

const isPhoneViewport = (): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 719px)').matches

function usePhoneViewport(): boolean {
  const [phone, setPhone] = useState(isPhoneViewport)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 719px)')
    const onChange = () => setPhone(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return phone
}

/* ==========================================================================
 * Shared Floating Surface (Desktop Popover / Phone Lightweight Bottom Sheet)
 * ========================================================================== */

function useNestedEscape(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeEvent(e)) return
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      onClose()
    }
    // Capture phase ensures closing a nested picker sheet never dismisses the parent Overlay sheet.
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, onClose])
}

function PickerSurface({
  open,
  anchorRef,
  onClose,
  title,
  ariaLabel,
  minWidth = 220,
  maxWidth = 360,
  className,
  children,
}: {
  open: boolean
  anchorRef: React.RefObject<HTMLElement | null>
  onClose: () => void
  title?: string
  ariaLabel?: string
  minWidth?: number
  maxWidth?: number
  className?: string
  children: ReactNode
}) {
  const t = useT()
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<CSSProperties | null>(null)
  const phone = usePhoneViewport()
  const sheetDrag = useSheetDragToClose(open && phone, onClose)

  useNestedEscape(open, onClose)

  const updatePos = useCallback(() => {
    if (phone) return
    const anchor = anchorRef.current
    if (!anchor || typeof window === 'undefined') return
    const rect = anchor.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const margin = 10
    const gap = 6
    const panel = panelRef.current
    const width = Math.min(Math.max(rect.width, minWidth), Math.min(maxWidth, vw - margin * 2))
    const estH = panel?.offsetHeight || 280
    const spaceBelow = vh - rect.bottom - margin - gap
    const spaceAbove = rect.top - margin - gap
    const openUp = spaceBelow < Math.min(estH, 240) && spaceAbove > spaceBelow
    const viewportCap = Math.max(80, vh - margin * 2)
    const avail = Math.max(0, openUp ? spaceAbove : spaceBelow)
    const maxHeight = Math.min(360, viewportCap, Math.max(Math.min(160, viewportCap), avail))
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin))
    const style: CSSProperties = openUp
      ? { position: 'fixed', left: Math.round(left), bottom: Math.round(Math.max(margin, Math.min(vh - rect.top + gap, vh - margin - maxHeight))), width: Math.round(width), maxHeight: Math.round(maxHeight) }
      : { position: 'fixed', left: Math.round(left), top: Math.round(Math.max(margin, Math.min(rect.bottom + gap, vh - margin - maxHeight))), width: Math.round(width), maxHeight: Math.round(maxHeight) }
    setPos(style)
  }, [phone, anchorRef, minWidth, maxWidth])

  useLayoutEffect(() => {
    if (!open || phone) { setPos(null); return }
    updatePos()
    const raf = window.requestAnimationFrame(updatePos)
    const onResize = () => updatePos()
    const onScroll = (e: Event) => {
      if (panelRef.current && e.target instanceof Node && panelRef.current.contains(e.target)) return
      updatePos()
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, phone, updatePos])

  useEffect(() => {
    if (!open || phone) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open, phone, onClose, anchorRef])

  if (!open || typeof document === 'undefined') return null

  if (phone) {
    return createPortal(
      <>
        <div
          className="ui-picker-scrim"
          onClick={(e) => { e.stopPropagation(); onClose() }}
        />
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={title || ariaLabel}
          className={cx('ui-picker-sheet', className)}
          style={sheetDrag.sheetStyle}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="sheet-handle-zone" {...sheetDrag.handleProps}>
            <div className="ui-picker-grip" aria-hidden />
            {title && (
              <div className="ui-picker-head">
                <h4 className="ui-picker-title clamp-1">{title}</h4>
                <button type="button" className="ui-picker-close" aria-label={t('common.close')} onClick={onClose}>
                  <X size={16} strokeWidth={1.85} aria-hidden />
                </button>
              </div>
            )}
          </div>
          {children}
        </div>
      </>,
      document.body,
    )
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={title || ariaLabel}
      className={cx('ui-picker-pop', className)}
      style={pos ?? { position: 'fixed', top: -9999, left: -9999, opacity: 0 }}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  )
}

/* ==========================================================================
 * 1. AutoGrowTextarea — expands with text so mobile sheets scroll smoothly
 * ========================================================================== */

export type AutoGrowTextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  /** Minimum visible rows before growing (default 2). */
  minRows?: number
}

export const AutoGrowTextarea = forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  function AutoGrowTextarea({ className, minRows, rows, value, onChange, style, ...rest }, forwardedRef) {
    const innerRef = useRef<HTMLTextAreaElement | null>(null)
    const setRef = useCallback((el: HTMLTextAreaElement | null) => {
      innerRef.current = el
      if (typeof forwardedRef === 'function') forwardedRef(el)
      else if (forwardedRef) forwardedRef.current = el
    }, [forwardedRef])

    const resize = useCallback(() => {
      const el = innerRef.current
      if (!el) return
      el.style.height = 'auto'
      const next = el.scrollHeight
      if (next > 0) el.style.height = `${next}px`
    }, [])

    useLayoutEffect(() => {
      resize()
    }, [value, resize])

    useEffect(() => {
      const el = innerRef.current
      if (!el || typeof ResizeObserver === 'undefined') return
      let lastWidth = el.clientWidth
      const ro = new ResizeObserver(() => {
        if (Math.abs(el.clientWidth - lastWidth) > 1) {
          lastWidth = el.clientWidth
          resize()
        }
      })
      ro.observe(el)
      return () => ro.disconnect()
    }, [resize])

    return (
      <textarea
        ref={setRef}
        rows={minRows ?? rows ?? 2}
        value={value}
        className={cx('ui-autogrow', className)}
        style={style}
        onChange={(e) => {
          onChange?.(e)
          resize()
        }}
        {...rest}
      />
    )
  },
)

/* ==========================================================================
 * 2. SelectField — Lightweight Custom Selection Picker
 * ========================================================================== */

export interface SelectOption {
  value: string
  label: string
  /** Optional quiet secondary line (device name, path, description) */
  hint?: string
  /** Optional leading icon / avatar / status dot */
  icon?: ReactNode
  /** Optional trailing quiet meta label */
  meta?: string
  disabled?: boolean
  keywords?: string
  group?: string
}

export interface SelectFieldProps {
  id?: string
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  placeholder?: string
  ariaLabel?: string
  title?: string
  sheetTitle?: string
  disabled?: boolean
  /** 'field' (rounded borderless soft surface) | 'inline' (right-aligned borderless row value) | 'compact' (toolbar filter) */
  variant?: 'field' | 'inline' | 'compact'
  /** 'auto' enables search bar when options.length >= 8 */
  searchable?: boolean | 'auto'
  searchPlaceholder?: string
  className?: string
  /** Render monospace labels (useful for document paths) */
  mono?: boolean
}

export function SelectField({
  id,
  value,
  options,
  onChange,
  placeholder,
  ariaLabel,
  title,
  sheetTitle,
  disabled = false,
  variant = 'field',
  searchable = 'auto',
  searchPlaceholder,
  className,
  mono = false,
}: SelectFieldProps) {
  const t = useT()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchImeRef = useRef<ImeGuard>(createImeGuard())
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)

  const selected = useMemo(
    () => options.find((o) => o.value === value),
    [options, value],
  )
  const showSearch = searchable === true || (searchable === 'auto' && options.length >= 8)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter((o) => {
      if (o.label.toLowerCase().includes(q)) return true
      if (o.hint && o.hint.toLowerCase().includes(q)) return true
      if (o.meta && o.meta.toLowerCase().includes(q)) return true
      if (o.keywords && o.keywords.toLowerCase().includes(q)) return true
      return o.value.toLowerCase().includes(q)
    })
  }, [options, query])

  const close = useCallback((refocus = false) => {
    setOpen(false)
    setQuery('')
    setActiveIndex(-1)
    searchImeRef.current.reset()
    if (refocus) triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  useEffect(() => {
    if (!open) return
    const idx = filtered.findIndex((o) => o.value === value && !o.disabled)
    setActiveIndex(idx >= 0 ? idx : filtered.findIndex((o) => !o.disabled))
    const raf = window.requestAnimationFrame(() => {
      if (showSearch && !isPhoneViewport()) {
        searchInputRef.current?.focus()
      }
      const selEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      selEl?.scrollIntoView({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const pick = useCallback((opt: SelectOption) => {
    if (opt.disabled) return
    close(true)
    if (opt.value !== value) onChange(opt.value)
  }, [close, onChange, value])

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (isImeEvent(e) || searchImeRef.current.shouldIgnore(e)) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const enabled = filtered.map((o, i) => ({ o, i })).filter(({ o }) => !o.disabled)
      if (!enabled.length) return
      const curPos = enabled.findIndex((x) => x.i === activeIndex)
      const nextPos = curPos < 0
        ? (e.key === 'ArrowDown' ? 0 : enabled.length - 1)
        : (curPos + (e.key === 'ArrowDown' ? 1 : enabled.length - 1)) % enabled.length
      const nextIdx = enabled[nextPos]!.i
      setActiveIndex(nextIdx)
      const btn = listRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${nextIdx}"]`)
      btn?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter' && activeIndex >= 0 && filtered[activeIndex]) {
      e.preventDefault()
      pick(filtered[activeIndex]!)
    }
  }

  const displayLabel = selected?.label ?? placeholder ?? t('picker.choose')
  const displayHint = selected?.hint
  const resolvedSheetTitle = sheetTitle ?? ariaLabel ?? title ?? t('picker.choose')

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        title={title ?? (selected ? (displayHint ? `${selected.label} · ${displayHint}` : selected.label) : placeholder)}
        disabled={disabled}
        data-value={value}
        className={cx(
          'ui-sel-trigger',
          variant === 'inline' && 'is-inline',
          variant === 'compact' && 'is-compact',
          !selected && 'is-placeholder',
          mono && 'is-mono',
          open && 'is-open',
          className,
        )}
        onClick={() => {
          if (disabled) return
          setOpen((v) => !v)
        }}
      >
        {selected?.icon && <span className="ui-sel-trigger-ic" aria-hidden>{selected.icon}</span>}
        <span className="ui-sel-trigger-copy">
          <span className="ui-sel-trigger-label">{displayLabel}</span>
          {displayHint && variant === 'field' && (
            <span className="ui-sel-trigger-hint">{displayHint}</span>
          )}
        </span>
        <ChevronDown size={15} strokeWidth={1.85} className={cx('ui-sel-chev', open && 'is-open')} aria-hidden />
      </button>

      <PickerSurface
        open={open}
        anchorRef={triggerRef}
        onClose={() => close(true)}
        title={resolvedSheetTitle}
        ariaLabel={ariaLabel ?? resolvedSheetTitle}
        minWidth={variant === 'compact' ? 180 : 236}
        maxWidth={380}
      >
        <div className="ui-sel-body" onKeyDown={onListKeyDown}>
          {showSearch && (
            <div className="ui-picker-search-wrap">
              <div className="ui-picker-search">
                <Search size={15} className="ui-picker-search-ic" aria-hidden />
                <input
                  ref={searchInputRef}
                  type="search"
                  className="ui-picker-search-input"
                  value={query}
                  placeholder={searchPlaceholder ?? t('picker.search')}
                  aria-label={searchPlaceholder ?? t('picker.search')}
                  onCompositionStart={(e) => searchImeRef.current.onCompositionStart(e.currentTarget)}
                  onCompositionEnd={() => searchImeRef.current.onCompositionEnd()}
                  onChange={(e) => {
                    const nextQuery = e.target.value
                    setQuery(nextQuery)
                    const q = nextQuery.trim().toLowerCase()
                    const nextFiltered = !q
                      ? options
                      : options.filter((o) =>
                        o.label.toLowerCase().includes(q)
                        || (o.hint?.toLowerCase().includes(q) ?? false)
                        || (o.meta?.toLowerCase().includes(q) ?? false)
                        || (o.keywords?.toLowerCase().includes(q) ?? false)
                        || o.value.toLowerCase().includes(q))
                    setActiveIndex(nextFiltered.findIndex((o) => !o.disabled))
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className="ui-picker-search-clear"
                    aria-label={t('common.close')}
                    onClick={() => setQuery('')}
                  >
                    <X size={13} aria-hidden />
                  </button>
                )}
              </div>
            </div>
          )}

          <div ref={listRef} className="ui-sel-list" role="listbox" aria-label={resolvedSheetTitle}>
            {filtered.length === 0 ? (
              <div className="ui-picker-empty">{t('picker.empty')}</div>
            ) : (
              filtered.map((opt, idx) => {
                const isSel = opt.value === value
                const isAct = idx === activeIndex
                const prevGroup = idx > 0 ? filtered[idx - 1]!.group : undefined
                const showGroup = Boolean(opt.group && opt.group !== prevGroup)
                return (
                  <div key={`${opt.value}__${idx}`}>
                    {showGroup && <div className="ui-sel-group">{opt.group}</div>}
                    <button
                      type="button"
                      role="option"
                      data-opt-idx={idx}
                      data-opt-value={opt.value}
                      aria-selected={isSel}
                      disabled={opt.disabled}
                      className={cx('ui-sel-opt', isSel && 'is-selected', isAct && 'is-active', mono && 'is-mono')}
                      onMouseMove={() => { if (activeIndex !== idx) setActiveIndex(idx) }}
                      onClick={() => pick(opt)}
                    >
                      {opt.icon && <span className="ui-sel-opt-ic" aria-hidden>{opt.icon}</span>}
                      <span className="ui-sel-opt-copy">
                        <span className="ui-sel-opt-label">{opt.label}</span>
                        {opt.hint && <span className="ui-sel-opt-hint">{opt.hint}</span>}
                      </span>
                      {opt.meta && <span className="ui-sel-opt-meta">{opt.meta}</span>}
                      {isSel && <Check size={16} strokeWidth={2.2} className="ui-sel-opt-check" aria-hidden />}
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      </PickerSurface>
    </>
  )
}

/* ==========================================================================
 * 3. DateField — Monochrome Alabaster Calendar Picker (YYYY-MM-DD)
 * ========================================================================== */

function parseIsoDate(raw: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3])
  const dt = new Date(y, mo, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null
  return dt
}

function toIsoDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function addLocalDays(base: Date, delta: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta)
}

function nextMondayOf(base: Date): Date {
  const day = base.getDay() // 0 = Sun, 1 = Mon, ...
  const diff = day === 0 ? 1 : 8 - day
  return addLocalDays(base, diff)
}

function buildMonthGrid(year: number, month: number): { iso: string; day: number; inMonth: boolean }[] {
  const first = new Date(year, month, 1)
  // Monday-first grid (0 = Mon .. 6 = Sun)
  const startOffset = (first.getDay() + 6) % 7
  const startDate = new Date(year, month, 1 - startOffset)
  const cells: { iso: string; day: number; inMonth: boolean }[] = []
  for (let i = 0; i < 42; i++) {
    const dt = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i)
    cells.push({
      iso: toIsoDate(dt),
      day: dt.getDate(),
      inMonth: dt.getMonth() === month && dt.getFullYear() === year,
    })
  }
  // Drop trailing 6th week if every day in it belongs to the next month
  const tail = cells.slice(35)
  if (tail.every((c) => !c.inMonth)) return cells.slice(0, 35)
  return cells
}

const WEEKDAYS_ZH = ['一', '二', '三', '四', '五', '六', '日']
const WEEKDAYS_EN = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']

export interface DateFieldProps {
  id?: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  ariaLabel?: string
  sheetTitle?: string
  disabled?: boolean
  clearable?: boolean
  className?: string
}

export function DateField({
  id,
  value,
  onChange,
  placeholder,
  ariaLabel,
  sheetTitle,
  disabled = false,
  clearable = true,
  className,
}: DateFieldProps) {
  const t = useT()
  const lang = useLang()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)

  const today = useMemo(() => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate())
  }, [])
  const todayIso = toIsoDate(today)
  const parsed = useMemo(() => parseIsoDate(value), [value])

  const [viewYear, setViewYear] = useState(() => (parsed ?? today).getFullYear())
  const [viewMonth, setViewMonth] = useState(() => (parsed ?? today).getMonth())

  useEffect(() => {
    if (!open) return
    const base = parsed ?? new Date()
    setViewYear(base.getFullYear())
    setViewMonth(base.getMonth())
  }, [open, parsed])

  const close = useCallback((refocus = false) => {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }, [])

  const selectIso = useCallback((iso: string) => {
    onChange(iso)
    close(true)
  }, [onChange, close])

  const cells = useMemo(() => buildMonthGrid(viewYear, viewMonth), [viewYear, viewMonth])
  const monthLabel = useMemo(() => {
    const d = new Date(viewYear, viewMonth, 1)
    if (lang === 'zh') return `${viewYear}年${viewMonth + 1}月`
    return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
  }, [viewYear, viewMonth, lang])

  const formattedValue = useMemo(() => {
    if (!parsed) return ''
    if (lang === 'zh') {
      const wd = parsed.toLocaleDateString('zh-CN', { weekday: 'short' })
      return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')} · ${wd}`
    }
    return parsed.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
  }, [parsed, lang])

  const stepMonth = (delta: number) => {
    const d = new Date(viewYear, viewMonth + delta, 1)
    setViewYear(d.getFullYear())
    setViewMonth(d.getMonth())
  }

  const weekdays = lang === 'zh' ? WEEKDAYS_ZH : WEEKDAYS_EN
  const quickItems = useMemo(() => {
    const base = new Date()
    const t0 = new Date(base.getFullYear(), base.getMonth(), base.getDate())
    return [
      { label: t('picker.today'), iso: toIsoDate(t0) },
      { label: t('picker.tomorrow'), iso: toIsoDate(addLocalDays(t0, 1)) },
      { label: t('picker.nextWeek'), iso: toIsoDate(nextMondayOf(t0)) },
    ]
  }, [t])

  const resolvedTitle = sheetTitle ?? ariaLabel ?? t('picker.datePlaceholder')

  return (
    <div className={cx('ui-date-wrap', className)}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel ?? resolvedTitle}
        data-value={value}
        disabled={disabled}
        className={cx('ui-sel-trigger ui-date-trigger', !parsed && 'is-placeholder', open && 'is-open')}
        onClick={() => !disabled && setOpen((v) => !v)}
      >
        <Calendar size={15} strokeWidth={1.8} className="ui-sel-trigger-ic" aria-hidden />
        <span className="ui-sel-trigger-copy">
          <span className="ui-sel-trigger-label">{formattedValue || placeholder || t('picker.datePlaceholder')}</span>
        </span>
        {!clearable || !value ? (
          <ChevronDown size={15} strokeWidth={1.85} className={cx('ui-sel-chev', open && 'is-open')} aria-hidden />
        ) : null}
      </button>
      {clearable && value && !disabled && (
        <button
          type="button"
          className="ui-date-clear"
          aria-label={t('picker.clear')}
          onClick={(e) => { e.stopPropagation(); onChange('') }}
        >
          <X size={14} strokeWidth={2} aria-hidden />
        </button>
      )}

      <PickerSurface
        open={open}
        anchorRef={triggerRef}
        onClose={() => close(true)}
        title={resolvedTitle}
        ariaLabel={resolvedTitle}
        minWidth={292}
        maxWidth={324}
        className="ui-date-surface"
      >
        <div className="ui-cal">
          <div className="ui-cal-quick">
            {quickItems.map((item) => (
              <button
                key={item.iso}
                type="button"
                className={cx('ui-cal-chip', value === item.iso && 'is-active')}
                onClick={() => selectIso(item.iso)}
              >
                {item.label}
              </button>
            ))}
            {clearable && value && (
              <button
                type="button"
                className="ui-cal-chip is-clear"
                onClick={() => selectIso('')}
              >
                {t('picker.clear')}
              </button>
            )}
          </div>

          <div className="ui-cal-nav">
            <button type="button" className="ui-cal-arrow" aria-label={t('picker.prevMonth')} onClick={() => stepMonth(-1)}>
              <ChevronLeft size={16} strokeWidth={1.9} aria-hidden />
            </button>
            <span className="ui-cal-month">{monthLabel}</span>
            <button type="button" className="ui-cal-arrow" aria-label={t('picker.nextMonth')} onClick={() => stepMonth(1)}>
              <ChevronRight size={16} strokeWidth={1.9} aria-hidden />
            </button>
          </div>

          <div className="ui-cal-wk" aria-hidden>
            {weekdays.map((w) => <span key={w}>{w}</span>)}
          </div>

          <div className="ui-cal-grid" role="grid" aria-label={monthLabel}>
            {cells.map((c) => {
              const isSel = c.iso === value
              const isToday = c.iso === todayIso
              return (
                <button
                  key={c.iso}
                  type="button"
                  data-date={c.iso}
                  aria-pressed={isSel}
                  aria-current={isToday ? 'date' : undefined}
                  className={cx(
                    'ui-cal-day',
                    !c.inMonth && 'is-out',
                    isToday && 'is-today',
                    isSel && 'is-sel',
                  )}
                  onClick={() => selectIso(c.iso)}
                >
                  {c.day}
                </button>
              )
            })}
          </div>
        </div>
      </PickerSurface>
    </div>
  )
}

/* ==========================================================================
 * 4. TimeField — Lightweight Hour / Minute Picker (HH:MM)
 * ========================================================================== */

function parseTime(raw: string): { h: number; m: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim())
  if (!match) return { h: 9, m: 0 }
  return {
    h: Math.max(0, Math.min(23, Number(match[1]))),
    m: Math.max(0, Math.min(59, Number(match[2]))),
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0')

export interface TimeFieldProps {
  id?: string
  value: string
  onChange: (value: string) => void
  stepMinutes?: number
  ariaLabel?: string
  sheetTitle?: string
  disabled?: boolean
  className?: string
}

export function TimeField({
  id,
  value,
  onChange,
  stepMinutes = 15,
  ariaLabel,
  sheetTitle,
  disabled = false,
  className,
}: TimeFieldProps) {
  const t = useT()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const hoursRef = useRef<HTMLDivElement>(null)
  const minsRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const cur = useMemo(() => parseTime(value), [value])

  const hours = useMemo(() => Array.from({ length: 24 }, (_, i) => i), [])
  const minutes = useMemo(() => {
    const step = Math.max(1, Math.min(30, stepMinutes))
    const list: number[] = []
    for (let m = 0; m < 60; m += step) list.push(m)
    if (!list.includes(cur.m)) {
      list.push(cur.m)
      list.sort((a, b) => a - b)
    }
    return list
  }, [stepMinutes, cur.m])

  const close = useCallback((refocus = false) => {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const raf = window.requestAnimationFrame(() => {
      hoursRef.current?.querySelector<HTMLElement>('.is-sel')?.scrollIntoView({ block: 'center' })
      minsRef.current?.querySelector<HTMLElement>('.is-sel')?.scrollIntoView({ block: 'center' })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [open])

  const resolvedTitle = sheetTitle ?? ariaLabel ?? t('picker.timePlaceholder')

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel ?? resolvedTitle}
        data-value={value}
        disabled={disabled}
        className={cx('ui-sel-trigger ui-time-trigger', !value && 'is-placeholder', open && 'is-open', className)}
        onClick={() => !disabled && setOpen((v) => !v)}
      >
        <Clock size={14} strokeWidth={1.85} className="ui-sel-trigger-ic" aria-hidden />
        <span className="ui-sel-trigger-copy">
          <span className="ui-sel-trigger-label ui-time-val">{value || t('picker.timePlaceholder')}</span>
        </span>
        <ChevronDown size={14} strokeWidth={1.85} className={cx('ui-sel-chev', open && 'is-open')} aria-hidden />
      </button>

      <PickerSurface
        open={open}
        anchorRef={triggerRef}
        onClose={() => close(true)}
        title={resolvedTitle}
        ariaLabel={resolvedTitle}
        minWidth={228}
        maxWidth={276}
      >
        <div className="ui-time-body">
          <div className="ui-time-cols">
            <div className="ui-time-col">
              <div className="ui-time-col-head">{t('picker.hour')}</div>
              <div ref={hoursRef} className="ui-time-list">
                {hours.map((h) => {
                  const sel = h === cur.h
                  return (
                    <button
                      key={h}
                      type="button"
                      className={cx('ui-time-opt', sel && 'is-sel')}
                      aria-pressed={sel}
                      onClick={() => onChange(`${pad2(h)}:${pad2(cur.m)}`)}
                    >
                      {pad2(h)}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="ui-time-col">
              <div className="ui-time-col-head">{t('picker.minute')}</div>
              <div ref={minsRef} className="ui-time-list">
                {minutes.map((m) => {
                  const sel = m === cur.m
                  return (
                    <button
                      key={m}
                      type="button"
                      className={cx('ui-time-opt', sel && 'is-sel')}
                      aria-pressed={sel}
                      onClick={() => {
                        onChange(`${pad2(cur.h)}:${pad2(m)}`)
                        close(true)
                      }}
                    >
                      {pad2(m)}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
          <div className="ui-time-foot">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => close(true)}>
              {t('common.done')}
            </button>
          </div>
        </div>
      </PickerSurface>
    </>
  )
}
