/**
 * Native Orca-style disclosure row for tools, thoughts, plans, hub events, and sub-agents.
 * Always keeps the semantic colored icon pill visible on the left (never clipped or swapped out when expanded)
 * and renders a smooth rotating right-edge Lucide chevron so every work step reads like a clean Orca card row.
 * Preserves `[data-disclosure-header]` and keyboard accessibility for all automated QA suites.
 */
import { memo, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { ChevronRight } from '../../ui/icons'
import { TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from '../../ui'

export interface OrcaDisclosureRowProps {
  icon: ReactNode
  title: string
  open: boolean
  expandable: boolean
  onToggle: () => void
  running?: boolean
  keepContentWhenOpen?: boolean
  collapsedContent?: ReactNode
  className?: string
  anchorKey?: string
  groupIndex?: number
  children?: ReactNode
}

export const OrcaDisclosureRow = memo(function OrcaDisclosureRow({
  icon,
  title,
  open,
  expandable,
  onToggle,
  running = false,
  keepContentWhenOpen = false,
  collapsedContent,
  className,
  anchorKey,
  groupIndex,
  children,
}: OrcaDisclosureRowProps) {
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!expandable) return
    if (e.target !== e.currentTarget) {
      const el = e.target as HTMLElement | null
      if (el?.closest('button, a, input, textarea, select')) return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onToggle()
    }
  }

  const onHeaderClick = () => {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    if (sel && !sel.isCollapsed && sel.toString().length > 0) return
    onToggle()
  }

  return (
    <div
      className={cx('orca-row', className)}
      data-open={open || undefined}
      data-orca-key={anchorKey}
      data-orca-gidx={groupIndex}
    >
      <div
        className={cx('orca-row-head', expandable && 'is-expandable', running && 'is-running')}
        data-disclosure-header=""
        role={expandable ? 'button' : undefined}
        tabIndex={expandable ? 0 : undefined}
        aria-expanded={expandable ? open : undefined}
        onClick={expandable ? onHeaderClick : undefined}
        onKeyDown={onKeyDown}
      >
        <span className="orca-row-leading">{icon}</span>
        <span className="orca-row-main">
          <TextShimmer active={running} className="orca-row-title">
            {title}
          </TextShimmer>
          {(keepContentWhenOpen || !open) && collapsedContent}
        </span>
        {expandable && (
          <ChevronRight
            size={14}
            className={cx('orca-row-chev', open && 'is-open')}
            aria-hidden
          />
        )}
      </div>
      {open && children}
    </div>
  )
})
