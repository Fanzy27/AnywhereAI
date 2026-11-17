import { useState } from 'react'
import { Check, Copy, Plus, Radio } from 'lucide-react'
import { Button, Card, Dot, EmptyState, Overlay, Segmented, Switch, cx } from '../../ui'
import { useT, useLang } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import type { Source } from '../../data/types'
import { setPrefs, usePrefs } from './prefs'
import { Row, Saved } from './shared'

const KINDS = ['sms', 'imap', 'rss', 'cal', 'file', 'hook'] as const
type Kind = (typeof KINDS)[number]
const dotFor = { ok: 'ok', quiet: 'warn', error: 'danger', off: 'offline' } as const

export function Sources() {
  const t = useT(), lang = useLang()
  const { sources } = useStore()
  const p = usePrefs()
  const [addOpen, setAddOpen] = useState(false)
  const [fixed, setFixed] = useState<string[]>([])         // sources retried successfully (demo)
  const [why, setWhy] = useState<string | null>(null)
  const [retrying, setRetrying] = useState<string | null>(null)
  const eff = (s: Source) => (fixed.includes(s.id) ? 'ok' : s.state)
  const retry = (id: string) => { setRetrying(id); window.setTimeout(() => { setRetrying(null); setFixed((f) => [...f, id]) }, 800) }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <Row label={t('settings.src.screenAll')} hint={t('settings.src.screenAll.hint')} savedId="screenAll">
          <Switch checked={p.screeningAll} label={t('settings.src.screenAll')} onChange={(v) => setPrefs({ screeningAll: v }, 'screenAll')} />
        </Row>
      </Card>

      {sources.length === 0 ? (
        <Card><EmptyState icon={Radio} title={t('settings.src.empty.title')} body={t('settings.src.empty.body')} action={<Button onClick={() => setAddOpen(true)}>{t('settings.src.add')}</Button>} /></Card>
      ) : (
        <Card pad={false}>
          <ul className="list settings-src-list">
            {sources.map((s) => {
              const st = eff(s)
              const on = p.screeningAll && (p.screening[s.id] ?? s.screening)
              return (
                <li key={s.id} className="settings-src">
                  <div className="settings-src-main">
                    <div className="settings-src-name">{s.name}</div>
                    <div className="settings-src-meta">
                      <span className={cx('settings-state', `is-${st}`)}><Dot state={dotFor[st]} />{t(`settings.src.state.${st}`)}</span>
                      <span>{st === 'ok' && fixed.includes(s.id) ? t('settings.src.justNow') : t('settings.src.last', { when: relTime(s.last, lang) })}</span>
                      <span className="num">{t('settings.src.perDay', { n: s.perDay })}</span>
                    </div>
                  </div>
                  <div className="settings-src-screen">
                    <span className="settings-src-screen-label" id={`settings-sc-${s.id}`}>{t('settings.src.screen')}</span>
                    <Switch checked={on} label={`${t('settings.src.screen')} · ${s.name}`} onChange={(v) => p.screeningAll && setPrefs({ screening: { ...p.screening, [s.id]: v } }, `scr-${s.id}`)} />
                    <Saved id={`scr-${s.id}`} />
                  </div>
                  {st === 'error' && (
                    <div className="settings-src-err">
                      <div className="row gap-2 wrap">
                        <Button size="sm" onClick={() => setWhy(why === s.id ? null : s.id)} aria-expanded={why === s.id}>{t('settings.src.why')}</Button>
                        <Button size="sm" disabled={retrying === s.id} onClick={() => retry(s.id)}>{retrying === s.id ? t('settings.src.retrying') : t('common.retry')}</Button>
                      </div>
                      {why === s.id && <p className="settings-err-detail">{s.note} · {t('settings.src.why.fix')}</p>}
                    </div>
                  )}
                  {st === 'quiet' && s.note && <p className="settings-src-note">{s.note}</p>}
                </li>
              )
            })}
          </ul>
        </Card>
      )}
      <p className="settings-hint">{p.screeningAll ? t('settings.src.screen.on') : t('settings.src.screen.off')}</p>
      <div><Button icon={Plus} onClick={() => setAddOpen(true)}>{t('settings.src.add')}</Button></div>

      <Card className="settings-card">
        <Row label={t('settings.src.retention', { n: p.retention })} hint={t('settings.src.retention.hint')} savedId="retention">
          <Segmented<'7' | '30' | '90'> label={t('settings.src.retention.label')} value={String(p.retention) as '7' | '30' | '90'}
            options={(['7', '30', '90'] as const).map((v) => ({ value: v, label: t('settings.src.days', { n: v }) }))}
            onChange={(v) => setPrefs({ retention: Number(v) as 7 | 30 | 90 }, 'retention')} />
        </Row>
      </Card>

      <AddSource open={addOpen} onClose={() => setAddOpen(false)} />
    </div>
  )
}

function AddSource({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const [kind, setKind] = useState<Kind | null>(null)
  const [copied, setCopied] = useState<'no' | 'yes' | 'fail'>('no')
  const url = kind ? `https://hub.anywhere.example/hook/${kind}/k7f3a9` : ''
  const copy = async () => {
    try { await navigator.clipboard.writeText(url); setCopied('yes') } catch { setCopied('fail') }
    window.setTimeout(() => setCopied('no'), 2000)
  }
  const close = () => { setKind(null); setCopied('no'); onClose() }
  return (
    <Overlay open={open} onClose={close} title={t('settings.src.add')}>
      <div className="stack gap-4">
        <div className="settings-kinds" role="group" aria-label={t('settings.src.add.pick')}>
          {KINDS.map((k) => (
            <button key={k} className={cx('settings-kind', kind === k && 'is-on')} aria-pressed={kind === k} onClick={() => { setKind(k); setCopied('no') }}>
              {t(`settings.src.kind.${k}`)}
            </button>
          ))}
        </div>
        {kind && (
          <div className="stack gap-3">
            <h4>{t('settings.src.guide.title')}</h4>
            <ol className="settings-steps">
              {[1, 2, 3].map((n) => <li key={n}><span className="settings-step-n" aria-hidden>{n}</span><span>{t(`settings.src.guide.${kind}.${n}`)}</span></li>)}
            </ol>
            <div>
              <label className="field-label" htmlFor="settings-webhook">{t('settings.src.webhook')}</label>
              <div className="row gap-2">
                <input id="settings-webhook" className="input grow num" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
                <Button icon={copied === 'yes' ? Check : Copy} onClick={copy}>{copied === 'yes' ? t('settings.src.copied') : t('settings.src.copy')}</Button>
              </div>
              <div className="settings-hint" role="status">{copied === 'fail' ? t('settings.src.copyFail') : t('settings.src.webhook.hint')}</div>
            </div>
            <p className="settings-hint">{t('settings.src.verified')}</p>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}><Button variant="ghost" onClick={close}>{t('common.done')}</Button></div>
      </div>
    </Overlay>
  )
}
