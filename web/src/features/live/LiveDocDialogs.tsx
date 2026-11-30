/** Dialogs for the document write-through (docSync): validation issues, stale base (reload), approval for system/home|nav, and local-edit conflict on connect. Mounted once by the store provider. */
import { useSyncExternalStore, useState } from 'react'
import { Button, ConfirmDialog, Overlay } from '../../ui'
import { useT } from '../../lib/i18n'
import { docSync, type ConflictChoice, type ConflictEntry, type ConflictErrorInfo } from './docSync'
import { errText } from './errors'

export function LiveDocDialogs() {
  const t = useT()
  const s = useSyncExternalStore(docSync.subscribe, () => docSync.state)
  if (!s.stale && !s.issues && !s.approval && !s.conflicts) return null
  return (
    <>
      {s.conflicts && <ConflictDialog entries={s.conflicts} errors={s.conflictErrors} />}
      <ConfirmDialog open={!!s.approval} title={t('live.doc.approval.title', { path: s.approval?.path ?? '' })} body={s.approval?.body === null ? t('live.doc.approval.deleteBody') : t('live.doc.approval.body')}
        confirmLabel={t('live.doc.approval.confirm')} onConfirm={() => { void docSync.approve() }} onClose={() => { void docSync.declineApproval() }} />
      <ConfirmDialog open={!!s.stale} title={t('live.doc.stale.title', { path: s.stale?.path ?? '' })} body={t('live.doc.stale.body')}
        confirmLabel={t('live.doc.stale.reload')} onConfirm={() => { if (s.stale) void docSync.reload(s.stale.path) }} onClose={() => docSync.dismiss()} />
      <Overlay open={!!s.issues} onClose={() => docSync.dismiss()} title={t('live.doc.issues.title', { path: s.issues?.path ?? '' })}>
        {s.issues && (
          <div className="stack gap-3">
            <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{s.issues.list.length ? t('live.doc.issues.sub') : errText(t, s.issues.code)}</p>
            <ol className="docs-issues-l">
              {s.issues.list.map((i, k) => (
                <li key={k} className="docs-issue">
                  <span className="docs-issue-top"><span className="docs-ecode">{i.code}</span><span className="docs-eline">{t('docs.line', { n: i.line })}</span></span>
                  <span className="docs-emsg">{localized(t, `docs.err.${i.code}.msg`, i.params) ?? errText(t, i.code)}</span>
                  <span className="docs-eexp"><b>{t('docs.err.expect')}</b> {localized(t, `docs.err.${i.code}.expect`, i.params) ?? i.expected}</span>
                  <span className="docs-efix"><b>{t('docs.err.fix')}</b> {localized(t, `docs.err.${i.code}.fix`, i.params) ?? i.fix}</span>
                </li>
              ))}
            </ol>
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button variant="ghost" onClick={() => { if (s.issues) void docSync.reload(s.issues.path) }}>{t('live.doc.issues.discard')}</Button>
              <Button variant="primary" onClick={() => docSync.dismiss()}>{t('common.close')}</Button>
            </div>
          </div>
        )}
      </Overlay>
    </>
  )
}

