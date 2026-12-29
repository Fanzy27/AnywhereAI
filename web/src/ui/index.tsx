import { useEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Cloud, Monitor, Tablet, Cpu, type LucideIcon } from 'lucide-react'
import { Bot, Check, Laptop, Smartphone, X, Terminal, Server } from './icons'
import type { AgentState, DeviceState, Platform, Agent } from '../data/types'
import { useT } from '../lib/i18n'
import { useActivePage } from '../lib/active'
import { triggerHaptic } from '../lib/native'
import { BrandIcon, brandOfAgent, PLATFORM_BRAND, type Brand } from './brands'
import { BotAvatar } from './BotAvatar'
import { isQuietCatAgent } from './bot-avatars'
import { isImeEvent } from './ime'
import { useSheetDragToClose } from './sheetDrag'
export { useSheetDragToClose } from './sheetDrag'
export { BrandIcon, brandIcon, brandOfAgent, BRAND_NAME, PLATFORM_BRAND, type Brand } from './brands'
export { BotAvatar, BotCatIcon, BotAvatarPicker, useBotAvatarSpec } from './BotAvatar'
export { isQuietCatAgent, resolveBotAvatar, saveBotAvatar, suggestBotAvatar, toneHex, BOT_CAT_POSES, BOT_DOT_TONES, BOT_DOT_TONE_MAP, BOT_USER_POSE_IDS, type BotAvatarSpec, type BotCatPoseId, type BotDotToneId } from './bot-avatars'
export { createImeGuard, installGlobalImeTracker, isDirectImeEvent, isImeEvent, type ImeGuard, type ImeKeyboardEventLike, type ImeTargetLike } from './ime'
export { ContextMenu, computeContextMenuPosition, normalizeContextMenuItems, type ContextMenuAnchor, type ContextMenuEntry, type ContextMenuProps } from './ContextMenu'

const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')
export { cx }

/* ---------- Button ---------- */
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; size?: 'sm' | 'md' | 'lg'; block?: boolean; icon?: IconComponent }
export function Button({ variant = 'secondary', size = 'md', block, icon: Icon, className, children, ...rest }: BtnProps) {
  return (
    <button className={cx('btn', `btn-${variant}`, size !== 'md' && `btn-${size}`, block && 'btn-block', className)} {...rest}>
      {Icon && <Icon size={size === 'sm' ? 15 : 17} strokeWidth={1.9} aria-hidden />}
      {children}
    </button>
  )
}
export function IconButton({ icon: Icon, label, size = 19, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: LucideIcon; label: string; size?: number }) {
  return (
    <button className={cx('icon-btn', className)} aria-label={label} title={label} {...rest}>
      <Icon size={size} strokeWidth={1.75} aria-hidden />
    </button>
  )
}

/* ---------- Surfaces ---------- */
export function Card({ children, className, pad = true, flat, dashed, agent, attn, style, as: As = 'div', ...rest }: { children: ReactNode; className?: string; pad?: boolean; flat?: boolean; dashed?: boolean; agent?: boolean; attn?: boolean; style?: CSSProperties; as?: 'div' | 'section' | 'article' } & Record<string, unknown>) {
  return <As className={cx('card', pad && 'card-pad', flat && 'card-flat', dashed && 'card-dashed', agent && 'card-agent', attn && 'card-attn', className)} style={style} {...rest}>{children}</As>
}

export function Pill({ tone, children, icon: Icon, outline }: { tone?: 'accent' | 'ok' | 'warn' | 'danger' | 'agent' | 'info'; children: ReactNode; icon?: LucideIcon; outline?: boolean }) {
  return <span className={cx('pill', tone && `pill-${tone}`, outline && 'pill-outline')}>{Icon && <Icon size={12} strokeWidth={2} aria-hidden />}{children}</span>
}
export function Badge({ n, tone = 'count' }: { n: number; tone?: 'count' | 'alert' | 'plain' }) {
  if (!n) return null
  return <span className={cx('badge', tone === 'alert' && 'badge-alert', tone === 'count' && 'badge-count')}>{n > 9 ? '9+' : n}</span>
}
export const Kbd = ({ children, className }: { children: ReactNode; className?: string }) => <kbd className={cx('kbd', className)}>{children}</kbd>

