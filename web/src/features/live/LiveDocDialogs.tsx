/** Dialogs for the document write-through (docSync): validation issues, stale base (reload), approval for system/home|nav, and local-edit conflict on connect with inline Local vs Hub line-level diff (DOC-02). Mounted once by the store provider. */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button, ConfirmDialog, Overlay } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { docBackend } from '../../lib/api'
import { useStore } from '../../lib/store'
import { DocDiffView } from '../../pages/docs/DocDiffView'
import { computeUnifiedDiff } from '../../pages/docs/docDiffModel'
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

function formatAuthorLabel(raw: string | undefined, t: ReturnType<typeof useT>): string | undefined {
  if (!raw) return undefined
  if (raw === 'ui') return t('common.you')
  if (raw === 'vault-files') return 'Vault'
  if (raw === 'extract') return t('docs.rev.extractor')
  if (raw === 'agent:chief') return t('cmd.bot.chief')
  if (raw.startsWith('agent:')) return t('projects.docs.botLabel')
  return raw
}

/** Per-document choice dialog shown when hub has a newer version of locally-edited docs, with inline Local vs Hub diff. */
function ConflictDialog({ entries, errors }: { entries: ConflictEntry[]; errors: Record<string, ConflictErrorInfo> }) {
  const t = useT()
  const lang = useLang()
  const { documentBodies } = useStore()
  const [choices, setChoices] = useState<Record<string, ConflictChoice>>({})
  const [applyAll, setApplyAll] = useState<ConflictChoice | null>(null)
  const [busy, setBusy] = useState(false)
  const [openDiffs, setOpenDiffs] = useState<Record<string, boolean>>(() => (
    entries.length === 1 && entries[0] ? { [entries[0].path]: true } : {}
  ))
  const [remoteMeta, setRemoteMeta] = useState<Record<string, { author?: string; updatedAt?: number }>>({})

  // Best-effort metadata hydration (author + updatedAt) for entries that came from snapshot/SSE without session info.
  useEffect(() => {
    const b = docBackend()
    if (b.kind !== 'http') return
    const need = entries.filter((e) => !e.hubAuthor || !e.hubUpdatedAt).slice(0, 6)
    if (need.length === 0) return
    let cancelled = false
    void Promise.all(
      need.map(async (e) => {
        try {
          const doc = await b.get(e.path)
          if (!doc) return null
          return [e.path, { author: doc.session, updatedAt: doc.updatedAt }] as const
        } catch {
          return null
        }
      }),
    ).then((rows) => {
      if (cancelled) return
      const next: Record<string, { author?: string; updatedAt?: number }> = {}
      for (const row of rows) {
        if (row) next[row[0]] = row[1]
      }
      if (Object.keys(next).length > 0) setRemoteMeta((prev) => ({ ...prev, ...next }))
    })
    return () => { cancelled = true }
  }, [entries])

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
      <div className="stack gap-4" data-testid="doc-conflict-dialog">
        <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('live.doc.conflict.sub')}</p>
        {entries.length > 1 && (
          <div className="row gap-2" style={{ flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--fs-sm)' }}>{t('live.doc.conflict.applyAll')}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleApplyAll('copy')}>{t('live.doc.conflict.copy')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleApplyAll('upload')}>{t('live.doc.conflict.upload')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleApplyAll('useServer')}>{t('live.doc.conflict.useServer')}</Button>
          </div>
        )}
        <ol className="stack gap-3" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {entries.map((e) => {
            const err = errors[e.path]
            const localBody = e.localBody ?? docSync.localDraftOf(e.path) ?? documentBodies[e.path]
            const hubBody = e.hubBody
            const stats = computeUnifiedDiff(hubBody ?? '', localBody ?? '')
            const meta = remoteMeta[e.path]
            const author = formatAuthorLabel(e.hubAuthor ?? meta?.author, t)
            const updatedAt = e.hubUpdatedAt ?? meta?.updatedAt
            const diffExpanded = Boolean(openDiffs[e.path])

            return (
              <li key={e.path} className="stack gap-2" style={{ padding: '12px 14px', borderRadius: 14, background: 'var(--surface-2)' }}>
                <div className="row gap-2 wrap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                  <code style={{ fontSize: 'var(--fs-sm)', fontWeight: 500 }}>{e.path}</code>
                  <span className="faint row gap-2 wrap" style={{ fontSize: 'var(--fs-xs)' }}>
                    {e.hubRevision > 0 && <span>{t('live.doc.conflict.metaRev', { rev: e.hubRevision })}</span>}
                    {author && <span>· {t('live.doc.conflict.metaAuthor', { author })}</span>}
                    {updatedAt ? <span>· {t('live.doc.conflict.metaTime', { time: relTime(new Date(updatedAt).toISOString(), lang) })}</span> : null}
                    {stats.hasDiff && (
                      <span className="docs-diff-inline-stat">
                        +{stats.added} / -{stats.removed}
                      </span>
                    )}
                  </span>
                </div>

                {hubBody === undefined && (
                  <p className="muted" style={{ margin: 0, fontSize: 'var(--fs-xs)' }}>{t('live.doc.conflict.deletedOnHub')}</p>
                )}
                {localBody === undefined && (
                  <p className="muted" style={{ margin: 0, fontSize: 'var(--fs-xs)' }}>{t('live.doc.conflict.deletedLocally')}</p>
                )}

                <button
                  type="button"
                  className="docs-conflict-diff-btn"
                  aria-expanded={diffExpanded}
                  onClick={() => setOpenDiffs((prev) => ({ ...prev, [e.path]: !prev[e.path] }))}
                >
                  {diffExpanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                  <span>{t(diffExpanded ? 'live.doc.conflict.diffHide' : 'live.doc.conflict.diffShow')}</span>
                </button>

                {diffExpanded && (
                  <DocDiffView
                    leftText={hubBody ?? ''}
                    rightText={localBody ?? ''}
                    leftLabel={t('live.doc.conflict.hubLabel')}
                    rightLabel={t('live.doc.conflict.localLabel')}
                    maxHeight={260}
                  />
                )}

                <div className="row gap-2" style={{ flexWrap: 'wrap', marginTop: 2 }}>
                  <ChoiceBtn
                    value="copy"
                    disabled={busy}
                    current={effectiveChoice(e.path) ?? null}
                    label={t('live.doc.conflict.copy')}
                    badge={t('live.doc.conflict.copy.recommended')}
                    hint={t('live.doc.conflict.copy.hint')}
                    onSelect={(v) => setChoice(e.path, v)}
                  />
                  <ChoiceBtn
                    value="upload"
                    disabled={busy}
                    current={effectiveChoice(e.path) ?? null}
                    label={t('live.doc.conflict.upload')}
                    hint={t('live.doc.conflict.upload.hint')}
                    onSelect={(v) => setChoice(e.path, v)}
                  />
                  <ChoiceBtn
                    value="useServer"
                    disabled={busy}
                    current={effectiveChoice(e.path) ?? null}
                    label={t('live.doc.conflict.useServer')}
                    hint={t('live.doc.conflict.useServer.hint')}
                    onSelect={(v) => setChoice(e.path, v)}
                  />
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

function ChoiceBtn({ value, current, disabled, label, badge, hint, onSelect }: { value: ConflictChoice; current: ConflictChoice | null; disabled?: boolean; label: string; badge?: string; hint: string; onSelect: (v: ConflictChoice) => void }) {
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
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        transition: 'background var(--t-micro), color var(--t-micro)',
      }}
    >
      <span>{label}</span>
      {badge && (
        <span style={{ fontSize: 10.5, opacity: active ? 0.9 : 0.72 }}>
          ({badge})
        </span>
      )}
    </button>
  )
}

/** The existing `docs.err.*` catalogue first (same wording as the local editor); the hub's own English `expected`/`fix` as fallback. */
function localized(t: ReturnType<typeof useT>, key: string, params: Record<string, string | number>): string | undefined {
  const s = t(key, params)
  return s === key ? undefined : s
}

/** Persistent floating banner shown while there are unresolved conflicts; fixed-positioned (styled via .doc-unsynced-banner) so it never overflows #root or occludes mobile tabbar / chat composer. */
export function UnsyncedBanner() {
  const t = useT()
  const s = useSyncExternalStore(docSync.subscribe, () => docSync.state)
  const n = s.unsyncedConflicts.length
  if (!n) return null
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="doc-unsynced-banner"
      className="doc-unsynced-banner"
    >
      <span className="doc-unsynced-banner-text">{t('live.doc.conflict.banner', { n })}</span>
      <button
        type="button"
        className="doc-unsynced-banner-btn"
        onClick={() => { void docSync.reopenConflicts() }}
      >
        {t('live.doc.conflict.bannerReview')}
      </button>
    </div>
  )
}
