/** Shared monitoring target selector & per-target note editor. */
import { useEffect, useState } from 'react'
import { Plus } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { displayLabel } from '../../lib/labels'
import type { MonitorTarget, SourceKind, SourceSubject, SubjectKind } from '../../lib/api/sources'
import { AutoGrowTextarea, Button, SelectField, Switch, cx } from '../../ui'
import { isInboxSubject, targetIdGuidance } from './sourceGuidance'

const SUBJECTS: SubjectKind[] = [
  'person',
  'group',
  'channel',
  'meeting',
  'mailbox',
  'feed',
]

export const targetOf = (s: SourceSubject, enabled = true): MonitorTarget => ({
  ...s,
  enabled,
  note: '',
})

export const mergeTargets = (
  a: MonitorTarget[],
  subjects: SourceSubject[],
  enabled: boolean,
): MonitorTarget[] => [
  ...a,
  ...subjects
    .filter((s) => !a.some((t) => t.id === s.id))
    .map((s) => targetOf(s, enabled)),
]

const defaultSubjectKindFor = (kind: SourceKind): SubjectKind =>
  kind === 'wechat'
    ? 'person'
    : kind === 'feishu' || kind === 'slack' || kind === 'discord'
      ? 'channel'
      : kind === 'email' || kind === 'outlook'
        ? 'mailbox'
        : kind === 'meeting'
          ? 'meeting'
          : kind === 'telegram'
            ? 'group'
            : 'feed'

export function TargetEditor({
  value,
  onChange,
  manual,
  kind,
  provider,
  compact,
}: {
  value: MonitorTarget[]
  onChange(v: MonitorTarget[]): void
  manual?: boolean
  kind: SourceKind
  provider?: string
  compact?: boolean
}) {
  const t = useT()
  const [show, setShow] = useState(false)
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({})
  const [id, setId] = useState('')
  const [label, setLabel] = useState('')
  const guidance = targetIdGuidance(kind, provider)
  const [subjectKind, setSubjectKind] = useState<SubjectKind>(() => defaultSubjectKindFor(kind))
  useEffect(() => {
    setSubjectKind(defaultSubjectKindFor(kind))
  }, [kind])

  const change = (index: number, patch: Partial<MonitorTarget>) =>
    onChange(value.map((v, i) => (i === index ? { ...v, ...patch } : v)))

  return (
    <div className={cx('sources-target-editor', compact && 'is-compact')}>
      <div className="sources-target-list">
        {value.map((v, i) => {
          const showNote = !compact
            ? v.enabled || Boolean(v.note.trim())
            : Boolean(openNotes[v.id]) || Boolean(v.note.trim())
          const name = displayLabel(v.label)
          return (
            <article
              className={cx('sources-target', !v.enabled && 'disabled', compact && 'is-compact')}
              key={v.id}
            >
              <div className="sources-target-row">
                <div className="sources-target-main">
                  <span className={cx('sources-target-dot', v.enabled && 'is-on')} aria-hidden />
                  <div className="sources-target-copy">
                    <div className="sources-target-title-row">
                      <strong>{name}</strong>
                      <span className="sources-target-kind">{t('sources.subject.' + v.kind)}</span>
                    </div>
                    {!compact && <code className="sources-target-id">{v.id}</code>}
                  </div>
                </div>
                <div className="sources-target-controls">
                  {compact && v.enabled && !showNote && (
                    <button
                      type="button"
                      className="sources-link-btn sources-target-note-toggle"
                      onClick={() => setOpenNotes((cur) => ({ ...cur, [v.id]: true }))}
                    >
                      + {t('sources.simple.addNote')}
                    </button>
                  )}
                  <Switch
                    checked={v.enabled}
                    onChange={(next) => change(i, { enabled: next })}
                    label={name}
                  />
                </div>
              </div>
              {showNote && (
                compact ? (
                  <input
                    className="input sources-target-note-inline"
                    value={v.note}
                    maxLength={2000}
                    onChange={(e) => change(i, { note: e.target.value })}
                    placeholder={t('sources.simple.notePlaceholder')}
                  />
                ) : (
                  <label className="sources-target-note-label">
                    <span>{t('sources.targetNote')}</span>
                    <AutoGrowTextarea
                      className="input sources-target-note"
                      minRows={1}
                      value={v.note}
                      maxLength={2000}
                      onChange={(e) => change(i, { note: e.target.value })}
                      placeholder={t('sources.noteExample')}
                    />
                  </label>
                )
              )}
            </article>
          )
        })}
      </div>
      {manual && (
        <>
          <Button variant="ghost" icon={Plus} onClick={() => setShow(!show)}>
            {compact ? t('sources.simple.addTargetBtn') : t('sources.addTarget')}
          </Button>
          {show && (
            <div className="sources-manual-target">
              <p>{t('sources.manualTargetHint')}</p>
              {(kind === 'email' || kind === 'outlook') && !value.some((v) => isInboxSubject(v)) && (
                <div className="sources-manual-quick">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setSubjectKind('mailbox')
                      if (!label.trim()) setLabel('INBOX')
                      setId(
                        provider === 'gmail_oauth'
                          ? 'gmail:label:INBOX'
                          : kind === 'outlook'
                            ? 'outlook:folder:Inbox'
                            : 'email:folder:INBOX',
                      )
                    }}
                  >
                    {t('sources.quickFillInbox')}
                  </Button>
                </div>
              )}
              <div className="sources-field">
                <span>{t('sources.targetType')}</span>
                <SelectField
                  value={subjectKind}
                  ariaLabel={t('sources.targetType')}
                  sheetTitle={t('sources.targetType')}
                  options={SUBJECTS.map((k) => ({ value: k, label: t('sources.subject.' + k) }))}
                  onChange={(v) => setSubjectKind(v as SubjectKind)}
                />
              </div>
              <label>
                {t('sources.targetLabel')}
                <input
                  className="input"
                  value={label}
                  maxLength={200}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={t(guidance.labelPlaceholderKey)}
                />
              </label>
              <label>
                {t('sources.targetId')}
                <input
                  className="input"
                  value={id}
                  maxLength={300}
                  onChange={(e) => setId(e.target.value)}
                  placeholder={guidance.placeholder}
                />
                <small className="sources-field-hint">{t(guidance.hintKey)}</small>
              </label>
              <Button
                variant="primary"
                disabled={
                  !id.trim() ||
                  !label.trim() ||
                  value.some((v) => v.id === id.trim())
                }
                onClick={() => {
                  onChange([
                    ...value,
                    {
                      id: id.trim(),
                      label: label.trim(),
                      kind: subjectKind,
                      enabled: true,
                      note: '',
                    },
                  ])
                  setId('')
                  setLabel('')
                  setShow(false)
                }}
              >
                {t('sources.addTarget')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