/* ---------- Status (color + text always paired) ---------- */
export function Dot({ state }: { state: AgentState | DeviceState | 'ok' | 'warn' | 'danger' }) { return <span className={cx('dot', `dot-${state}`)} aria-hidden /> }
export function StatusLabel({ state, kind = 'agent' }: { state: AgentState | DeviceState; kind?: 'agent' | 'device' }) {
  const t = useT()
  return <span className="row gap-2" style={{ fontSize: 'var(--fs-sm)', color: 'var(--text-2)' }}><Dot state={state} />{t(`status.${kind}.${state}`)}</span>
}

/* ---------- Icons for platform / agent ---------- */
/** Icon component shape shared by lucide icons and brand marks (platform marks use the vendor logo, see ui/brands.tsx). */
export type IconComponent = (props: { size?: number | string; className?: string; strokeWidth?: number | string; 'aria-hidden'?: boolean | 'true' | 'false' }) => ReactNode
const brandMark = (brand: Brand): IconComponent => function PlatformMark({ size = 16, className }) {
  return <BrandIcon brand={brand} variant="mono" size={size} className={className} />
}
const PLATFORM_GENERIC: Record<Platform, LucideIcon> = { macos: Laptop, windows: Monitor, linux: Monitor, android: Smartphone, ios: Tablet, web: Cloud }
export const platformIcon: Record<Platform, IconComponent> = Object.fromEntries(
  (Object.keys(PLATFORM_GENERIC) as Platform[]).map((p) => [p, PLATFORM_BRAND[p] ? brandMark(PLATFORM_BRAND[p]!) : PLATFORM_GENERIC[p]]),
) as Record<Platform, IconComponent>
export function DeviceTile({ platform, size = 'md' }: { platform: Platform; size?: 'sm' | 'md' | 'lg' }) {
  const I = platformIcon[platform]; return <span className={cx('tile', `tile-${size}`)} aria-hidden><I size={size === 'sm' ? 15 : 19} strokeWidth={1.75} /></span>
}
export function AgentTile({ agent, size = 'md' }: { agent: Pick<Agent, 'kind'> & Partial<Pick<Agent, 'id' | 'name' | 'role' | 'model'>>; size?: 'sm' | 'md' | 'lg' }) {
  // Chief ("Anywhere") and platform Bots use the Quiet Cat Clan; vendor CLIs keep their vendor brand marks.
  const brand = brandOfAgent(agent)
  if (brand) return <span className={cx('tile', `tile-${size}`, 'tile-agent', 'tile-brand')} aria-hidden><BrandIcon brand={brand} size={brand === 'anywhere' ? (size === 'sm' ? 18 : size === 'lg' ? 26 : 22) : (size === 'sm' ? 15 : 19)} /></span>
  if (isQuietCatAgent(agent)) return <span className={cx('tile', `tile-${size}`, 'tile-agent', 'tile-brand')} aria-hidden><BotAvatar agent={agent} size={size === 'sm' ? 18 : size === 'lg' ? 26 : 21} /></span>
  const I = agent.kind === 'cli' ? Terminal : agent.kind === 'external' ? Cpu : agent.kind === 'server-bot' ? Server : Bot
  return <span className={cx('tile', `tile-${size}`, 'tile-agent')} aria-hidden><I size={size === 'sm' ? 15 : 19} strokeWidth={1.75} /></span>
}

