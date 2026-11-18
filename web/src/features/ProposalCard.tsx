import { useState } from 'react'
import { ChevronDown, ExternalLink, FileDiff, Pencil, ShieldAlert, Undo2, Cpu, Quote } from 'lucide-react'
import type { InboxItem } from '../data/types'
import { useStore } from '../lib/store'
import { useLang, useT } from '../lib/i18n'
import { relTime } from '../lib/format'
import { AgentTile, Button, Card, Dot, Kbd, Pill, cx } from '../ui'

/**
 * The one component for "an agent wants something from you".
 * Anatomy (DESIGN.md §4): headline → why → impact (3 lines) → [primary] [secondary] [more] → folded evidence.
 * Progressive disclosure: plan / source quote / token estimate are folded by default.
 * De-noise (DESIGN.md §5.1): border only (no shadow, no coloured side bars); meta line is plain text;
 * "blocking" is a status dot + word; only the external-send flag keeps a tinted label. Diff/impact are one consistent grey.
 * `emphasis={false}` renders the primary action as a neutral button — lists use it so only the focused card carries the accent fill.
 */
export function ProposalCard({ item, compact, focused, onOpen, emphasis = true }: { item: InboxItem; compact?: boolean; focused?: boolean; onOpen?: () => void; emphasis?: boolean }) {
  const { approve, reject, snooze, answer, agents } = useStore()
  const t = useT(); const lang = useLang()
  const [open, setOpen] = useState(false)
  const agent = agents.find((a) => a.id === item.agentId)
  const blocking = item.urgency === 'blocking'
  const isQuestion = item.kind === 'question'
  const isConflict = item.kind === 'conflict'
  const primary = isConflict ? t('inbox.resolve') : item.external ? t('inbox.reviewDraft') : t('inbox.approve')

  return (
    <Card as="article" className={cx('pc', focused && 'pc-focused')} aria-label={item.title}>
      <div className="row gap-3" style={{ alignItems: 'flex-start' }}>
        {agent && <AgentTile agent={agent} size="sm" />}
        <div className="grow stack gap-2">
          <div className="pc-meta">
            <span className="agent-mark">{agent?.name ?? t('common.agent')}</span>
            <span>· {t(`inbox.kind.${item.kind}`)}</span>
            {blocking && <span className="pc-flag"><Dot state="warn" />{t('inbox.blocking')}</span>}
            {item.external && <Pill tone="danger" icon={ShieldAlert}>{t('inbox.external')}</Pill>}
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
            <div className="pc-actions row gap-2 wrap">
              <Button variant={emphasis ? 'primary' : 'secondary'} size="sm" onClick={() => ((isConflict || item.external) && onOpen ? onOpen() : approve(item.id))} data-primary>
                {primary} {focused && <Kbd>A</Kbd>}
              </Button>
              {!isConflict && <Button variant="ghost" size="sm" icon={Pencil} onClick={onOpen}>{t('inbox.editThenApprove')}</Button>}
              <Button variant="ghost" size="sm" onClick={() => snooze(item.id)}>{t('inbox.later')}</Button>
              <Button variant="ghost" size="sm" onClick={() => reject(item.id)}>{t('inbox.reject')} {focused && <Kbd>X</Kbd>}</Button>
              <button className="pc-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
                {open ? t('inbox.less') : t('inbox.details')} <ChevronDown size={14} style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform var(--t-micro)' }} aria-hidden />
              </button>
            </div>
          )}
          {isQuestion && (
            <div className="row gap-2"><Button variant="ghost" size="sm" onClick={() => snooze(item.id)}>{t('inbox.later')}</Button>
              <button className="pc-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? t('inbox.less') : t('inbox.details')} <ChevronDown size={14} aria-hidden /></button></div>
          )}
        </div>
      </div>
    </Card>
  )
}

export { ExternalLink }
