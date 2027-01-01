import { useState, type CSSProperties } from 'react'
import { ChevronDown } from 'lucide-react'
import type { CliDiagnostic } from '../../data/types'
import { formatCliDiagnosticsSummary, resolveCliCompatNotice } from './cliCompatUi'

const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(' ')

export interface CliCompatNoticeTextProps {
  compatStatus?: string | null | undefined
  compatWarning?: string | null | undefined
  upgradeHint?: string | null | undefined
  minVersionText?: string | null | undefined
  className?: string
  style?: CSSProperties
  withTitle?: boolean
}

/** Renders CLI compatibility warning + deduplicated upgrade command ONLY for `too_old` / `outdated` CLIs. */
export function CliCompatNoticeText({
  compatStatus,
  compatWarning,
  upgradeHint,
  minVersionText,
  className,
  style,
  withTitle,
}: CliCompatNoticeTextProps) {
  const notice = resolveCliCompatNotice({ compatStatus, compatWarning, upgradeHint, minVersionText })
  if (!notice) return null
  const titleText = withTitle
    ? ([notice.warningText, notice.upgradeHint].filter(Boolean).join(' · ') || undefined)
    : undefined
  return (
    <span className={className} style={style} title={titleText}>
      {notice.warningText}
      {notice.warningText && notice.upgradeHint ? ' · ' : ''}
      {notice.upgradeHint ? <code>{notice.upgradeHint}</code> : null}
    </span>
  )
}

export interface CliDiagnosticsToggleProps {
  diagnostics?: readonly CliDiagnostic[] | null | undefined
  label: string
  variant?: 'chip' | 'sub'
}

/**
 * Lightweight keyboard & mobile/Capacitor accessible expandable disclosure for CLI probe/runtime diagnostics.
 * Stops click propagation and default label activation when rendered inside checkbox `<label>` rows.
 */
export function CliDiagnosticsToggle({ diagnostics, label, variant = 'chip' }: CliDiagnosticsToggleProps) {
  const [open, setOpen] = useState(false)
  if (!diagnostics || diagnostics.length === 0) return null
  const summary = formatCliDiagnosticsSummary(diagnostics)
  return (
    <span className={cx('cli-diag-inline', open && 'is-open')}>
      <button
        type="button"
        className={cx('cli-diag-trigger', variant === 'sub' ? 'is-sub' : 'settings-meta-chip')}
        aria-expanded={open}
        title={summary}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setOpen((v) => !v)
        }}
      >
        <span>{label}</span>
        <ChevronDown size={11} aria-hidden className={cx('cli-diag-chev', open && 'is-open')} />
      </button>
      {open && (
        <span
          className="cli-diag-panel"
          role="region"
          aria-label={label}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          {diagnostics.map((d, idx) => (
            <span
              key={`${d.code}:${idx}`}
              className={cx('cli-diag-item', d.level === 'error' && 'is-error', d.level === 'warn' && 'is-warn')}
            >
              <code className="cli-diag-code">{d.code}</code>
              <span>{d.message}</span>
            </span>
          ))}
        </span>
      )}
    </span>
  )
}
