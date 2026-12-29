import { useState, type ReactNode } from 'react'
import { ExternalLink, FileDiff, ShieldAlert, Undo2, Cpu, Quote } from 'lucide-react'
import { Check, ChevronDown, PenLine } from '../ui/icons'
import type { InboxItem } from '../data/types'
import { useStore } from '../lib/store'
import { useLang, useT } from '../lib/i18n'
import { relTime } from '../lib/format'
import { useBreakpoint } from '../lib/router'
import { AgentTile, Button, Card, Check_, Dot, Kbd, cx } from '../ui'

/**
 * The one component for "an agent wants something from you".
 * Anatomy (DESIGN.md §4): headline → why → impact (3 lines) → [primary] [secondary] [more] → folded evidence.
 * Progressive disclosure: plan / source quote / token estimate are folded by default.
 * De-noise (DESIGN.md §5.1): border only (no shadow, no coloured side bars); meta line is plain text;
 * "blocking" is a status dot + word; only the external-send flag keeps a tinted label. Diff/impact are one consistent grey.
 * `emphasis={false}` renders the primary action as a neutral button — lists use it so only the focused card carries the accent fill.
 */
export function ProposalCard({ item, compact, focused, onOpen, emphasis = true, selection, extraAction }: {
  item: InboxItem
  compact?: boolean
  focused?: boolean
  onOpen?: () => void
  emphasis?: boolean
  selection?: { eligible: boolean; checked: boolean; onToggle: () => void }
  extraAction?: ReactNode
}) {
  const { approve, reject, snooze, answer, agents } = useStore()
  const t = useT(); const lang = useLang()
  const [open, setOpen] = useState(false)
  const agent = agents.find((a) => a.id === item.agentId)
  const blocking = item.urgency === 'blocking'
  const isQuestion = item.kind === 'question'
  const isConflict = item.kind === 'conflict'
  // Phone: the Agent mark moves into the meta line and the actions stay on one row (icons only where they help).
  const phone = useBreakpoint() === 'phone'
  const primary = isConflict ? t('inbox.resolve') : item.external ? t('inbox.reviewDraft') : t('inbox.approve')

  return (
    <Card as="article" className={cx('pc', focused && 'pc-focused')} aria-label={item.title}>
      <div className="row gap-3" style={{ alignItems: 'flex-start' }}>
        {selection?.eligible && (
          <span className="inbox-sel-hit" onClick={(e) => e.stopPropagation()}>
            <Check_
              checked={selection.checked}
              onChange={selection.onToggle}
              label={t('inbox.batch.selectItem', { title: item.title })}
            />
          </span>
        )}
        {agent && !phone && <AgentTile agent={agent} size="sm" />}
        <div className="grow stack gap-2">
          <div className="pc-meta">
            {agent && phone && <span className="pc-tile"><AgentTile agent={agent} size="sm" /></span>}
            <span className="agent-mark">{agent?.name ?? t('common.agent')}</span>
            <span>· {t(`inbox.kind.${item.kind}`)}</span>
            {blocking && <span className="pc-flag"><Dot state="warn" />{t('inbox.blocking')}</span>}
            {item.external && <span className="pc-ext-flag"><ShieldAlert size={12} aria-hidden />{t('inbox.external')}</span>}
            <span className="pc-time">{relTime(item.createdAt, lang)}</span>
          </div>
          <h3 style={{ fontSize: 'var(--fs-lg)', lineHeight: 1.35 }}>{item.title}</h3>
          <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{item.why}</p>

          {!compact && (
            <ul className="pc-impact" aria-label={t('inbox.impact')}>
              {item.impact.slice(0, 3).map((x, i) => <li key={i}>{x}</li>)}
            </ul>
          )}

          {item.diff && (
            <div className="pc-diff" aria-label={t('inbox.diff')}>
              <div className="pc-diff-h"><FileDiff size={13} aria-hidden /> {item.diff.doc}</div>
              {item.diff.before && <div className="pc-del">− {item.diff.before}</div>}
              <div className="pc-add">+ {item.diff.after}</div>
            </div>
          )}

          {isQuestion && item.options && (
            <div className="row gap-2 wrap" role="group" aria-label={t('inbox.chooseOne')}>
              {item.options.map((o, i) => <Button key={o} variant={i === 0 && emphasis ? 'primary' : i === 0 ? 'secondary' : 'ghost'} size="sm" onClick={() => answer(item.id, o)}>{o}</Button>)}
            </div>
          )}

          {open && (
            <div className="pc-more stack gap-3">
              {item.plan && (<div><div className="eyebrow">{t('inbox.plan')}</div><ol className="pc-plan">{item.plan.map((p, i) => <li key={i}>{p}</li>)}</ol></div>)}
              {item.source.quote && (<div><div className="eyebrow">{t('inbox.source')}</div><div className="pc-quote"><Quote size={13} aria-hidden /><span>“{item.source.quote}”<span className="faint"> — {item.source.source}</span></span></div></div>)}
              {item.tokenEstimate && <div className="row gap-2 faint" style={{ fontSize: 'var(--fs-sm)' }}><Cpu size={14} aria-hidden />{item.tokenEstimate}</div>}
              <div className="row gap-2 faint" style={{ fontSize: 'var(--fs-sm)' }}><Undo2 size={14} aria-hidden />{item.reversible ? t('inbox.reversible') : t('inbox.irreversible')}</div>
            </div>
          )}

          {!isQuestion && (
            <div className={cx('pc-actions row gap-2', !phone && 'wrap')}>
              <Button variant={emphasis ? 'primary' : 'secondary'} size="sm" icon={phone ? Check : undefined} onClick={() => ((isConflict || item.external) && onOpen ? onOpen() : approve(item.id))} data-primary>
                {primary} {focused && <Kbd>A</Kbd>}
              </Button>
              {!isConflict && <Button variant="ghost" size="sm" icon={PenLine} onClick={onOpen}>{t('inbox.editThenApprove')}</Button>}
              <Button variant="ghost" size="sm" onClick={() => snooze(item.id)}>{t('inbox.later')}</Button>
              <Button variant="ghost" size="sm" className="pc-reject" onClick={() => reject(item.id)}>{t('inbox.reject')} {focused && <Kbd>⌫</Kbd>}</Button>
              {extraAction}
              <button className={cx('pc-toggle', phone && 'is-icon')} onClick={() => setOpen(!open)} aria-expanded={open} aria-label={open ? t('inbox.less') : t('inbox.details')}>
                {!phone && (open ? t('inbox.less') : t('inbox.details'))} <ChevronDown size={phone ? 18 : 14} strokeWidth={phone ? 2 : undefined} style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform var(--t-micro)' }} aria-hidden />
              </button>
            </div>
          )}
          {isQuestion && (
            <div className="pc-actions row gap-2 wrap"><Button variant="ghost" size="sm" onClick={() => snooze(item.id)}>{t('inbox.later')}</Button>
              {extraAction}
              <button className="pc-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? t('inbox.less') : t('inbox.details')} <ChevronDown size={14} aria-hidden /></button></div>
          )}
        </div>
      </div>
    </Card>
  )
}

export { ExternalLink }
