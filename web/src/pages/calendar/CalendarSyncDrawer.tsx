/**
 * External calendar sync drawer / panel (`ICS`, `CalDAV`, `Feishu / Lark`).
 * Rendered inside Calendar (`side.kind === 'sync'`) and never fakes syncs in demo/offline mode.
 */
import { useEffect, useId, useState } from 'react'
import { CloudOff, Pencil } from 'lucide-react'
import { AlertTriangle, CalendarDays, Globe, RefreshCw, Trash2 } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError, type ApiError } from '../../lib/api/client'
import { relTime } from '../../lib/format'
import { BrandIcon, Button, Card, ConfirmDialog, Dot, EmptyState, IconButton, SecretInput, Segmented, SelectField, Switch, cx } from '../../ui'
import { docSync } from '../../features/live/docSync'
import { errText } from '../../features/live/errors'
import { sourcesApi, type InfoSource } from '../../lib/api/sources'
import {
  calendarSyncApi,
  type CalSyncDirection,
  type CalSyncStatus,
  type CalendarConnection,
  type CalendarSyncConflict,
  type PatchCalendarConnectionInput,
} from '../../lib/api/calendarSync'
import { buildCalendarSyncCreatePayload, isValidCalUrl, normalizeSyncUrl, safeIsoFromMs } from './cal-utils'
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

  const handleCreate = async (ev: React.FormEvent): Promise<void> => {
    ev.preventDefault()
    setFormErr(null)
    const built = buildCalendarSyncCreatePayload({
      tab,
      name,
      url,
      direction,
      pollIntervalSec,
      bearerToken,
      username,
      password,
      region,
      calendarId,
      appId,
      appSecret,
      reuseSourceId,
    })
    if (!built.ok) {
      setFormErr(t(built.errorKey))
      return
    }
    setSaving(true)
    try {
      await calendarSyncApi.createConnection(built.payload)
      setName('')
      if (tab === 'ics') { setUrl(''); setBearerToken('') }
      else if (tab === 'caldav') { setUrl(''); setUsername(''); setPassword('') }
      else { setAppId(''); setAppSecret(''); setReuseSourceId('') }
      await docSync.hydrate().catch(() => undefined)
      await onRefresh()
    } catch (e) {
      setFormErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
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

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editUrl, setEditUrl] = useState('')
  const [editCalendarId, setEditCalendarId] = useState('')
  const [editDirection, setEditDirection] = useState<CalSyncDirection>('bidirectional')
  const [editPushLocal, setEditPushLocal] = useState(false)
  const [editInterval, setEditInterval] = useState(900)
  const [editReuseSourceId, setEditReuseSourceId] = useState('')
  const [editUser, setEditUser] = useState('')
  const [editSecret, setEditSecret] = useState('')
  const [editAppId, setEditAppId] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const [editErr, setEditErr] = useState<string | null>(null)

  const startEdit = (acc: CalendarConnection) => {
    setEditingId(acc.id)
    setEditName(acc.name)
    setEditUrl(acc.url ?? '')
    setEditCalendarId(acc.calendarId ?? '')
    setEditDirection(acc.direction)
    setEditPushLocal(Boolean(acc.pushNewLocalEvents))
    setEditInterval(acc.pollIntervalSec)
    setEditReuseSourceId(acc.sourceId ?? '')
    setEditUser('')
    setEditSecret('')
    setEditAppId('')
    setEditErr(null)
  }

  const saveEdit = async (acc: CalendarConnection): Promise<void> => {
    const cleanName = editName.trim()
    if (!cleanName) { setEditErr(t('calendar.sync.errName')); return }
    const patch: PatchCalendarConnectionInput = {
      name: cleanName,
      pollIntervalSec: editInterval,
      ...(acc.provider !== 'ics' ? { direction: editDirection, pushNewLocalEvents: editPushLocal } : {}),
    }
    if (acc.provider === 'ics' || acc.provider === 'caldav') {
      const normalized = normalizeSyncUrl(editUrl)
      if (!isValidCalUrl(normalized)) { setEditErr(t('calendar.sync.errUrl')); return }
      patch.url = normalized
      if (acc.provider === 'ics' && editSecret.trim()) {
        patch.credentials = { bearerToken: editSecret.trim() }
      } else if (acc.provider === 'caldav' && (editUser.trim() || editSecret.trim())) {
        patch.credentials = {
          ...(editUser.trim() ? { username: editUser.trim() } : {}),
          ...(editSecret.trim() ? { password: editSecret.trim() } : {}),
        }
      }
    } else if (acc.provider === 'feishu' || acc.provider === 'lark') {
      patch.calendarId = editCalendarId.trim() || null
      if (editReuseSourceId) {
        patch.sourceId = editReuseSourceId
      } else if (acc.sourceId && !editReuseSourceId) {
        patch.sourceId = null
      }
      if (!editReuseSourceId && (editAppId.trim() || editSecret.trim())) {
        patch.credentials = {
          ...(editAppId.trim() ? { appId: editAppId.trim() } : {}),
          ...(editSecret.trim() ? { appSecret: editSecret.trim() } : {}),
        }
      }
    }
    setEditSaving(true)
    setEditErr(null)
    try {
      await calendarSyncApi.patchConnection(acc.id, patch)
      await onRefresh()
      setEditingId(null)
      toast(t('calendar.sync.editSaved'), { tone: 'ok' })
    } catch (e) {
      setEditErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
    } finally {
      setEditSaving(false)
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
                {(() => {
                  const lastIso = safeIsoFromMs(acc.lastSyncAt)
                  return lastIso
                    ? t('calendar.sync.lastAt', { when: relTime(lastIso, lang) })
                    : t('calendar.sync.never')
                })()}
              </div>

              {errMsg && (
                <div className="calendar-err" role="alert">
                  <AlertTriangle size={14} aria-hidden />
                  <span>{errMsg}</span>
                </div>
              )}

              <div className="row between gap-2">
                <div className="row gap-2">
                  <Button size="sm" variant="secondary" icon={RefreshCw} disabled={busy || acc.paused} onClick={() => void runSync(acc)}>
                    {busy ? t('calendar.sync.syncing') : t('calendar.sync.now')}
                  </Button>
                  <Button size="sm" variant="ghost" icon={Pencil} onClick={() => (editingId === acc.id ? setEditingId(null) : startEdit(acc))} data-testid={`cal-sync-edit-${acc.id}`}>
                    {t('calendar.sync.edit')}
                  </Button>
                </div>
                <IconButton icon={Trash2} label={t('calendar.sync.delete')} onClick={() => setDeleteTarget(acc)} />
              </div>

              {editingId === acc.id && (
                <form
                  className="stack gap-2 cal-sync-edit-form"
                  onSubmit={(e) => { e.preventDefault(); void saveEdit(acc) }}
                  noValidate
                >
                  <div>
                    <label className="field-label">{t('calendar.sync.name')}</label>
                    <input className="input" value={editName} onChange={(e) => { setEditName(e.target.value); setEditErr(null) }} />
                  </div>
                  {(acc.provider === 'ics' || acc.provider === 'caldav') && (
                    <div>
                      <label className="field-label">{t('calendar.sync.url')}</label>
                      <input type="url" className="input" value={editUrl} onChange={(e) => { setEditUrl(e.target.value); setEditErr(null) }} />
                    </div>
                  )}
                  {acc.provider === 'ics' && (
                    <div>
                      <label className="field-label">{t('calendar.sync.bearer')}</label>
                      <SecretInput value={editSecret} onChange={setEditSecret} hasSaved={acc.hasCredentials} placeholder={t('calendar.sync.keepCredsHint')} />
                    </div>
                  )}
                  {acc.provider === 'caldav' && (
                    <div className="cal-sync-pair">
                      <div>
                        <label className="field-label">{t('calendar.sync.username')}</label>
                        <input className="input" value={editUser} onChange={(e) => setEditUser(e.target.value)} placeholder={t('calendar.sync.keepCredsHint')} />
                      </div>
                      <div>
                        <label className="field-label">{t('calendar.sync.password')}</label>
                        <SecretInput value={editSecret} onChange={setEditSecret} hasSaved={acc.hasCredentials} placeholder={t('calendar.sync.keepCredsHint')} />
                      </div>
                    </div>
                  )}
                  {(acc.provider === 'feishu' || acc.provider === 'lark') && (
                    <>
                      {feishuSources.length > 0 && (
                        <div>
                          <label className="field-label">{t('calendar.sync.reuseSource')}</label>
                          <SelectField
                            value={editReuseSourceId}
                            ariaLabel={t('calendar.sync.reuseSource')}
                            sheetTitle={t('calendar.sync.reuseSource')}
                            options={[
                              { value: '', label: t('calendar.sync.reuseNone') },
                              ...feishuSources.map((s) => ({ value: s.id, label: s.name, hint: s.accountLabel || undefined })),
                            ]}
                            onChange={setEditReuseSourceId}
                          />
                        </div>
                      )}
                      {!editReuseSourceId && (
                        <div className="cal-sync-pair">
                          <div>
                            <label className="field-label">{t('calendar.sync.appId')}</label>
                            <input className="input" value={editAppId} onChange={(e) => setEditAppId(e.target.value)} placeholder={t('calendar.sync.keepCredsHint')} />
                          </div>
                          <div>
                            <label className="field-label">{t('calendar.sync.appSecret')}</label>
                            <SecretInput value={editSecret} onChange={setEditSecret} hasSaved={acc.hasCredentials} placeholder={t('calendar.sync.keepCredsHint')} />
                          </div>
                        </div>
                      )}
                      <div>
                        <label className="field-label">{t('calendar.sync.calendarId')}</label>
                        <input className="input" value={editCalendarId} onChange={(e) => setEditCalendarId(e.target.value)} />
                      </div>
                    </>
                  )}
                  <div className={cx(acc.provider === 'ics' ? '' : 'cal-sync-pair')}>
                    {acc.provider !== 'ics' && (
                      <div>
                        <label className="field-label">{t('calendar.sync.dir.label')}</label>
                        <SelectField
                          value={editDirection}
                          ariaLabel={t('calendar.sync.dir.label')}
                          sheetTitle={t('calendar.sync.dir.label')}
                          options={[
                            { value: 'bidirectional', label: t('calendar.sync.dir.bidirectional') },
                            { value: 'pull', label: t('calendar.sync.dir.pull') },
                          ]}
                          onChange={(v) => setEditDirection(v === 'pull' ? 'pull' : 'bidirectional')}
                        />
                      </div>
                    )}
                    <div>
                      <label className="field-label">{t('calendar.sync.interval')}</label>
                      <SelectField
                        value={String(editInterval)}
                        ariaLabel={t('calendar.sync.interval')}
                        sheetTitle={t('calendar.sync.interval')}
                        options={[
                          { value: '300', label: t('calendar.sync.interval.5m') },
                          { value: '900', label: t('calendar.sync.interval.15m') },
                          { value: '1800', label: t('calendar.sync.interval.30m') },
                          { value: '3600', label: t('calendar.sync.interval.1h') },
                        ]}
                        onChange={(v) => setEditInterval(Number(v) || 900)}
                      />
                    </div>
                  </div>
                  {acc.provider !== 'ics' && editDirection === 'bidirectional' && (
                    <div className="row between gap-2">
                      <span style={{ fontSize: 'var(--fs-xs)' }}>{t('calendar.sync.pushLocal')}</span>
                      <Switch checked={editPushLocal} onChange={setEditPushLocal} label={t('calendar.sync.pushLocal')} />
                    </div>
                  )}
                  {editErr && <div className="calendar-err" role="alert"><AlertTriangle size={14} aria-hidden /><span>{editErr}</span></div>}
                  <div className="row gap-2">
                    <Button type="submit" size="sm" variant="primary" disabled={editSaving}>{t('calendar.sync.editSave')}</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditingId(null)}>{t('common.cancel')}</Button>
                  </div>
                </form>
              )}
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
                <SecretInput
                  id={`${id}-ics-tok`}
                  value={bearerToken}
                  onChange={setBearerToken}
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
                  <SecretInput
                    id={`${id}-dav-pass`}
                    value={password}
                    onChange={(v) => { setPassword(v); setFormErr(null) }}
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
                  <p className="field-hint">{t('calendar.sync.manualCreds')}</p>
                  <div className="cal-sync-pair">
                    <div>
                      <label className="field-label" htmlFor={`${id}-fs-appid`}>{t('calendar.sync.appId')}</label>
                      <input id={`${id}-fs-appid`} className="input" value={appId} onChange={(e) => { setAppId(e.target.value); setFormErr(null) }} placeholder="cli_..." autoComplete="off" />
                    </div>
                    <div>
                      <label className="field-label" htmlFor={`${id}-fs-appsec`}>{t('calendar.sync.appSecret')}</label>
                      <SecretInput id={`${id}-fs-appsec`} value={appSecret} onChange={(v) => { setAppSecret(v); setFormErr(null) }} placeholder="••••••••" />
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
