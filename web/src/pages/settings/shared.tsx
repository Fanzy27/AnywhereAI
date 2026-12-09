import { useEffect, useId, useState, type ReactNode } from 'react'
import { Check, ChevronDown } from '../../ui/icons'
import { Button, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useSaved } from './prefs'

/** Inline "saved" tick shown next to a control for ~1.6s after a change (no toast per change). */
export function Saved({ id }: { id: string }) {
  const on = useSaved(id)
  const t = useT()
  return (
    <span className={cx('settings-saved', on && 'is-on')} role="status">
      {on && <><Check size={14} strokeWidth={2.5} aria-hidden /><span>{t('settings.saved')}</span></>}
    </span>
  )
}

/** One setting: label + hint on the left, control on the right (stacks when the container is narrow). */
export function Row({ label, hint, savedId, children, htmlFor }: { label: ReactNode; hint?: ReactNode; savedId?: string; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <div className="settings-row-label">{htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}{savedId && <Saved id={savedId} />}</div>
        {hint && <div className="settings-hint">{hint}</div>}
      </div>
      <div className="settings-row-ctl">{children}</div>
    </div>
  )
}

/** Native radio group styled like a segmented control. Keyboard: Tab into the group, arrow keys move (native behaviour). */
export function RadioGroup<T extends string>({ name, label, value, options, onChange, disabledValues = [] }: {
  name: string; label: string; value: T; onChange: (v: T) => void
  options: { value: T; label: ReactNode; aria?: string }[]; disabledValues?: T[]
}) {
  return (
    <div className="settings-rg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <label key={o.value} className={cx(disabledValues.includes(o.value) && 'is-disabled')}>
          <input type="radio" name={name} value={o.value} checked={value === o.value} disabled={disabledValues.includes(o.value)} aria-label={o.aria} onChange={() => onChange(o.value)} />
          <span>{o.label}</span>
        </label>
      ))}
    </div>
  )
}

/** Progressive disclosure: advanced items hidden by default (Hick). */
export function Advanced({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <div className="settings-adv">
      <button type="button" className="settings-adv-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <ChevronDown size={16} strokeWidth={1.9} aria-hidden className={cx(open && 'is-open')} />{title}
      </button>
      {open && <div id={id} className="settings-adv-body">{children}</div>}
    </div>
  )
}

/** Visual-only fake 21×21 QR pattern (pure CSS grid, deterministic). */
const QR = (() => {
  const n = 21; const cells: boolean[] = []
  let seed = 7
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const finder = (x: number, y: number) => {
    for (const [ox, oy] of [[0, 0], [14, 0], [0, 14]]) {
      const dx = x - ox, dy = y - oy
      if (dx >= 0 && dx < 7 && dy >= 0 && dy < 7) {
        const edge = dx === 0 || dx === 6 || dy === 0 || dy === 6
        const core = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4
        return edge || core
      }
      if (dx >= -1 && dx <= 7 && dy >= -1 && dy <= 7) return false
    }
    return null
  }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const f = finder(x, y); cells.push(f === null ? rnd() > 0.52 : f) }
  return cells
})()

export function FakeQR({ label, expired }: { label: string; expired?: boolean }) {
  return (
    <div className={cx('settings-qr', expired && 'is-expired')} role="img" aria-label={label}>
      {QR.map((on, i) => <i key={i} className={on ? 'on' : undefined} />)}
    </div>
  )
}

/** 5-minute pairing countdown. */
export function usePairCountdown(active: boolean, seconds = 300) {
  const [left, setLeft] = useState(seconds)
  useEffect(() => {
    if (!active) return
    setLeft(seconds)
    const id = window.setInterval(() => setLeft((l) => (l > 0 ? l - 1 : 0)), 1000)
    return () => window.clearInterval(id)
  }, [active, seconds])
  const mmss = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
  return { left, mmss, reset: () => setLeft(seconds) }
}

export function PairPanel({ prefix }: { prefix: 'settings.pair' | 'onboarding.pair' }) {
  const t = useT()
  const { left, mmss, reset } = usePairCountdown(true)
  const expired = left === 0
  return (
    <div className="settings-pair">
      <FakeQR label={t('settings.pair.qrLabel')} expired={expired} />
      <div className="stack gap-2 settings-pair-text">
        <p>{t(`${prefix}.instruction`)}</p>
        {expired
          ? <div className="stack gap-2"><span className="settings-expired">{t('settings.pair.expired')}</span><Button size="sm" onClick={reset}>{t('settings.pair.regen')}</Button></div>
          : <span className="faint" role="timer" aria-label={t('settings.pair.timerLabel', { time: mmss })}>{t('settings.pair.expires', { time: mmss })}</span>}
      </div>
    </div>
  )
}
