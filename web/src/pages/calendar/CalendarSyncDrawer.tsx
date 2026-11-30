/**
 * External calendar sync drawer / panel (`ICS`, `CalDAV`, `Feishu / Lark`).
 * Rendered inside Calendar (`side.kind === 'sync'`) and never fakes syncs in demo/offline mode.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { CloudOff, LogIn } from 'lucide-react'
import { AlertTriangle, CalendarDays, Globe, RefreshCw, Trash2 } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError, type ApiError } from '../../lib/api/client'
import { relTime } from '../../lib/format'
import { openExternal } from '../../lib/native'
import { BrandIcon, Button, Card, ConfirmDialog, Dot, EmptyState, IconButton, Segmented, SelectField, Switch, cx } from '../../ui'
import { docSync } from '../../features/live/docSync'
import { errText } from '../../features/live/errors'
import { sourcesApi, type InfoSource } from '../../lib/api/sources'
import {
  calendarSyncApi,
  normalizeCalendarInputUrl,
  type CalSyncDirection,
  type CalSyncStatus,
  type CalendarConnection,
  type CalendarSyncConflict,
} from '../../lib/api/calendarSync'
import { CalendarConflictCard } from './CalendarConflictCard'

type ProviderTab = 'ics' | 'caldav' | 'feishu'

function dotStateOf(status: CalSyncStatus): 'ok' | 'working' | 'warn' | 'danger' | 'offline' {
  switch (status) {
    case 'connected':
    case 'active':
    case 'idle':
      return 'ok'
    case 'syncing':
      return 'working'
    case 'auth_required':
      return 'warn'
    case 'error':
      return 'danger'
    case 'paused':
      return 'offline'
  }
}

function isValidCalUrl(raw: string): boolean {
  const norm = normalizeCalendarInputUrl(raw)
  try {
    const u = new URL(norm)
    if (u.protocol === 'https:') return true
    if (u.protocol === 'http:') return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]'
    return false
  } catch {
    return false
  }
}

export function CalendarSyncDrawer({
  live,
  accounts,
  conflicts,
  loading,
  error,
  onRefresh,
  onGoServer,
}: {
  live: boolean
  accounts: CalendarConnection[]
  conflicts: CalendarSyncConflict[]
  loading: boolean
  error: ApiError | null
  onRefresh: () => Promise<void>
  onGoServer?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const id = useId()

  const [tab, setTab] = useState<ProviderTab>('ics')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [direction, setDirection] = useState<CalSyncDirection>('bidirectional')
  const [pollIntervalSec, setPollIntervalSec] = useState(900)
  const [bearerToken, setBearerToken] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [region, setRegion] = useState<'feishu' | 'lark'>('feishu')
  const [calendarId, setCalendarId] = useState('primary')
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [reuseSourceId, setReuseSourceId] = useState('')
  const [feishuSources, setFeishuSources] = useState<InfoSource[]>([])
  const [oauthState, setOauthState] = useState<'idle' | 'waiting' | 'done'>('idle')
  const [oauthAccount, setOauthAccount] = useState('')
  const [claimToken, setClaimToken] = useState('')
  const oauthPollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const [formErr, setFormErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [rowErr, setRowErr] = useState<Record<string, string>>({})
  const [deleteTarget, setDeleteTarget] = useState<CalendarConnection | null>(null)

  useEffect(() => {
    if (!live || tab !== 'feishu') return
    let dead = false
    void sourcesApi.list().then((r) => {
      if (!dead) setFeishuSources(r.sources.filter((s) => s.kind === 'feishu'))
    }).catch(() => undefined)
    return () => { dead = true }
  }, [live, tab])

  useEffect(() => () => {
    if (oauthPollRef.current !== null) clearInterval(oauthPollRef.current)
  }, [])

  if (!live) {
    return (
      <div className="cal-sync-offline">
        <EmptyState
          icon={CloudOff}
          title={t('calendar.sync.title')}
          body={t('calendar.sync.offlineHint')}
          action={onGoServer ? <Button variant="secondary" onClick={onGoServer}>{t('calendar.sync.openServer')}</Button> : undefined}
        />
      </div>
    )
  }

  const startFeishuOAuth = async (): Promise<void> => {
    setFormErr(null)
    if (oauthPollRef.current !== null) { clearInterval(oauthPollRef.current); oauthPollRef.current = null }
    try {
      const started = await sourcesApi.startOAuth(region, { scopes: 'calendar' })
      setOauthState('waiting')
      if (window.aaNative) {
        await openExternal(started.authorizeUrl)
      } else {
        window.open(started.authorizeUrl, 'aa_cal_oauth', 'width=540,height=680')
      }
      const deadline = Date.now() + 5 * 60_000
      oauthPollRef.current = setInterval(() => {
        if (Date.now() > deadline) {
          if (oauthPollRef.current !== null) { clearInterval(oauthPollRef.current); oauthPollRef.current = null }
          setOauthState('idle')
          return
        }
        void sourcesApi.pollOAuthSession(started.sessionId).then((res) => {
          if (res.status === 'completed') {
            if (oauthPollRef.current !== null) { clearInterval(oauthPollRef.current); oauthPollRef.current = null }
            setOauthState('done')
            setClaimToken(res.claimToken ?? '')
            setOauthAccount(res.accountLabel ?? region)
            if (!name.trim() && res.accountLabel) setName(res.accountLabel)
          } else if (res.status === 'error' || res.status === 'expired') {
            if (oauthPollRef.current !== null) { clearInterval(oauthPollRef.current); oauthPollRef.current = null }
            setOauthState('idle')
            setFormErr(res.errorMessage || errText(t, res.errorCode ?? 'E_CONNECTOR_AUTH'))
          }
        }).catch(() => undefined)
      }, 1500)
    } catch (e) {
      setOauthState('idle')
      setFormErr(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
    }
  }

  const handleCreate = async (ev: React.FormEvent): Promise<void> => {
    ev.preventDefault()
    setFormErr(null)
    const cleanName = name.trim()
    if (!cleanName) { setFormErr(t('calendar.sync.errName')); return }

    if (tab === 'ics') {
      if (!isValidCalUrl(url)) { setFormErr(t('calendar.sync.errUrl')); return }
      setSaving(true)
      try {
        await calendarSyncApi.createConnection({
          provider: 'ics',
          name: cleanName,
          url: normalizeCalendarInputUrl(url),
          direction: 'pull',
          pollIntervalSec,
          ...(bearerToken.trim() ? { credentials: { bearerToken: bearerToken.trim() } } : {}),
        })
        setName(''); setUrl(''); setBearerToken('')
        await docSync.hydrate().catch(() => undefined)
        await onRefresh()
      } catch (e) {
        setFormErr(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
      } finally {
        setSaving(false)
      }
      return
    }

    if (tab === 'caldav') {
      if (!isValidCalUrl(url)) { setFormErr(t('calendar.sync.errUrl')); return }
      if (!username.trim() || !password) { setFormErr(t('calendar.sync.errCaldavCreds')); return }
      setSaving(true)
      try {
        await calendarSyncApi.createConnection({
          provider: 'caldav',
          name: cleanName,
          url: normalizeCalendarInputUrl(url),
          direction,
          pollIntervalSec,
          credentials: { username: username.trim(), password },
        })
        setName(''); setUrl(''); setUsername(''); setPassword('')
        await docSync.hydrate().catch(() => undefined)
        await onRefresh()
      } catch (e) {
        setFormErr(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
      } finally {
        setSaving(false)
      }
      return
    }

    const hasReuse = reuseSourceId.trim() !== ''
    const hasOAuth = claimToken.trim() !== ''
    const hasAppCreds = appId.trim() !== '' && appSecret.trim() !== ''
    if (!hasReuse && !hasOAuth && !hasAppCreds) {
      setFormErr(t('calendar.sync.errFeishuAuth'))
      return
    }
    setSaving(true)
    try {
      await calendarSyncApi.createConnection({
        provider: 'feishu',
        name: cleanName,
        calendarId: calendarId.trim() || 'primary',
        ...(hasReuse ? { sourceId: reuseSourceId.trim() } : {}),
        direction,
        pollIntervalSec,
        credentials: {
          ...(hasOAuth ? { claimToken: claimToken.trim() } : {}),
          ...(hasAppCreds ? { appId: appId.trim(), appSecret: appSecret.trim() } : {}),
          ...(region === 'lark' ? { apiBase: 'https://open.larksuite.com' } : {}),
        },
      })
      setName(''); setAppId(''); setAppSecret(''); setClaimToken(''); setOauthState('idle'); setOauthAccount(''); setReuseSourceId('')
      await docSync.hydrate().catch(() => undefined)
      await onRefresh()
    } catch (e) {
      setFormErr(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
    } finally {
      setSaving(false)
    }
  }

  const runSync = async (acc: CalendarConnection): Promise<void> => {
    setSyncingId(acc.id)
    setRowErr((m) => { const n = { ...m }; delete n[acc.id]; return n })
    try {
      const r = await calendarSyncApi.syncNow(acc.id)
      await docSync.hydrate().catch(() => undefined)
      await onRefresh()
      toast(t('calendar.sync.syncedToast', { name: acc.name, pulled: r.pulled, pushed: r.pushed }), { tone: 'ok' })
    } catch (e) {
      const code = isApiError(e) ? e.code : 'E_NETWORK'
      setRowErr((m) => ({ ...m, [acc.id]: errText(t, code) }))
    } finally {
      setSyncingId(null)
    }
  }

  const togglePause = async (acc: CalendarConnection, nextPaused: boolean): Promise<void> => {
    setRowErr((m) => { const n = { ...m }; delete n[acc.id]; return n })
    try {
      await calendarSyncApi.patchConnection(acc.id, { paused: nextPaused })
      await onRefresh()
    } catch (e) {
      const code = isApiError(e) ? e.code : 'E_NETWORK'
      setRowErr((m) => ({ ...m, [acc.id]: errText(t, code) }))
    }
  }

  const confirmDelete = async (): Promise<void> => {
    const target = deleteTarget
    if (!target) return
    try {
      await calendarSyncApi.removeConnection(target.id)
      await onRefresh()
    } catch (e) {
      const code = isApiError(e) ? e.code : 'E_NETWORK'
      setRowErr((m) => ({ ...m, [target.id]: errText(t, code) }))
    }
  }

  return (
    <div className="stack gap-5 cal-sync-drawer">
      {error && (
        <div className="calendar-err" role="alert">
          <AlertTriangle size={14} aria-hidden />
          <span>{errText(t, error.code)}</span>
        </div>
      )}

      {conflicts.length > 0 && (
        <section className="stack gap-3" aria-label={t('calendar.sync.conflictsTitle')}>
          <div className="row between gap-2">
            <h4 className="cal-sync-sec-h">{t('calendar.sync.conflictsTitle')}</h4>
            <span className="badge badge-alert">{conflicts.length}</span>
          </div>
          {conflicts.map((c) => (
            <CalendarConflictCard key={c.id} conflict={c} onResolved={onRefresh} />
          ))}
        </section>
      )}

      <section className="stack gap-3" aria-label={t('calendar.sync.title')}>
        {loading && accounts.length === 0 ? (
          <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('calendar.sync.syncing')}</p>
        ) : accounts.length === 0 ? (
          <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('calendar.sync.empty')}</p>
        ) : accounts.map((acc) => {
          const busy = syncingId === acc.id
          const errMsg = rowErr[acc.id] ?? (acc.lastErrorCode ? errText(t, acc.lastErrorCode) : acc.lastError)
          return (
            <Card key={acc.id} className="cal-sync-acc">
              <div className="row between gap-2">
                <div className="row gap-2 min-w-0">
                  {acc.provider === 'feishu' || acc.provider === 'lark'
                    ? <BrandIcon brand="feishu" variant="mono" size={16} />
                    : acc.provider === 'ics'
                      ? <CalendarDays size={16} aria-hidden />
                      : <Globe size={16} aria-hidden />}
                  <strong className="cal-sync-acc-name clamp-1">{acc.name}</strong>
                </div>
                <Switch
                  checked={!acc.paused}
                  onChange={(on) => void togglePause(acc, !on)}
                  label={t('calendar.sync.pause')}
                />
              </div>

              <div className="cal-sync-acc-meta">
                <span>{t(`calendar.sync.provider.${acc.provider}`)}</span>
                <span>·</span>
                <span>{t(`calendar.sync.dir.${acc.direction}`)}</span>
                <span>·</span>
                <span className="row gap-1">
                  <Dot state={dotStateOf(acc.status)} />
                  <span>{t(`calendar.sync.status.${acc.status}`)}</span>
                </span>
              </div>

              <div className="faint" style={{ fontSize: 'var(--fs-xs)' }}>
                {acc.lastSyncAt
                  ? t('calendar.sync.lastAt', { when: relTime(new Date(acc.lastSyncAt).toISOString(), lang) })
                  : t('calendar.sync.never')}
              </div>

              {errMsg && (
                <div className="calendar-err" role="alert">
                  <AlertTriangle size={14} aria-hidden />
                  <span>{errMsg}</span>
                </div>
              )}

              <div className="row between gap-2">
                <Button size="sm" variant="secondary" icon={RefreshCw} disabled={busy || acc.paused} onClick={() => void runSync(acc)}>
                  {busy ? t('calendar.sync.syncing') : t('calendar.sync.now')}
                </Button>
                <IconButton icon={Trash2} label={t('calendar.sync.delete')} onClick={() => setDeleteTarget(acc)} />
              </div>
            </Card>
          )
        })}
      </section>

      <section className="stack gap-3 cal-sync-add" aria-label={t('calendar.sync.add')}>
        <h4 className="cal-sync-sec-h">{t('calendar.sync.add')}</h4>
        <Segmented<ProviderTab>
          label={t('calendar.sync.add')}
          value={tab}
          onChange={(next) => { setTab(next); setFormErr(null) }}
          options={[
            { value: 'ics', label: t('calendar.sync.tab.ics') },
            { value: 'caldav', label: t('calendar.sync.tab.caldav') },
            { value: 'feishu', label: t('calendar.sync.tab.feishu') },
          ]}
        />

        <form className="stack gap-3" onSubmit={(e) => void handleCreate(e)} noValidate>
          <div>
            <label className="field-label" htmlFor={`${id}-name`}>{t('calendar.sync.name')}</label>
            <input
              id={`${id}-name`}
              className="input"
              value={name}
              onChange={(e) => { setName(e.target.value); setFormErr(null) }}
              placeholder={t('calendar.sync.namePh')}
              autoComplete="off"
            />
          </div>

          {tab === 'ics' && (
            <>
              <div>
                <label className="field-label" htmlFor={`${id}-ics-url`}>{t('calendar.sync.url')}</label>
                <input
                  id={`${id}-ics-url`}
                  type="url"
                  className="input"
                  value={url}
                  onChange={(e) => { setUrl(e.target.value); setFormErr(null) }}
                  placeholder={t('calendar.sync.urlPh.ics')}
                  autoComplete="off"
                />
              </div>
              <div>
                <label className="field-label" htmlFor={`${id}-ics-tok`}>{t('calendar.sync.bearer')}</label>
                <input
                  id={`${id}-ics-tok`}
                  type="password"
                  className="input"
                  value={bearerToken}
                  onChange={(e) => setBearerToken(e.target.value)}
                  autoComplete="off"
                />
              </div>
            </>
          )}

          {tab === 'caldav' && (
            <>
              <div>
                <label className="field-label" htmlFor={`${id}-dav-url`}>{t('calendar.sync.url')}</label>
                <input
                  id={`${id}-dav-url`}
                  type="url"
                  className="input"
                  value={url}
                  onChange={(e) => { setUrl(e.target.value); setFormErr(null) }}
                  placeholder={t('calendar.sync.urlPh.caldav')}
                  autoComplete="off"
                />
                <p className="field-hint">{t('calendar.sync.caldavHint')}</p>
              </div>
              <div className="cal-sync-pair">
                <div>
                  <label className="field-label" htmlFor={`${id}-dav-user`}>{t('calendar.sync.username')}</label>
                  <input
                    id={`${id}-dav-user`}
                    className="input"
                    value={username}
                    onChange={(e) => { setUsername(e.target.value); setFormErr(null) }}
                    autoComplete="username"
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor={`${id}-dav-pass`}>{t('calendar.sync.password')}</label>
                  <input
                    id={`${id}-dav-pass`}
                    type="password"
                    className="input"
                    value={password}
                    onChange={(e) => { setPassword(e.target.value); setFormErr(null) }}
                    autoComplete="new-password"
                  />
                </div>
              </div>
            </>
          )}

          {tab === 'feishu' && (
            <>
              <div>
                <label className="field-label" htmlFor={`${id}-fs-region`}>{t('calendar.sync.region')}</label>
                <SelectField
                  id={`${id}-fs-region`}
                  value={region}
                  ariaLabel={t('calendar.sync.region')}
                  sheetTitle={t('calendar.sync.region')}
                  options={[
                    { value: 'feishu', label: t('calendar.feishu') },
                    { value: 'lark', label: t('calendar.lark') },
                  ]}
                  onChange={(v) => setRegion(v === 'lark' ? 'lark' : 'feishu')}
                />
              </div>

              {feishuSources.length > 0 && (
                <div>
                  <label className="field-label" htmlFor={`${id}-fs-src`}>{t('calendar.sync.reuseSource')}</label>
                  <SelectField
                    id={`${id}-fs-src`}
                    value={reuseSourceId}
                    ariaLabel={t('calendar.sync.reuseSource')}
                    sheetTitle={t('calendar.sync.reuseSource')}
                    options={[
                      { value: '', label: t('calendar.sync.reuseNone') },
                      ...feishuSources.map((s) => ({ value: s.id, label: s.name, hint: s.accountLabel || undefined })),
                    ]}
                    onChange={(v) => { setReuseSourceId(v); setFormErr(null) }}
                  />
                </div>
              )}

              {!reuseSourceId && (
                <div className="stack gap-2">
                  <Button type="button" variant="secondary" icon={LogIn} onClick={() => void startFeishuOAuth()} disabled={oauthState === 'waiting'}>
                    {oauthState === 'waiting' ? t('calendar.sync.oauthWaiting') : t('calendar.sync.connectOAuth')}
                  </Button>
                  {oauthState === 'done' && oauthAccount && (
                    <p className="field-hint" style={{ color: 'var(--ok)' }}>{t('calendar.sync.oauthDone', { account: oauthAccount })}</p>
                  )}
                  <p className="field-hint">{t('calendar.sync.manualCreds')}</p>
                  <div className="cal-sync-pair">
                    <div>
                      <label className="field-label" htmlFor={`${id}-fs-appid`}>{t('calendar.sync.appId')}</label>
                      <input id={`${id}-fs-appid`} className="input" value={appId} onChange={(e) => { setAppId(e.target.value); setFormErr(null) }} autoComplete="off" />
                    </div>
                    <div>
                      <label className="field-label" htmlFor={`${id}-fs-appsec`}>{t('calendar.sync.appSecret')}</label>
                      <input id={`${id}-fs-appsec`} type="password" className="input" value={appSecret} onChange={(e) => { setAppSecret(e.target.value); setFormErr(null) }} autoComplete="off" />
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="field-label" htmlFor={`${id}-fs-calid`}>{t('calendar.sync.calendarId')}</label>
                <input id={`${id}-fs-calid`} className="input" value={calendarId} onChange={(e) => setCalendarId(e.target.value)} autoComplete="off" />
              </div>
            </>
          )}

          <div className={cx(tab === 'ics' ? '' : 'cal-sync-pair')}>
            {tab !== 'ics' && (
              <div>
                <label className="field-label" htmlFor={`${id}-dir`}>{t('calendar.sync.dir.label')}</label>
                <SelectField
                  id={`${id}-dir`}
                  value={direction}
                  ariaLabel={t('calendar.sync.dir.label')}
                  sheetTitle={t('calendar.sync.dir.label')}
                  options={[
                    { value: 'bidirectional', label: t('calendar.sync.dir.bidirectional') },
                    { value: 'pull', label: t('calendar.sync.dir.pull') },
                  ]}
                  onChange={(v) => setDirection(v === 'pull' ? 'pull' : 'bidirectional')}
                />
              </div>
            )}
            <div>
              <label className="field-label" htmlFor={`${id}-int`}>{t('calendar.sync.interval')}</label>
              <SelectField
                id={`${id}-int`}
                value={String(pollIntervalSec)}
                ariaLabel={t('calendar.sync.interval')}
                sheetTitle={t('calendar.sync.interval')}
                options={[
                  { value: '300', label: t('calendar.sync.interval.5m') },
                  { value: '900', label: t('calendar.sync.interval.15m') },
                  { value: '1800', label: t('calendar.sync.interval.30m') },
                  { value: '3600', label: t('calendar.sync.interval.1h') },
                ]}
                onChange={(v) => setPollIntervalSec(Number(v) || 900)}
              />
            </div>
          </div>

          {formErr && (
            <div className="calendar-err" role="alert">
              <AlertTriangle size={14} aria-hidden />
              <span>{formErr}</span>
            </div>
          )}

          <div>
            <Button variant="primary" type="submit" disabled={saving}>
              {saving ? t('calendar.sync.saving') : t('calendar.sync.submit')}
            </Button>
          </div>
        </form>
      </section>

      <ConfirmDialog
        open={deleteTarget !== null}
        danger
        title={t('calendar.sync.delete')}
        body={t('calendar.sync.deleteConfirm', { name: deleteTarget?.name ?? '' })}
        confirmLabel={t('calendar.sync.delete')}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  )
}