/* ---------- Segmented / Switch / Check ---------- */
export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="seg" role="tablist" aria-label={label}>
      {options.map((o) => <button key={o.value} type="button" role="tab" aria-selected={o.value === value} onClick={() => onChange(o.value)}>{o.label}</button>)}
    </div>
  )
}
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" className="switch" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => { if (disabled) return; triggerHaptic('light'); onChange(!checked) }} />
}
export function Check_({ checked, onChange, label, className, priority }: {
  checked: boolean
  onChange: () => void
  label: string
  className?: string
  priority?: 'high' | 'medium' | 'low'
}) {
  return (
    <button
      type="button"
      className={cx('check', priority === 'high' && 'is-prio-high', priority === 'medium' && 'is-prio-medium', className)}
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={(e) => { e.stopPropagation(); triggerHaptic('light'); onChange() }}
    >
      {checked && <Check size={14} strokeWidth={3} aria-hidden />}
    </button>
  )
}

/* ---------- Progress / Skeleton / Empty ---------- */
export function Progress({ value, tone }: { value: number; tone?: 'ok' }) {
  return <div className={cx('progress', tone === 'ok' && 'progress-ok')} role="progressbar" aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.round(value * 100)}%` }} /></div>
}
export const Skeleton = ({ w = '100%', h = 14 }: { w?: number | string; h?: number }) => <div className="skeleton" style={{ width: w, height: h }} aria-hidden />
export function EmptyState({ icon: Icon, title, body, action }: { icon: LucideIcon; title: string; body?: string; action?: ReactNode }) {
  return <div className="empty"><span className="tile tile-accent"><Icon size={26} strokeWidth={1.6} aria-hidden /></span><h3>{title}</h3>{body && <p>{body}</p>}{action}</div>
}
export function SectionHeader({ title, sub, action }: { title: string; sub?: ReactNode; action?: ReactNode }) {
  return <div className="section-h"><div className="row gap-3 wrap" style={{ alignItems: 'baseline' }}><h3>{title}</h3>{sub && <span className="sub">{sub}</span>}</div>{action}</div>
}

/* ---------- Overlays ---------- */
function useIsPhoneViewport(): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 719px)').matches
      : false,
  )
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

const escStack: Array<() => void> = []
function useLockAndEsc(onClose: () => void, open: boolean) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return
    const handler = () => closeRef.current()
    escStack.push(handler)
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isImeEvent(e)) return
      if (escStack[escStack.length - 1] !== handler) return
      e.preventDefault()
      e.stopPropagation()
      handler()
    }
    document.addEventListener('keydown', k)
    return () => {
      document.removeEventListener('keydown', k)
      const idx = escStack.lastIndexOf(handler)
      if (idx >= 0) escStack.splice(idx, 1)
    }
  }, [open])
}
function isFocusableVisible(x: HTMLElement): boolean {
  if (x.hasAttribute('disabled') || x.hasAttribute('hidden') || x.getAttribute('aria-hidden') === 'true') return false
  if (x instanceof HTMLInputElement && x.type === 'hidden') return false
  if (x.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(x)
    if (cs.display === 'none' || cs.visibility === 'hidden') return false
  }
  return true
}
function useFocusTrap(ref: React.RefObject<HTMLElement | null>, open: boolean) {
  useEffect(() => {
    const el = ref.current; if (!open || !el) return
    const prev = document.activeElement as HTMLElement | null
    const focusables = () => Array.from(el.querySelectorAll<HTMLElement>('button, [href], input:not([type="hidden"]), textarea, select, [tabindex]:not([tabindex="-1"])')).filter(isFocusableVisible)
    ;(el.querySelector<HTMLElement>('[data-autofocus]') ?? focusables()[0] ?? el).focus()
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented) return
      const f = focusables()
      if (!f.length) { e.preventDefault(); el.focus(); return }
      const first = f[0]!, last = f[f.length - 1]!
      const active = document.activeElement as HTMLElement | null
      if (!active || !el.contains(active) || active === el) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      } else if (e.shiftKey && active === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    el.addEventListener('keydown', trap)
    return () => { el.removeEventListener('keydown', trap); prev?.focus?.() }
  }, [ref, open])
}

/** Desktop modal drag-by-header controller: smooth translate3d offset clamped inside the viewport, resets on close. */
function useModalDrag(enabled: boolean, modalRef: RefObject<HTMLDivElement | null>) {
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    origX: number
    origY: number
    minX: number
    maxX: number
    minY: number
    maxY: number
  } | null>(null)

  useEffect(() => {
    if (!enabled) {
      dragRef.current = null
      setDragging(false)
      setOffset({ x: 0, y: 0 })
    }
  }, [enabled])

  useEffect(() => {
    if (!dragging) return
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current
      if (!d || e.pointerId !== d.pointerId) return
      const nx = Math.min(d.maxX, Math.max(d.minX, d.origX + (e.clientX - d.startX)))
      const ny = Math.min(d.maxY, Math.max(d.minY, d.origY + (e.clientY - d.startY)))
      setOffset({ x: Math.round(nx), y: Math.round(ny) })
    }
    const onEnd = (e: PointerEvent) => {
      if (!dragRef.current || e.pointerId !== dragRef.current.pointerId) return
      dragRef.current = null
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
    }
  }, [dragging])

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || e.button !== 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, select, textarea, [role="button"], [contenteditable="true"]')) return
    const el = modalRef.current
    if (!el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const baseLeft = rect.left - offset.x
    const baseTop = rect.top - offset.y
    const minLeft = rect.width <= vw - 16 ? 8 : 120 - rect.width
    const maxLeft = rect.width <= vw - 16 ? vw - rect.width - 8 : vw - 120
    const minTop = 8
    const maxTop = Math.max(8, vh - 56)
    e.preventDefault()
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
      minX: minLeft - baseLeft,
      maxX: maxLeft - baseLeft,
      minY: minTop - baseTop,
      maxY: maxTop - baseTop,
    }
    setDragging(true)
  }

  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!enabled) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, select, textarea, [role="button"], [contenteditable="true"]')) return
    setOffset({ x: 0, y: 0 })
  }

  const moved = dragging || offset.x !== 0 || offset.y !== 0
  const modalDragStyle: CSSProperties | undefined = enabled && moved
    ? { transform: `translate3d(calc(-50% + ${offset.x}px), ${offset.y}px, 0)`, animation: 'none' }
    : undefined

  return {
    dragging,
    modalDragStyle,
    handleProps: enabled ? { onPointerDown, onDoubleClick } : undefined,
  }
}

/** Phone → bottom sheet; larger screens → centered draggable modal. */
export function Overlay({ open, onClose, title, headerActions, ariaLabel, children, wide, compact, phoneSheet = true, draggable = true, className, scrimClassName }: { open: boolean; onClose: () => void; title?: ReactNode; headerActions?: ReactNode; ariaLabel?: string; children: ReactNode; wide?: boolean; compact?: boolean; phoneSheet?: boolean; draggable?: boolean; className?: string; scrimClassName?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const t = useT()
  // A kept-alive page that is hidden must not keep its sheet on screen over the page now shown (portal → <body>).
  const pageActive = useActivePage()
  const shown = open && pageActive
  useLockAndEsc(onClose, shown)
  useFocusTrap(ref, shown)
  const isPhone = useIsPhoneViewport()
  const useSheet = phoneSheet && isPhone
  const canDragSheet = shown && useSheet && draggable
  const sheetDrag = useSheetDragToClose(canDragSheet, onClose)
  const canDragModal = shown && !useSheet && draggable && title !== undefined
  const modalDrag = useModalDrag(canDragModal, ref)
  if (!shown) return null
  const desktopBaseStyle: CSSProperties | undefined = !useSheet
    ? wide
      ? { width: 'min(760px, calc(100vw - 32px))' }
      : compact
        ? { width: 'min(420px, calc(100vw - 32px))' }
        : undefined
    : undefined
  const desktopStyle: CSSProperties | undefined = !useSheet
    ? (desktopBaseStyle || modalDrag.modalDragStyle ? { ...desktopBaseStyle, ...modalDrag.modalDragStyle } : undefined)
    : (canDragSheet ? sheetDrag.sheetStyle : undefined)
  return createPortal(
    <>
      <div className={cx('scrim', scrimClassName)} onClick={onClose} />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : ariaLabel} tabIndex={-1} className={cx(useSheet ? 'sheet' : 'modal', modalDrag.dragging && 'is-dragging', title === undefined && 'is-headless', className)} style={desktopStyle}>
        {useSheet && (
          <div className="sheet-handle-zone" {...(canDragSheet ? sheetDrag.handleProps : undefined)}>
            <div className="sheet-grip" />
            {title !== undefined && (
              <div className="sheet-head"><h3 className="grow clamp-1">{title}</h3>{headerActions}<IconButton icon={X} label={t('common.close')} onClick={onClose} /></div>
            )}
          </div>
        )}
        {!useSheet && title !== undefined && (
          <div className={cx('sheet-head', canDragModal && 'modal-head-drag')} data-draggable={canDragModal ? 'true' : undefined} {...modalDrag.handleProps}>
            <h3 className="grow clamp-1">{title}</h3>{headerActions}<IconButton icon={X} label={t('common.close')} onClick={onClose} />
          </div>
        )}
        <div className="sheet-body">{children}</div>
      </div>
    </>, document.body)
}

/** Confirm dialog for destructive actions: states the consequence in plain words. */
export function ConfirmDialog({ open, title, body, confirmLabel, cancelLabel, onConfirm, onClose, danger }: { open: boolean; title: string; body: string; confirmLabel: string; cancelLabel?: string; onConfirm: () => void; onClose: () => void; danger?: boolean }) {
  const t = useT()
  return (
    <Overlay open={open} onClose={onClose} title={title} compact>
      <p className="confirm-body">{body}</p>
      <div className="confirm-actions">
        <Button variant="ghost" onClick={onClose}>{cancelLabel ?? t('common.cancel')}</Button>
        <Button variant={danger ? 'danger' : 'primary'} data-autofocus onClick={() => { onConfirm(); onClose() }}>{confirmLabel}</Button>
      </div>
    </Overlay>
  )
}

/* ---------- Toasts ---------- */
export function Toasts({ items, onDismiss }: { items: { id: number; text: string; undo?: () => void; tone?: string; count?: number }[]; onDismiss: (id: number) => void }) {
  const t = useT()
  const el = (
    <div className="toasts" role="status" aria-live="polite" data-testid="toast-region">
      {items.map((x) => (
        <div
          key={x.id}
          data-testid="toast-item"
          data-count={String(x.count ?? 1)}
          className={cx('toast', x.tone === 'ok' && 'toast-ok', x.tone === 'danger' && 'toast-danger', x.undo && 'has-action')}
        >
          <span className="grow">{x.text}</span>
          {x.count && x.count > 1 && <span className="toast-count" aria-label={`×${x.count}`}>×{x.count}</span>}
          {x.undo && <button type="button" onClick={() => { x.undo!(); onDismiss(x.id) }}>{t('common.undo')}</button>}
        </div>
      ))}
    </div>
  )
  return typeof document !== 'undefined' && document.body ? createPortal(el, document.body) : el
}
export * from './QrCode'
export * from './ScanCode'
export * from './SecretInput'
export * from './useLongPress'
export {
  AutoGrowTextarea,
  DateField,
  SelectField,
  TimeField,
  type AutoGrowTextareaProps,
  type DateFieldProps,
  type SelectFieldProps,
  type SelectOption,
  type TimeFieldProps,
} from './Pickers'
