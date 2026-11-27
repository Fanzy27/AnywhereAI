import { useState } from 'react'
import { Download, FolderOpen } from 'lucide-react'
import { Trash2 } from '../../ui/icons'
import { BrandIcon, Button, Card, ConfirmDialog, Overlay, Pill, SectionHeader, type IconComponent } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { IMPORT_DIRS, IMPORT_TOTAL, ZONES } from './data'
import { setPrefs, usePrefs, type DocType } from './prefs'

const ObsidianMark: IconComponent = ({ size = 16, className }) => <BrandIcon brand="obsidian" variant="mono" size={size} className={className} />

const TYPES: DocType[] = ['project', 'daily', 'person', 'paper', 'note', 'skip']


export function DataPrivacy() {
  const t = useT()
  const { toast } = useStore()
  const p = usePrefs()
  const [wiz, setWiz] = useState(false)
  const [clear, setClear] = useState(false)
  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <SectionHeader title={t('settings.data.zones')} sub={t('settings.data.zones.sub')} />
        <ul className="settings-zones">
          {ZONES.map((z) => (
            <li key={z}>
              <Pill>{t(`settings.data.zone.${z}`)}</Pill>
              <div className="stack gap-1"><span>{t(`settings.data.zone.${z}.what`)}</span><span className="settings-hint">{t(`settings.data.zone.${z}.who`)}</span></div>
            </li>
          ))}
        </ul>
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.data.move')} />
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.data.export')}</span><span className="settings-hint">{t('settings.data.export.hint')}</span></div>
          <Button icon={Download} onClick={() => toast(t('settings.data.export.toast'), { tone: 'ok' })}>{t('settings.data.export.btn')}</Button>
        </div>
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.data.import')}</span><span className="settings-hint">{t('settings.data.import.hint')}</span></div>
          <Button icon={ObsidianMark} onClick={() => setWiz(true)}>{t('settings.data.import.btn')}</Button>
        </div>
      </Card>

      <Card className="settings-card">
        <SectionHeader title={t('settings.data.backup')} />
        <dl className="settings-kv">
          <dt>{t('settings.data.backup.last')}</dt><dd>{t('settings.data.backup.lastValue')}</dd>
          <dt>{t('settings.data.backup.policy')}</dt><dd>{t('settings.data.backup.policyValue')}</dd>
        </dl>
      </Card>

      <Card className="settings-card settings-danger">
        <SectionHeader title={t('settings.data.danger')} />
        <div className="settings-action-row">
          <div className="stack"><span className="settings-row-label">{t('settings.data.clear')}</span><span className="settings-hint">{p.archiveCleared ? t('settings.data.clear.done') : t('settings.data.clear.hint', { n: p.retention })}</span></div>
          <Button variant="danger" icon={Trash2} disabled={p.archiveCleared} onClick={() => setClear(true)}>{t('settings.data.clear.btn')}</Button>
        </div>
      </Card>

      <ConfirmDialog open={clear} danger title={t('settings.data.clear.title')} body={t('settings.data.clear.body')} confirmLabel={t('settings.data.clear.confirm')}
        onConfirm={() => { setPrefs({ archiveCleared: true }); toast(t('settings.data.clear.toast')) }} onClose={() => setClear(false)} />
      <ImportWizard open={wiz} onClose={() => setWiz(false)} />
    </div>
  )
}

function ImportWizard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const { toast } = useStore()
  const p = usePrefs()
  const [step, setStep] = useState<1 | 2>(1)
  const close = () => { setStep(1); onClose() }
  const start = () => { toast(t('settings.import.done', { n: IMPORT_TOTAL }), { tone: 'ok', undo: () => toast(t('settings.import.undone')) }); close() }
  return (
    <Overlay open={open} onClose={close} title={t('settings.import.title')} wide>
      <div className="stack gap-4">
        <span className="eyebrow">{t('settings.import.step', { n: step, m: 2 })}</span>
        {step === 1 ? (
          <>
            <div className="settings-drop">
              <FolderOpen size={22} strokeWidth={1.6} aria-hidden />
              <div className="stack"><strong>~/Documents/ObsidianVault</strong><span className="settings-hint">{t('settings.import.found', { n: IMPORT_TOTAL, m: IMPORT_DIRS.length })}</span></div>
            </div>
            <p className="settings-hint">{t('settings.import.pickHint')}</p>
            <div className="row between gap-2"><Button variant="ghost" onClick={close}>{t('common.cancel')}</Button><Button variant="primary" onClick={() => setStep(2)}>{t('settings.import.next')}</Button></div>
          </>
        ) : (
          <>
            <p className="muted">{t('settings.import.map.lead')}</p>
            <table className="settings-map">
              <thead><tr><th scope="col">{t('settings.import.col.dir')}</th><th scope="col">{t('settings.import.col.type')}</th></tr></thead>
              <tbody>
                {IMPORT_DIRS.map((d) => (
                  <tr key={d.dir}>
                    <td><code>{d.dir}/</code><span className="settings-hint"> · {t('settings.import.count', { n: d.count })}</span></td>
                    <td><select className="select" aria-label={t('settings.import.map.aria', { dir: d.dir })} value={p.importMap[d.dir] ?? 'note'} onChange={(e) => setPrefs({ importMap: { ...p.importMap, [d.dir]: e.target.value as DocType } })}>
                      {TYPES.map((x) => <option key={x} value={x}>{t(`settings.data.type.${x}`)}</option>)}
                    </select></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row between gap-2"><Button variant="ghost" onClick={() => setStep(1)}>{t('settings.import.back')}</Button><Button variant="primary" onClick={start}>{t('settings.import.start')}</Button></div>
          </>
        )}
      </div>
    </Overlay>
  )
}
