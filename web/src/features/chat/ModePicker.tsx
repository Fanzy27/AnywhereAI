/**
 * Unified native permission & mode picker for the chat composer toolbar.
 * Replaces the old hardcoded 3-way PermissionControl + duplicate Plan Mode toggle + raw <select>
 * with one clean popover anchored above the composer, styled to match WorkspaceControl & ModelPopover.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Eye, LayoutList, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { AgentModeDecl } from '../../lib/api/protocol'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { modeToneOf, resolveModeDesc, resolveModeLabel, type ModeTone } from './modeControl'

/** "Show native mode names" toggle: persisted per browser so the trigger can display e.g. `bypassPermissions` verbatim. */
const NATIVE_NAMES_KEY = 'anywhereai.chat.nativeModeNames'
function readNativeNames(): boolean {
  try { return globalThis.localStorage?.getItem(NATIVE_NAMES_KEY) === '1' } catch { return false }
}

export function ModeIcon({ tone, size = 14 }: { tone: ModeTone; size?: number }) {
  switch (tone) {
    case 'plan':
      return <LayoutList size={size} strokeWidth={1.8} className="cx-mode-ic is-plan" aria-hidden />
    case 'danger':
      return <ShieldAlert size={size} strokeWidth={1.8} className="cx-mode-ic is-danger" aria-hidden />
    case 'readonly':
      return <Eye size={size} strokeWidth={1.8} className="cx-mode-ic is-readonly" aria-hidden />
    default:
      return <ShieldCheck size={size} strokeWidth={1.8} className="cx-mode-ic" aria-hidden />
  }
}

export function ModePicker({
  modes,
  activeModeId,
  disabled,
  onSelect,
}: {
  modes: readonly AgentModeDecl[]
  activeModeId?: string
  disabled?: boolean
  onSelect: (modeId: string) => void
}) {
  const t = useT()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [menuShift, setMenuShift] = useState(0)
  const [nativeNames, setNativeNames] = useState(readNativeNames)
  const toggleNativeNames = () => {
    const next = !nativeNames
    setNativeNames(next)
    try { globalThis.localStorage?.setItem(NATIVE_NAMES_KEY, next ? '1' : '0') } catch { /* private mode: in-memory only */ }
  }

  const close = useCallback((focus = false) => {
    setOpen(false)
    if (focus) triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close(true)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, close])

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  // Clamp right-anchored popover inside narrow viewports so it never clips off the left edge.
  useLayoutEffect(() => {
    if (!open) { setMenuShift(0); return }
    const clamp = () => {
      const root = rootRef.current
      const menu = menuRef.current
      if (!root || !menu) return
      const rootRect = root.getBoundingClientRect()
      const menuW = menu.offsetWidth || 240
      const naturalLeft = rootRect.right - menuW
      const overflowLeft = Math.max(0, 12 - naturalLeft)
      const maxShift = Math.max(0, window.innerWidth - 12 - rootRect.right)
      setMenuShift(Math.round(Math.min(overflowLeft, maxShift)))
    }
    clamp()
    window.addEventListener('resize', clamp)
    return () => window.removeEventListener('resize', clamp)
  }, [open, modes.length])

  const activeMode = modes.find((m) => m.id === activeModeId) ?? modes[0]
  const effectiveId = activeMode?.id ?? activeModeId
  const tone = modeToneOf(effectiveId)
  const friendlyLabel = activeMode ? resolveModeLabel(activeMode, t) : t('cx.pref.mode')
  // The native id is the truth the CLI runs with; the friendly label is only a translation of it.
  const activeLabel = nativeNames && effectiveId ? effectiveId : friendlyLabel
  const activeDesc = activeMode ? resolveModeDesc(activeMode, t) : undefined
  const isPlan = tone === 'plan'

  return (
    <div className="cx-mode-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={cx(
          'cx-mode-trigger cx-mode-badge',
          open && 'is-open',
          isPlan && 'is-plan is-active',
          tone === 'danger' && 'is-danger',
        )}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`${t('cx.pref.mode')}: ${friendlyLabel}${effectiveId ? ` (${effectiveId})` : ''}`}
        title={[friendlyLabel, effectiveId ? t('cx.mode.nativeId', { mode: effectiveId }) : undefined, activeDesc].filter(Boolean).join(' — ')}
        data-mode={effectiveId}
        data-plan-mode={isPlan ? 'true' : undefined}
        onClick={() => {
          if (disabled) return
          setOpen((v) => !v)
        }}
      >
        <ModeIcon tone={tone} size={13.5} />
        <span className="cx-mode-trigger-label">{activeLabel}</span>
        {!disabled && (
          <ChevronDown
            size={12}
            strokeWidth={1.85}
            className={cx('cx-mode-trigger-chev', open && 'is-open')}
            aria-hidden
          />
        )}
      </button>

      {open && (
        <div
          ref={menuRef}
          className="cx-mode-menu"
          style={menuShift > 0 ? { right: `${-menuShift}px` } : undefined}
          role="listbox"
          aria-label={t('cx.pref.mode')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              const items = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-mode-opt]:not(:disabled)') ?? [])]
              if (!items.length) return
              const idx = items.indexOf(document.activeElement as HTMLButtonElement)
              const next = idx < 0
                ? (e.key === 'ArrowDown' ? 0 : items.length - 1)
                : (idx + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
              items[next]?.focus()
            }
          }}
        >
          {modes.map((m) => {
            const selected = m.id === effectiveId
            const itemTone = modeToneOf(m.id)
            const label = resolveModeLabel(m, t)
            const desc = resolveModeDesc(m, t)
            return (
              <button
                key={m.id}
                type="button"
                role="option"
                data-mode-opt={m.id}
                aria-selected={selected}
                className={cx('cx-mode-opt', selected && 'is-selected', itemTone === 'danger' && 'is-danger')}
                onClick={() => {
                  close(true)
                  if (m.id !== effectiveId) onSelect(m.id)
                }}
              >
                <ModeIcon tone={itemTone} size={15} />
                <span className="cx-mode-opt-copy">
                  <span className="cx-mode-opt-label">{label}{label !== m.id && <code className="cx-mode-opt-native">{m.id}</code>}</span>
                  {desc && <span className="cx-mode-opt-desc">{desc}</span>}
                </span>
                {selected && <Check size={15} strokeWidth={2} className="cx-mode-opt-check" aria-hidden />}
              </button>
            )
          })}
          <button type="button" className="cx-mode-native-toggle" aria-pressed={nativeNames} onClick={toggleNativeNames}>
            {nativeNames ? t('cx.mode.showFriendly') : t('cx.mode.showNative')}
          </button>
        </div>
      )}
    </div>
  )
}
