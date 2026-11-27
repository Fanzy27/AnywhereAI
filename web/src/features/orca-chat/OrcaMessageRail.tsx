/**
 * Right-edge conversation turn navigator adapted from Orca's NativeChatMessageRail (stablyai/orca, MIT).
 * Shows compact ticks along the right margin for long desktop conversations (>= 3 prompts); hovering previews
 * the user prompt and clicking smoothly jumps the viewport to that prompt. Hidden on mobile/narrow viewports.
 */
import { memo, useMemo, useState } from 'react'
import { cx } from '../../ui'

export interface RailTurnItem {
  id: string
  groupIndex: number
  label: string
  turnNumber: number
  status?: 'running' | 'error' | 'done'
}

const MAX_TICKS = 22

export const OrcaMessageRail = memo(function OrcaMessageRail({
  items,
  activeId,
  awake,
  onSelect,
}: {
  items: readonly RailTurnItem[]
  activeId: string | null
  awake: boolean
  onSelect: (item: RailTurnItem) => void
}) {
  const [hoverId, setHoverId] = useState<string | null>(null)

  const visibleItems = useMemo(() => {
    if (items.length <= MAX_TICKS) return items
    // Evenly subsample ticks while always preserving first, last, and active tick
    const out: RailTurnItem[] = []
    const step = (items.length - 1) / (MAX_TICKS - 1)
    const picked = new Set<number>()
    for (let i = 0; i < MAX_TICKS; i++) picked.add(Math.round(i * step))
    const activeIdx = activeId ? items.findIndex((it) => it.id === activeId) : -1
    if (activeIdx >= 0) picked.add(activeIdx)
    for (const idx of [...picked].sort((a, b) => a - b)) out.push(items[idx]!)
    return out
  }, [items, activeId])

  if (visibleItems.length < 2) return null

  return (
    <nav
      className="orca-rail"
      data-awake={awake ? 'true' : 'false'}
      aria-label="Conversation turns"
      onMouseLeave={() => setHoverId(null)}
    >
      {visibleItems.map((item) => {
        const isActive = item.id === activeId
        const isHovered = item.id === hoverId
        return (
          <button
            key={item.id}
            type="button"
            className={cx(
              'orca-rail-tick',
              isActive && 'is-active',
              item.status === 'running' && 'is-running',
              item.status === 'error' && 'is-error',
            )}
            aria-label={`#${item.turnNumber}: ${item.label}`}
            aria-current={isActive ? 'location' : undefined}
            onMouseEnter={() => setHoverId(item.id)}
            onFocus={() => setHoverId(item.id)}
            onBlur={() => setHoverId((cur) => (cur === item.id ? null : cur))}
            onClick={() => onSelect(item)}
          >
            <span className="orca-rail-bar" aria-hidden />
            {isHovered && (
              <div className="orca-rail-preview" role="tooltip">
                <div className="orca-rail-preview-head">
                  <span>#{item.turnNumber}</span>
                  <span>{item.groupIndex + 1}</span>
                </div>
                <p className="orca-rail-preview-text">{item.label}</p>
              </div>
            )}
          </button>
        )
      })}
    </nav>
  )
})
