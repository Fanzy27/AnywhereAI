/**
 * Frosted glass Jump-to-Latest pill adapted from Orca's NativeChatJumpToLatest.
 * Keeps focus in the composer (`preventDefault` on mousedown) and stays mounted for smooth transitions.
 */
import { memo, type MouseEvent } from 'react'
import { ArrowDown } from 'lucide-react'
import { useT } from '../../lib/i18n'

function keepFocus(e: MouseEvent<HTMLButtonElement>): void {
  e.preventDefault()
}

export const OrcaJumpToLatest = memo(function OrcaJumpToLatest({
  visible,
  unreadCount,
  onJump,
}: {
  visible: boolean
  unreadCount: number
  onJump: () => void
}) {
  const t = useT()
  const label = unreadCount > 0 ? t('cx.jump.new', { n: unreadCount }) : t('cx.jump')
  return (
    <button
      type="button"
      className="cx-jump orca-jump-btn"
      data-shown={visible ? 'true' : 'false'}
      aria-label={label}
      aria-hidden={!visible || undefined}
      tabIndex={visible ? 0 : -1}
      onMouseDown={keepFocus}
      onClick={onJump}
    >
      <ArrowDown size={14} aria-hidden />
      <span>{t('cx.jump')}</span>
      {unreadCount > 0 && <span className="orca-jump-badge">{unreadCount > 99 ? '99+' : unreadCount}</span>}
    </button>
  )
})