/** Per-document choice dialog shown when hub has a newer version of locally-edited docs. */
function ConflictDialog({ entries, errors }: { entries: ConflictEntry[]; errors: Record<string, ConflictErrorInfo> }) {
  const t = useT()
  const [choices, setChoices] = useState<Record<string, ConflictChoice>>({})
  const [applyAll, setApplyAll] = useState<ConflictChoice | null>(null)
  const [busy, setBusy] = useState(false)

  const setChoice = (path: string, c: ConflictChoice) => setChoices((prev) => ({ ...prev, [path]: c }))
  const handleApplyAll = (c: ConflictChoice) => {
    setApplyAll(c)
    const all: Record<string, ConflictChoice> = {}
    for (const e of entries) all[e.path] = c
    setChoices(all)
  }
  const effectiveChoice = (path: string): ConflictChoice | undefined => choices[path] ?? applyAll ?? undefined
  const resolved = entries.every((e) => Boolean(effectiveChoice(e.path)))

  const handleSubmit = async () => {
    if (busy || !resolved) return
    const planChoices: Record<string, ConflictChoice> = {}
    for (const e of entries) {
      const c = effectiveChoice(e.path)
      if (c) planChoices[e.path] = c
    }
    setBusy(true)
    try {
      await docSync.resolveConflicts(planChoices)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay open title={t('live.doc.conflict.title', { n: entries.length })} onClose={() => { if (!busy) docSync.dismissConflicts() }} wide>
      <div className="stack gap-4">
        <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('live.doc.conflict.sub')}</p>
        <div className="row gap-2" style={{ flexWrap: 'wrap' }}>
          <span style={{ fontSize: 'var(--fs-sm)' }}>{t('live.doc.conflict.applyAll')}</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleApplyAll('upload')}>{t('live.doc.conflict.upload')}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleApplyAll('useServer')}>{t('live.doc.conflict.useServer')}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleApplyAll('copy')}>{t('live.doc.conflict.copy')}</Button>
        </div>
        <ol className="stack gap-3" style={{ listStyle: 'none', padding: 0 }}>
          {entries.map((e) => {
            const err = errors[e.path]
            return (
              <li key={e.path} className="stack gap-2" style={{ padding: '12px 14px', borderRadius: 14, background: 'var(--surface-2)' }}>
                <code style={{ fontSize: 'var(--fs-sm)', fontWeight: 500 }}>{e.path}</code>
                <div className="row gap-2" style={{ flexWrap: 'wrap' }}>
                  <ChoiceBtn value="upload" disabled={busy} current={effectiveChoice(e.path) ?? null} label={t('live.doc.conflict.upload')} hint={t('live.doc.conflict.upload.hint')} onSelect={(v) => setChoice(e.path, v)} />
                  <ChoiceBtn value="useServer" disabled={busy} current={effectiveChoice(e.path) ?? null} label={t('live.doc.conflict.useServer')} hint={t('live.doc.conflict.useServer.hint')} onSelect={(v) => setChoice(e.path, v)} />
                  <ChoiceBtn value="copy" disabled={busy} current={effectiveChoice(e.path) ?? null} label={t('live.doc.conflict.copy')} hint={t('live.doc.conflict.copy.hint')} onSelect={(v) => setChoice(e.path, v)} />
                </div>
                {err && (
                  <div className="stack gap-1" style={{ marginTop: 4, padding: '9px 12px', borderRadius: 12, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 'var(--fs-xs)' }}>
                    <strong>{errText(t, err.issues[0]?.code ?? err.code)}</strong>
                    {err.issues.slice(0, 3).map((i, idx) => (
                      <span key={idx}>
                        [{i.code} · {t('docs.line', { n: i.line })}] {localized(t, `docs.err.${i.code}.fix`, i.params) ?? i.fix}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            )
          })}
        </ol>
        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" disabled={busy} onClick={() => docSync.dismissConflicts()}>{t('live.doc.conflict.dismiss')}</Button>
          <Button variant="primary" disabled={!resolved || busy} onClick={() => { void handleSubmit() }}>{t('live.doc.conflict.apply')}</Button>
        </div>
      </div>
    </Overlay>
  )
}

function ChoiceBtn({ value, current, disabled, label, hint, onSelect }: { value: ConflictChoice; current: ConflictChoice | null; disabled?: boolean; label: string; hint: string; onSelect: (v: ConflictChoice) => void }) {
  const active = current === value
  return (
    <button
      type="button"
      title={hint}
      disabled={disabled}
      aria-pressed={active}
      onClick={() => onSelect(value)}
      style={{
        minHeight: 34,
        padding: '0 14px',
        borderRadius: 'var(--r-pill)',
        border: 0,
        background: active ? 'var(--accent)' : 'var(--surface)',
        color: active ? 'var(--on-accent)' : 'var(--text-2)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        fontSize: 'var(--fs-sm)',
        fontWeight: active ? 500 : 400,
        transition: 'background var(--t-micro), color var(--t-micro)',
      }}
    >
      {label}
    </button>
  )
}

/** The existing `docs.err.*` catalogue first (same wording as the local editor); the hub's own English `expected`/`fix` as fallback. */
function localized(t: ReturnType<typeof useT>, key: string, params: Record<string, string | number>): string | undefined {
  const s = t(key, params)
  return s === key ? undefined : s
}

/** Persistent banner shown while there are unresolved conflicts; zero-height when nothing to show. */
export function UnsyncedBanner() {
  const t = useT()
  const s = useSyncExternalStore(docSync.subscribe, () => docSync.state)
  const n = s.unsyncedConflicts.length
  if (!n) return null
  return (
    <div role="status" aria-live="polite" style={{ padding: '7px 14px', fontSize: 'var(--fs-xs)', color: 'var(--warn)', background: 'var(--warn-soft)', borderBottom: '1px solid var(--line)' }}>
      {t('live.doc.conflict.banner', { n })}
      {' '}
      <button type="button" style={{ background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline', fontSize: 'inherit', color: 'inherit' }} onClick={() => { void docSync.reopenConflicts() }}>
        {t('live.doc.conflict.bannerReview')}
      </button>
    </div>
  )
}

