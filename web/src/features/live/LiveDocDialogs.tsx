/** Dialogs for the document write-through (docSync): validation issues, stale base (reload), approval for system/home|nav. Mounted once by the store provider. */
import { useSyncExternalStore } from 'react'
import { Button, ConfirmDialog, Overlay } from '../../ui'
import { useT } from '../../lib/i18n'
import { docSync } from './docSync'
import { errText } from './errors'

export function LiveDocDialogs() {
  const t = useT()
  const s = useSyncExternalStore(docSync.subscribe, () => docSync.state)
  if (!s.stale && !s.issues && !s.approval) return null
  return (
    <>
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
/** The existing `docs.err.*` catalogue first (same wording as the local editor); the hub's own English `expected`/`fix` as fallback. */
function localized(t: ReturnType<typeof useT>, key: string, params: Record<string, string | number>): string | undefined {
  const s = t(key, params)
  return s === key ? undefined : s
}
