import { useState } from 'react'
import { ChevronDown, KeyRound } from 'lucide-react'
import { AgentTile, Button, Card, Dot, Progress, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { setPrefs, usePrefs } from './prefs'
import { Advanced, Row, Saved } from './shared'

const MODELS = ['deepseek-v4', 'deepseek-v4-flash', 'claude', 'ccgw'] as const
const PROVIDERS = ['deepseek', 'anthropic', 'openai', 'ccgw'] as const
type Conn = 'idle' | 'testing' | 'ok' | 'fail'
const DEFAULT_BUDGET = 100000

export function Agents() {
  const t = useT()
  const { agents } = useStore()
  const p = usePrefs()
  return (
    <div className="settings-stack">
      <Providers />
      <div className="settings-agents">
        {agents.map((a) => {
          const model = p.models[a.id] ?? a.model
          const custom = !(MODELS as readonly string[]).includes(model)
          const budget = p.budgets[a.id] ?? DEFAULT_BUDGET
          const sel = `settings-model-${a.id}`
          return (
            <Card key={a.id} className="settings-card">
              <div className="row gap-3"><AgentTile agent={a} /><div className="grow stack"><h3 className="clamp-1">{a.name}</h3><span className="settings-hint">{a.role}</span></div></div>
              <Row label={t('settings.agents.model')} savedId={`model-${a.id}`} htmlFor={sel}>
                <select id={sel} className="select" value={model} onChange={(e) => setPrefs({ models: { ...p.models, [a.id]: e.target.value } }, `model-${a.id}`)}>
                  {custom && <option value={model}>{t('settings.agents.model.own', { name: model })}</option>}
                  {MODELS.map((m) => <option key={m} value={m}>{t(`settings.agents.model.${m}`)}</option>)}
                </select>
              </Row>
              <Advanced title={t('settings.advanced')}>
                <Row label={t('settings.agents.scope')} hint={t('settings.agents.scope.hint')}>
                  <dl className="settings-scope">
                    <dt>{t('settings.agents.scope.read')}</dt><dd><code>{a.docScope.read}</code></dd>
                    <dt>{t('settings.agents.scope.write')}</dt><dd><code>{a.docScope.write}</code></dd>
                  </dl>
                </Row>
                <Row label={t('settings.agents.budget')} hint={t('settings.agents.budget.hint', { used: a.tokensToday.toLocaleString(), cap: budget.toLocaleString() })} savedId={`budget-${a.id}`} htmlFor={`settings-budget-${a.id}`}>
                  <div className="stack gap-2" style={{ width: '100%' }}>
                    <input id={`settings-budget-${a.id}`} className="input num" type="number" inputMode="numeric" min={0} step={10000} value={budget}
                      onChange={(e) => setPrefs({ budgets: { ...p.budgets, [a.id]: Math.max(0, Number(e.target.value) || 0) } }, `budget-${a.id}`)} />
                    <Progress value={budget ? Math.min(1, a.tokensToday / budget) : 1} />
                  </div>
                </Row>
              </Advanced>
            </Card>
          )
        })}
      </div>
    </div>
  )
}

function Providers() {
  const t = useT()
  const p = usePrefs()
  const [open, setOpen] = useState(false)
  const [conn, setConn] = useState<Record<string, Conn>>({ deepseek: 'ok', anthropic: 'ok', ccgw: 'ok' })
  const [replacing, setReplacing] = useState<string | null>(null)
  const [draftKey, setDraftKey] = useState('')
  const ready = PROVIDERS.filter((k) => p.providers[k].keySet).length
  const test = (k: string) => {
    setConn((c) => ({ ...c, [k]: 'testing' }))
    window.setTimeout(() => setConn((c) => ({ ...c, [k]: getKey(k) ? 'ok' : 'fail' })), 700)
  }
  const getKey = (k: string) => p.providers[k]?.keySet
  const saveKey = (k: string) => {
    setPrefs({ providers: { ...p.providers, [k]: { ...p.providers[k], keySet: true } } }, `prov-${k}`)
    setReplacing(null); setDraftKey(''); setConn((c) => ({ ...c, [k]: 'idle' }))
  }
  return (
    <Card className="settings-dev" pad={false}>
      <button className="settings-dev-head" aria-expanded={open} aria-controls="settings-providers" onClick={() => setOpen(!open)}>
        <span className="tile tile-lg tile-accent" aria-hidden><KeyRound size={19} strokeWidth={1.75} /></span>
        <span className="grow stack"><span className="settings-dev-name">{t('settings.prov.title')}</span><span className="settings-hint">{t('settings.prov.sub', { n: ready, m: PROVIDERS.length })}</span></span>
        <ChevronDown size={18} strokeWidth={1.8} aria-hidden className={cx('settings-chev', open && 'is-open')} />
      </button>
      {open && (
        <div id="settings-providers" className="settings-dev-body">
          {PROVIDERS.map((k) => {
            const c = conn[k] ?? (p.providers[k].keySet ? 'idle' : 'fail')
            const status = !p.providers[k].keySet ? 'nokey' : c
            return (
              <div key={k} className="settings-prov">
                <div className="row between gap-3 wrap">
                  <h4 className="settings-prov-name">{t(`settings.prov.${k}`)}</h4>
                  <span className="row gap-2 settings-conn" role="status"><Dot state={status === 'ok' ? 'ok' : status === 'fail' || status === 'nokey' ? 'danger' : 'warn'} />{t(`settings.prov.status.${status}`)}</span>
                </div>
                <div><label className="field-label" htmlFor={`settings-url-${k}`}>{t('settings.prov.url')}</label>
                  <input id={`settings-url-${k}`} className="input num" inputMode="url" value={p.providers[k].url} onChange={(e) => setPrefs({ providers: { ...p.providers, [k]: { ...p.providers[k], url: e.target.value } } }, `prov-${k}`)} /></div>
                <div>
                  <span className="field-label" id={`settings-keylabel-${k}`}>{t('settings.prov.key')}</span>
                  {replacing === k ? (
                    <div className="row gap-2 wrap">
                      <input className="input grow" type="password" autoComplete="new-password" aria-labelledby={`settings-keylabel-${k}`} placeholder={t('settings.prov.key.placeholder')} value={draftKey} onChange={(e) => setDraftKey(e.target.value)} data-autofocus />
                      <Button disabled={!draftKey.trim()} onClick={() => saveKey(k)}>{t('settings.prov.key.save')}</Button>
                      <Button variant="ghost" onClick={() => { setReplacing(null); setDraftKey('') }}>{t('common.cancel')}</Button>
                    </div>
                  ) : (
                    <div className="row gap-2 between wrap">
                      <span className="settings-key">{p.providers[k].keySet ? t('settings.prov.key.set') : t('settings.prov.key.unset')}</span>
                      <Button size="sm" onClick={() => { setReplacing(k); setDraftKey('') }}>{p.providers[k].keySet ? t('settings.prov.key.replace') : t('settings.prov.key.add')}</Button>
                    </div>
                  )}
                </div>
                <div className="row gap-3 wrap">
                  <Button size="sm" disabled={c === 'testing'} onClick={() => test(k)}>{c === 'testing' ? t('settings.prov.testing') : t('settings.prov.test')}</Button>
                  {status === 'fail' && <span className="settings-err">{t('settings.prov.fail')}</span>}
                  {status === 'nokey' && <span className="settings-err">{t('settings.prov.nokey.hint')}</span>}
                  <Saved id={`prov-${k}`} />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Card>
  )
}
