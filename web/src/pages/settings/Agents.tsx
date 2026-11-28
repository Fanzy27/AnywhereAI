/** Settings > Agents: real model API config (desktop), connected live agents & bot management, and local CLI scan (desktop). No fake local-only model/budget cards. */
import { useEffect, useState } from 'react'
import { Cloud, PlugZap } from 'lucide-react'
import { RefreshCw, Trash2 } from '../../ui/icons'
import type { PageProps } from '../../App'
import { AgentTile, Button, Card, ConfirmDialog, StatusLabel, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { setupValue, type ScanAgent } from '../../lib/setup'
import { useLiveMode, hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { wireAgentId } from '../../lib/api/mappers'
import { useMonitor } from '../../lib/api/monitor'
import { isBuiltinWorkerBot } from '../../features/chat/botUi'
import { useLiveAgents } from '../../features/live/useLive'
import { errText } from '../../features/live/errors'
import { ModelConfiguration } from './ModelConfiguration'

export function Agents({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const liveAgents = useLiveAgents()
  const monitorAgentId = useMonitor().data?.agentId ?? null

  const [scan, setScan] = useState<ScanAgent[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [manageBusy, setManageBusy] = useState(false)
  const [botDeleteTarget, setBotDeleteTarget] = useState<{ id: string; name: string; deviceId?: string; agentId: string } | null>(null)
  const [disconnectTarget, setDisconnectTarget] = useState<{ name: string; engine: string } | null>(null)
  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)

  const refresh = async () => {
    if (!window.aaSetup) return
    try { setScan(await setupValue(window.aaSetup.scanAgents())) }
    catch { setError(t('chat.init.failed')) }
  }
  useEffect(() => { void refresh() }, [])

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => { if (alive && r.ok && r.value.deviceId) setLocalDeviceId(r.value.deviceId) }).catch(() => undefined)
    return () => { alive = false }
  }, [])

  const enable = async () => {
    if (!window.aaSetup || busy) return
    setBusy(true); setError('')
    try {
      const ids = scan.filter((a) => a.installed && a.selected).map((a) => a.id)
      await setupValue(window.aaSetup.enableAgents({ ids }))
      await refresh()
      await liveAgents.refresh()
      toast(t('first.agents.connected', { n: ids.length }), { tone: 'ok' })
    } catch { setError(t('chat.init.failed')) } finally { setBusy(false) }
  }

  const confirmDeleteBot = async () => {
    const target = botDeleteTarget
    if (!target || manageBusy) return
    setManageBusy(true)
    try {
      await hubClient.delete(`/api/v1/bots/${encodeURIComponent(target.agentId)}`, { query: target.deviceId ? { deviceId: target.deviceId } : undefined })
      toast(t('chat.bot.deleted'))
      setBotDeleteTarget(null)
      await liveAgents.refresh()
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : 'E_INTERNAL'), { tone: 'danger' })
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
    } catch (e) {
      toast(errText(t, isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_INTERNAL')), { tone: 'danger' })
    } finally { setManageBusy(false) }
  }

  const manageRow = (a: (typeof liveAgents.data)[number]): { kind: string; action?: 'delete' | 'disconnect'; engine?: string } => {
    if (a.kind === 'super') return { kind: t('settings.agents.kind.super') }
    if (a.kind === 'server-bot') return { kind: t('settings.agents.kind.serverBot'), ...(isBuiltinWorkerBot(a, monitorAgentId) ? {} : { action: 'delete' as const }) }
    const engine = a.id.split(':').pop() ?? a.id
    const isLocalCli = (a.kind === 'cli' || a.kind === 'device-bot') && !!localDeviceId && a.deviceId === localDeviceId && (engine === 'claude' || engine === 'codex')
    return { kind: t(`settings.agents.kind.${a.kind}`), ...(isLocalCli ? { action: 'disconnect' as const, engine } : {}) }
  }

  return (
    <div className="settings-stack">
      <ModelConfiguration />

      {liveOn ? (
        <Card className="settings-card">
          <div className="row between gap-3">
            <h3>{t('settings.agents.manage.title')}</h3>
            {liveAgents.loading && <span className="settings-hint">{t('common.loading')}</span>}
          </div>
          <p className="settings-hint">{t('settings.agents.manage.hint')}</p>
          {!liveAgents.loading && liveAgents.data.length === 0 && <p className="settings-hint">{t('settings.agents.manage.empty')}</p>}
          {liveAgents.data.map((a) => {
            const row = manageRow(a)
            return (
              <div key={a.id} className="settings-agent-manage">
                <AgentTile agent={a} />
                <span className="grow stack">
                  <span className="row gap-2 wrap"><span className="clamp-1">{a.name}</span><span className="settings-hint">{row.kind}</span></span>
                  <span className="row gap-2 wrap settings-hint"><StatusLabel state={a.state} kind="agent" />{(a.deviceName ?? a.deviceId) ? <><span>·</span><span>{a.deviceName ?? a.deviceId}</span></> : null}</span>
                </span>
                {row.action === 'delete' && (
                  <Button variant="danger" size="sm" icon={Trash2} disabled={manageBusy}
                    onClick={() => setBotDeleteTarget({ id: a.id, name: a.name, ...(a.deviceId ? { deviceId: a.deviceId } : {}), agentId: a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id })}>
                    {t('chat.bot.delete')}
                  </Button>
                )}
                {row.action === 'disconnect' && (
                  <Button variant="ghost" size="sm" icon={PlugZap} disabled={manageBusy}
                    onClick={() => setDisconnectTarget({ name: a.name, engine: row.engine ?? '' })}>
                    {t('chat.agent.disconnect')}
                  </Button>
                )}
              </div>
            )
          })}
        </Card>
      ) : (
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.agents.offline.title')}</strong>
            <p className="settings-hint">{t('settings.agents.offline.body')}</p>
          </div>
          {go && <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button>}
        </div>
      )}

      {window.aaSetup && (
        <Card className="settings-card">
          <div className="row between gap-3">
            <h3>{t('chat.init.title')}</h3>
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={busy} onClick={() => void refresh()}>{t('first.agents.scan')}</Button>
          </div>
          <p className="settings-hint">{t('chat.init.hint')}</p>
          <div className="settings-cli-list">
            {scan.map((a) => {
              const dshLocked = a.id === 'dsh' && a.configured && !!a.selected
              return (
                <label key={a.id} className={cx('settings-cli-row', !a.installed && 'is-absent')}>
                  <input
                    type="checkbox"
                    checked={!!a.selected}
                    disabled={!a.installed || busy || dshLocked}
                    onChange={(e) => setScan((s) => s.map((x) => x.id === a.id ? { ...x, selected: e.target.checked } : x))}
                  />
                  <span className="grow clamp-1">{a.name}{a.version ? ` · ${a.version}` : ''}</span>
                  <span className="settings-hint">{t(!a.installed ? 'chat.init.absent' : a.readiness === 'needs_login' ? 'chat.init.login' : a.selected ? 'chat.init.selected' : 'chat.init.available')}</span>
                </label>
              )
            })}
          </div>
          {error && <p className="settings-err" role="alert">{error}</p>}
          <div><Button variant="primary" disabled={busy} onClick={() => void enable()}>{t('chat.init.connect')}</Button></div>
        </Card>
      )}

      <ConfirmDialog open={botDeleteTarget !== null} danger title={t('chat.bot.delete.title')}
        body={t('chat.bot.delete.body', { name: botDeleteTarget?.name ?? '' })} confirmLabel={manageBusy ? t('chat.bot.deleting') : t('chat.bot.delete')}
        onConfirm={() => { if (!manageBusy) void confirmDeleteBot() }} onClose={() => { if (!manageBusy) setBotDeleteTarget(null) }} />
      <ConfirmDialog open={disconnectTarget !== null} danger title={t('chat.agent.disconnect.title')}
        body={t('chat.agent.disconnect.body', { name: disconnectTarget?.name ?? '' })} confirmLabel={manageBusy ? t('chat.agent.disconnecting') : t('chat.agent.disconnect')}
        onConfirm={() => { if (!manageBusy) void confirmDisconnect() }} onClose={() => { if (!manageBusy) setDisconnectTarget(null) }} />
    </div>
  )
}
