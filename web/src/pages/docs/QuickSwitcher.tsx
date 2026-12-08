import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Pin } from 'lucide-react'
import { AiMark, Plus, Search } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { createImeGuard, cx } from '../../ui'
import { isoAgo, typeIcon } from './parts'
import { scoreQuickSwitchDoc, type QuickSwitchItem } from './docsWorkspaceState'

export function QuickSwitcher({
  open,
  items,
  onOpenDoc,
  onCreateDoc,
  onClose,
}: {
  open: boolean
  items: QuickSwitchItem[]
  onOpenDoc: (path: string) => void
  onCreateDoc?: (title: string) => void
  onClose: () => void
}) {
  const t = useT()
  const lang = useLang()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const imeGuardRef = useRef(createImeGuard())

  useEffect(() => {
    if (!open) return
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    imeGuardRef.current.reset()
    setQuery('')
    setActiveIdx(0)
    const id = window.requestAnimationFrame(() => inputRef.current?.focus())
    const onHashChange = () => onClose()
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.cancelAnimationFrame(id)
      window.removeEventListener('hashchange', onHashChange)
      prevFocusRef.current?.focus?.()
    }
  }, [open, onClose])

  const ranked = useMemo(() => {
    const scored: { item: QuickSwitchItem; score: number }[] = []
    for (const item of items) {
      const s = scoreQuickSwitchDoc(item, query)
      if (s !== null) scored.push({ item, score: s })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, 14).map((x) => x.item)
  }, [items, query])

  const trimmed = query.trim()
  const exactExists = trimmed !== '' && items.some((x) => x.title.toLowerCase() === trimmed.toLowerCase())
  const showCreate = Boolean(onCreateDoc && trimmed && !exactExists)
  const totalCount = ranked.length + (showCreate ? 1 : 0)

  useEffect(() => {
    setActiveIdx(0)
  }, [query])

  useEffect(() => {
    if (!open || totalCount === 0) return
    optionRefs.current[activeIdx]?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIdx, totalCount])

  if (!open) return null

  const choose = (idx: number) => {
    if (idx >= 0 && idx < ranked.length) {
      onClose()
      onOpenDoc(ranked[idx]!.path)
      return
    }
    if (showCreate && idx === ranked.length && onCreateDoc) {
      onClose()
      onCreateDoc(trimmed)
    }
  }

  return createPortal(
    <div
      className="docs-qs-scrim"
      role="presentation"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        className="docs-qs-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('docs.qs.title')}
        data-testid="docs-quick-switcher"
      >
        <div className="docs-qs-input-row">
          <Search size={16} aria-hidden />
          <input
            ref={inputRef}
            type="text"
            className="docs-qs-input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={totalCount > 0 ? `${listId}-opt-${activeIdx}` : undefined}
            value={query}
            placeholder={t('docs.qs.ph')}
            aria-label={t('docs.qs.title')}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={(e) => imeGuardRef.current.onCompositionStart(e.currentTarget)}
            onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
            onKeyDown={(e) => {
              if (imeGuardRef.current.shouldIgnore(e)) return
              if (e.key === 'Escape') { e.preventDefault(); onClose(); return }
              if (e.key === 'ArrowDown' && totalCount > 0) {
                e.preventDefault()
                setActiveIdx((i) => (i + 1) % totalCount)
                return
              }
              if (e.key === 'ArrowUp' && totalCount > 0) {
                e.preventDefault()
                setActiveIdx((i) => (i - 1 + totalCount) % totalCount)
                return
              }
              if (e.key === 'Enter' && totalCount > 0) {
                e.preventDefault()
                choose(activeIdx)
              }
            }}
          />
          <kbd className="docs-qs-kbd">ESC</kbd>
        </div>

        <div id={listId} className="docs-qs-list" role="listbox" aria-label={t('docs.qs.title')}>
          {ranked.map((item, idx) => {
            const Ic = typeIcon(item.type)
            const active = idx === activeIdx
            return (
              <button
                key={item.path}
                id={`${listId}-opt-${idx}`}
                ref={(el) => { optionRefs.current[idx] = el }}
                type="button"
                role="option"
                aria-selected={active}
                className={cx('docs-qs-item', active && 'is-active')}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => choose(idx)}
              >
                <span className="docs-qs-ic"><Ic size={14} aria-hidden /></span>
                <span className="docs-qs-copy">
                  <span className="docs-qs-title clamp-1">
                    {item.title}
                    {item.pinned && <Pin size={11} className="docs-qs-pin" aria-hidden />}
                  </span>
                  <span className="docs-qs-path clamp-1">{item.crumb || item.path}</span>
                </span>
                <span className="docs-qs-meta">
                  {item.byAgent && <AiMark size={11} className="docs-qs-agent" aria-hidden />}
                  <span>{relTime(isoAgo(item.ago), lang)}</span>
                </span>
              </button>
            )
          })}

          {showCreate && (
            <button
              id={`${listId}-opt-${ranked.length}`}
              ref={(el) => { optionRefs.current[ranked.length] = el }}
              type="button"
              role="option"
              aria-selected={activeIdx === ranked.length}
              className={cx('docs-qs-item is-create', activeIdx === ranked.length && 'is-active')}
              onMouseEnter={() => setActiveIdx(ranked.length)}
              onClick={() => choose(ranked.length)}
            >
              <span className="docs-qs-ic"><Plus size={14} aria-hidden /></span>
              <span className="docs-qs-copy">
                <span className="docs-qs-title clamp-1">{t('docs.qs.createNew', { title: trimmed })}</span>
              </span>
            </button>
          )}

          {totalCount === 0 && (
            <div className="docs-qs-empty">{t('docs.qs.empty')}</div>
          )}
        </div>

        <div className="docs-qs-foot">
          <span>{t('docs.qs.hintNav')}</span>
          <span>{t('docs.qs.hintMatch')}</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
