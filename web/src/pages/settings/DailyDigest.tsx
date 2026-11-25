/** Settings → Daily journal: one Core-owned schedule (time + enabled); the Chief runtime polls it and injects a hidden prompt. */
import { useEffect, useState } from 'react'
import { CalendarClock } from 'lucide-react'
import { getHub, HubClient, isApiError } from '../../lib/api'
import { useLiveMode } from '../../lib/api/hub'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { Card, SectionHeader, Switch } from '../../ui'

interface Settings { enabled: boolean; localTime: string; timezone: string; lastRunDate: string | null }

const client = () => new HubClient({ hub: () => getHub() ?? null })

export function DailyDigestSettings() {
  const t = useT()
  const live = useLiveMode()
  const toast = useStore().toast
  const [s, setS] = useState<Settings | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (!live || !getHub()) return
    let stop = false
    void client().request<Settings>('GET', '/api/v1/daily-digest').then((v) => { if (!stop) { setS(v); setError(false) } }).catch(() => { if (!stop) setError(true) })
    return () => { stop = true }
  }, [live])

  const localTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone

  const patch = async (p: Partial<Settings>) => {
    if (!s || saving) return
    const prev = s
    const next = { ...s, ...p }
    setS(next); setSaving(true)
    try {
      const v = await client().request<Settings>('PATCH', '/api/v1/daily-digest', { body: p })
      setS(v); toast(t('settings.daily.saved'), { tone: 'ok' })
    } catch (e) {
      setS(prev)
      toast(t('settings.daily.failed') + (isApiError(e) ? ` · ${e.code}` : ''), { tone: 'danger' })
    } finally { setSaving(false) }
  }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <SectionHeader title={t('settings.daily.title')} sub={t('settings.daily.sub')} />
        {!live ? <p className="settings-hint">{t('settings.daily.liveOnly')}</p> : error ? <p className="settings-hint">{t('settings.daily.loadFailed')}</p> : !s ? <p className="settings-hint">{t('common.loading')}</p> : (
          <>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.daily.enable')}</span>
                <span className="settings-hint">{t('settings.daily.enableHint')}</span>
              </div>
              <div className="settings-row-ctl"><Switch checked={s.enabled} onChange={(v) => void patch({ enabled: v, timezone: localTz() })} label={t('settings.daily.enable')} /></div>
            </div>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label"><CalendarClock size={14} aria-hidden />{t('settings.daily.time')}</span>
                <span className="settings-hint">{t('settings.daily.timezone', { tz: s.timezone })}</span>
              </div>
              <div className="settings-row-ctl">
                <input className="input" type="time" value={s.localTime} disabled={saving}
                  aria-label={t('settings.daily.time')}
                  onChange={(e) => void patch({ localTime: e.target.value, timezone: localTz() })} />
              </div>
            </div>
            <p className="settings-hint">{t('settings.daily.resultHint', { date: new Date().toLocaleDateString('en-CA') })}</p>
          </>
        )}
      </Card>
    </div>
  )
}
