/**
 * Unified SecretInput component (SET-04):
 * - Eye/EyeOff visibility toggle (keyboard-accessible, never submits enclosing forms)
 * - Masked saved-key preview (`sk-...a8f2`) when `hasSaved` is true and input is empty
 * - One-click clear (clears draft or clears saved secret when `onClear` is provided)
 * - Optional inline Test Connection button + status/error feedback
 * - Strict `spellCheck={false}`, `autoComplete="off"`, IME-safe
 */
import { useState, type InputHTMLAttributes } from 'react'
import { AlertCircle, CheckCircle2, Eye, EyeOff, Loader2, X } from 'lucide-react'
import { useT } from '../lib/i18n'
import { cx } from './index'

export interface SecretInputTestResult {
  ok: boolean
  message: string
}

export interface SecretInputProps {
  id?: string
  name?: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  readOnly?: boolean
  autoComplete?: InputHTMLAttributes<HTMLInputElement>['autoComplete']
  autoFocus?: boolean
  className?: string
  inputClassName?: string
  ariaLabel?: string
  hasSaved?: boolean
  savedHint?: string | null
  onClear?: () => void
  onTest?: () => void
  testing?: boolean
  testLabel?: string
  testResult?: SecretInputTestResult | null
  error?: string | null
  testId?: string
  onKeyDown?: InputHTMLAttributes<HTMLInputElement>['onKeyDown']
  onCompositionStart?: InputHTMLAttributes<HTMLInputElement>['onCompositionStart']
  onCompositionEnd?: InputHTMLAttributes<HTMLInputElement>['onCompositionEnd']
  onBlur?: InputHTMLAttributes<HTMLInputElement>['onBlur']
}

export function SecretInput({
  id,
  name,
  value,
  onChange,
  placeholder,
  disabled,
  readOnly,
  autoComplete = 'off',
  autoFocus,
  className,
  inputClassName,
  ariaLabel,
  hasSaved,
  savedHint,
  onClear,
  onTest,
  testing,
  testLabel,
  testResult,
  error,
  testId,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onBlur,
}: SecretInputProps) {
  const t = useT()
  const [visible, setVisible] = useState(false)

  const effectivePlaceholder =
    placeholder ??
    (hasSaved
      ? savedHint
        ? t('secret.savedPlaceholderHint', { hint: savedHint })
        : t('secret.savedPlaceholder')
      : '')

  const canClear = !disabled && !readOnly && (value.length > 0 || (Boolean(hasSaved) && Boolean(onClear)))

  const handleClear = () => {
    if (value.length > 0) {
      onChange('')
    } else if (hasSaved && onClear) {
      onClear()
    }
  }

  return (
    <div className={cx('secret-input-root', className)} data-testid={testId}>
      <div className={cx('secret-input-row', error && 'is-error', disabled && 'is-disabled')}>
        <div className="secret-input-field">
          <input
            id={id}
            name={name}
            type={visible ? 'text' : 'password'}
            className={cx('input', 'secret-input-el', inputClassName)}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={effectivePlaceholder}
            disabled={disabled}
            readOnly={readOnly}
            autoComplete={autoComplete}
            autoFocus={autoFocus}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={ariaLabel}
            onKeyDown={onKeyDown}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            onBlur={onBlur}
          />
          <div className="secret-input-tools">
            {hasSaved && !value && savedHint && (
              <span className="secret-input-badge" title={t('secret.savedBadgeTitle')} data-testid={testId ? `${testId}-hint` : undefined}>
                {savedHint}
              </span>
            )}
            {canClear && (
              <button
                type="button"
                className="secret-input-btn"
                onClick={handleClear}
                aria-label={t('secret.clear')}
                title={t('secret.clear')}
                data-testid={testId ? `${testId}-clear` : undefined}
              >
                <X size={13} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="secret-input-btn"
              onClick={() => setVisible((v) => !v)}
              disabled={disabled}
              aria-label={visible ? t('secret.hide') : t('secret.show')}
              aria-pressed={visible}
              title={visible ? t('secret.hide') : t('secret.show')}
              data-testid={testId ? `${testId}-toggle` : undefined}
            >
              {visible ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
            </button>
          </div>
        </div>
        {onTest && (
          <button
            type="button"
            className="btn btn-sm secret-input-test-btn"
            disabled={disabled || testing || (!value.trim() && !hasSaved)}
            onClick={onTest}
            data-testid={testId ? `${testId}-test` : undefined}
          >
            {testing && <Loader2 size={13} className="spin" aria-hidden />}
            <span>{testLabel ?? t('secret.test')}</span>
          </button>
        )}
      </div>
      {testResult && (
        <div className={cx('secret-input-status', testResult.ok ? 'is-ok' : 'is-err')} role="status">
          {testResult.ok ? <CheckCircle2 size={13} aria-hidden /> : <AlertCircle size={13} aria-hidden />}
          <span>{testResult.message}</span>
        </div>
      )}
      {error && (
        <div className="secret-input-status is-err" role="alert">
          <AlertCircle size={13} aria-hidden />
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
