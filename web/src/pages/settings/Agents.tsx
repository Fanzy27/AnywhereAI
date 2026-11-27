import { useEffect, useState } from 'react'
import { PlugZap } from 'lucide-react'
import { Bot, Trash2 } from '../../ui/icons'
import { AgentTile, Button, Card, ConfirmDialog, Progress, StatusLabel } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { setPrefs, usePrefs } from './prefs'
import { Advanced, Row } from './shared'
import { setupValue, type ScanAgent } from '../../lib/setup'
import { useLiveMode, hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { wireAgentId } from '../../lib/api/mappers'
import { useLiveAgents } from '../../features/live/useLive'
import { errText } from '../../features/live/errors'

const MODELS = ['deepseek-v4', 'deepseek-v4-flash', 'claude', 'ccgw'] as const
import { ModelConfiguration } from './ModelConfiguration'

const DEFAULT_BUDGET = 100000

export function Agents() {
  const t = useT()
  const { agents } = useStore()
  const [scan, setScan] = useState<ScanAgent[]>([]), [busy,setBusy]=useState(false), [error,setError]=useState('')
  const refresh = async () => { if (!window.aaSetup) return; try {setScan(await setupValue(window.aaSetup.scanAgents()))} catch {setError(t('chat.init.failed'))} }
  useEffect(()=>{void refresh()},[])
  const enable = async () => {
    if (!window.aaSetup || busy) return
    setBusy(true);setError('')
    try {
      await setupValue(window.aaSetup.enableAgents({ids:scan.filter(a=>a.installed && a.selected).map(a=>a.id)}))
      await refresh()
    } catch {setError(t('chat.init.failed'))} finally {setBusy(false)}
  }
  const p = usePrefs()
  const liveOn = useLiveMode()
  const liveAgents = useLiveAgents()
  const { toast } = useStore()
  const [manageBusy, setManageBusy] = useState(false)
  const [botDeleteTarget, setBotDeleteTarget] = useState<{ id: string; name: string; deviceId?: string; agentId: string } | null>(null)
  const [disconnectTarget, setDisconnectTarget] = useState<{ name: string; engine: string } | null>(null)
  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => { if (alive && r.ok && r.value.deviceId) setLocalDeviceId(r.value.deviceId) }).catch(() => undefined)
    return () => { alive = false }
  }, [])
  const confirmDeleteBot = async () => {
    const target = botDeleteTarget
    if (!target || manageBusy) return
    setManageBusy(true)
    try {
      await hubClient.delete(`/api/v1/bots/${encodeURIComponent(target.agentId)}`, { query: target.deviceId ? { deviceId: target.deviceId } : undefined })
      toast(t('chat.bot.deleted'))
      setBotDeleteTarget(null)
      await liveAgents.refresh()
    } catch (error) {
      toast(errText(t, isApiError(error) ? error.code : 'E_INTERNAL'), { tone: 'danger' })
    } finally { setManageBusy(false) }
  }
  const confirmDisconnect = async () => {
    const target = disconnectTarget
    if (!target || manageBusy) return
    if (!window.aaSetup) { toast(t('chat.agent.disconnect.unavailable'), { tone: 'danger' }); return }
    setManageBusy(true)
    try {
      await setupValue(window.aaSetup.disconnectAgent({ id: target.engine }))
      toast(t('chat.agent.disconnected'))
      setDisconnectTarget(null)
      await liveAgents.refresh()
    } catch (error) {
      toast(errText(t, isApiError(error) ? error.code : (error instanceof Error && /^E_/.test(error.message) ? error.message : 'E_INTERNAL')), { tone: 'danger' })
    } finally { setManageBusy(false) }
  }
  const manageRow = (a: (typeof liveAgents.data)[number]): { kind: string; action?: 'delete' | 'disconnect'; engine?: string } => {
    if (a.kind === 'super') return { kind: t('settings.agents.kind.super') }
    if (a.kind === 'server-bot') return { kind: t('settings.agents.kind.serverBot'), action: 'delete' }
    const engine = a.id.split(':').pop() ?? a.id
    const isLocalCli = (a.kind === 'cli' || a.kind === 'device-bot') && !!localDeviceId && a.deviceId === localDeviceId && (engine === 'claude' || engine === 'codex')
    return { kind: t(`settings.agents.kind.${a.kind}`), ...(isLocalCli ? { action: 'disconnect' as const, engine } : {}) }
  }
  return (
    <div className="settings-stack">
      <ModelConfiguration />
      {liveOn && <Card className="settings-card">
        <div className="row between gap-3"><h3>{t('settings.agents.manage.title')}</h3>{liveAgents.loading && <span className="settings-hint">{t('common.loading')}</span>}</div>
        <p className="settings-hint">{t('settings.agents.manage.hint')}</p>
        {!liveAgents.loading && liveAgents.data.length === 0 && <p className="settings-hint">{t('settings.agents.manage.empty')}</p>}
        {liveAgents.data.map((a) => {
          const row = manageRow(a)
          return <div key={a.id} className="settings-agent-manage">
            <AgentTile agent={a} />
            <span className="grow stack">
              <span className="row gap-2"><span className="clamp-1">{a.name}</span><span className="settings-hint">{row.kind}</span></span>
              <span className="row gap-2 settings-hint"><StatusLabel state={a.state} kind="agent" />{a.deviceName ?? a.deviceId ?? ''}</span>
            </span>
            {row.action === 'delete' && <Button variant="danger" size="sm" icon={Trash2} disabled={manageBusy}
              onClick={() => setBotDeleteTarget({ id: a.id, name: a.name, ...(a.deviceId ? { deviceId: a.deviceId } : {}), agentId: a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id })}>{t('chat.bot.delete')}</Button>}
            {row.action === 'disconnect' && <Button variant="ghost" size="sm" icon={PlugZap} disabled={manageBusy}
              onClick={() => setDisconnectTarget({ name: a.name, engine: row.engine ?? '' })}>{t('chat.agent.disconnect')}</Button>}
          </div>
        })}
      </Card>}
      {window.aaSetup && <Card className="settings-card"><h3>{t('chat.init.title')}</h3><p className="settings-hint">{t('chat.init.hint')}</p>
        {scan.map(a=><label key={a.id} className="row gap-2" style={{padding:'8px 0'}}><input type="checkbox" checked={!!a.selected} disabled={!a.installed || busy} onChange={e=>setScan(s=>s.map(x=>x.id===a.id?{...x,selected:e.target.checked}:x))} /><span className="grow">{a.name}{a.version ? ` · ${a.version}` : ''}</span><span className="settings-hint">{t(!a.installed ? 'chat.init.absent' : a.readiness==='needs_login' ? 'chat.init.login' : a.selected ? 'chat.init.selected' : 'chat.init.available')}</span></label>)}
        {error && <p role="alert">{error}</p>}<Button disabled={busy} onClick={()=>void enable()}>{t('chat.init.connect')}</Button>
      </Card>}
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
      <ConfirmDialog open={botDeleteTarget !== null} danger title={t('chat.bot.delete.title')}
        body={t('chat.bot.delete.body', { name: botDeleteTarget?.name ?? '' })} confirmLabel={manageBusy ? t('chat.bot.deleting') : t('chat.bot.delete')}
        onConfirm={() => { if (!manageBusy) void confirmDeleteBot() }} onClose={() => { if (!manageBusy) setBotDeleteTarget(null) }} />
      <ConfirmDialog open={disconnectTarget !== null} danger title={t('chat.agent.disconnect.title')}
        body={t('chat.agent.disconnect.body', { name: disconnectTarget?.name ?? '' })} confirmLabel={manageBusy ? t('chat.agent.disconnecting') : t('chat.agent.disconnect')}
        onConfirm={() => { if (!manageBusy) void confirmDisconnect() }} onClose={() => { if (!manageBusy) setDisconnectTarget(null) }} />
    </div>
  )
}
