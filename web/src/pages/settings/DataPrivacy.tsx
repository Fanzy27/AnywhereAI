/** Settings > Data & privacy: Hub attachment auto-cleanup, real storage locations (desktop bridge), honest document zones, and Obsidian import. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from '../../ui/icons'
import { BrandIcon, Button, Card, Pill, SectionHeader } from '../../ui'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useHub, useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import {
  fetchAttachmentSettings,
  updateAttachmentSettings,
  type AttachmentRetentionSettings,
} from '../../lib/api/attachments'
import { errText, formatBytes } from '../../features/live/errors'
import { ObsidianImportModal } from '../../features/docs/ObsidianImportModal'
import { flashSaved } from './prefs'
import { Saved } from './shared'

const RETENTION_PRESETS: readonly (number | null)[] = [1, 3, 7, 30, null]

type StorageKey = 'home' | 'vault' | 'workspace' | 'shellData'
type Location = { path: string } | string
interface StorageBridge {
  get(): Promise<{ ok: boolean; value?: { locations: Record<string, Location>; locked: StorageKey[] }; error?: { message: string } }>
  move(key: StorageKey): Promise<{ ok: boolean; error?: { message: string } }>
}

const storageBridge = () =>
  typeof window === 'undefined' ? undefined : (window as unknown as { aaStorage?: StorageBridge }).aaStorage
const REAL_ZONES = ['open', 'system', 'sealed'] as const

export type DataPrivacyScope = 'all' | 'system' | 'vault'

export function DataPrivacy({ scope = 'all' }: { scope?: DataPrivacyScope } = {}) {
  const showAttachments = scope !== 'vault'
  const showVault = scope !== 'system'
  const storageKeys: readonly StorageKey[] =
    scope === 'vault'
      ? ['vault']
      : scope === 'system'
        ? ['home', 'workspace', 'shellData']
        : ['home', 'vault', 'workspace', 'shellData']
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const live = useLiveMode()
  const { toast } = useStore()
  const bridge = storageBridge()

  const [locations, setLocations] = useState<Record<string, Location>>({})
  const [locked, setLocked] = useState<StorageKey[]>([])
  const [busyKey, setBusyKey] = useState<StorageKey | null>(null)
  const [serverUrl, setServerUrl] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)

  const [attSettings, setAttSettings] = useState<AttachmentRetentionSettings | null>(null)
  const [attLoading, setAttLoading] = useState(false)
  const [attError, setAttError] = useState(false)
  const [attSaving, setAttSaving] = useState(false)
  const [customDays, setCustomDays] = useState('3')
  const customDaysImeRef = useRef(createImeGuard())

  const loadAttSettings = useCallback(() => {
    if (!showAttachments || !live || !hub) {
      setAttSettings(null)
      setAttError(false)
      setAttLoading(false)
      return
    }
    setAttLoading(true)
    setAttError(false)
    void fetchAttachmentSettings()
      .then((s) => {
        setAttSettings(s)
        setCustomDays(s.retentionDays === null ? '' : String(s.retentionDays))
        setAttError(false)
      })
      .catch(() => {
        setAttError(true)
      })
      .finally(() => {
        setAttLoading(false)
      })
  }, [showAttachments, live, hub])

  useEffect(() => {
    loadAttSettings()
  }, [loadAttSettings])

  const saveRetention = async (nextDays: number | null) => {
    if (!live || !hub || attSaving) return
    setAttSaving(true)
    try {
      const { settings, purged } = await updateAttachmentSettings(nextDays)
      setAttSettings(settings)
      setCustomDays(settings.retentionDays === null ? '' : String(settings.retentionDays))
      flashSaved('att-retention')
      if (settings.retentionDays === null) {
        toast(t('settings.data.attachments.savedForever'), { tone: 'ok' })
      } else if (purged > 0) {
        toast(t('settings.data.attachments.savedDaysPurged', { n: settings.retentionDays, purged }), { tone: 'ok' })
      } else {
        toast(t('settings.data.attachments.savedDays', { n: settings.retentionDays }), { tone: 'ok' })
      }
    } catch (e) {
      const msg = isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK')
      toast(t('settings.data.attachments.saveFailed', { error: msg }), { tone: 'danger' })
    } finally {
      setAttSaving(false)
    }
  }

  const submitCustomDays = () => {
    const trimmed = customDays.trim()
    const parsed = Number(trimmed)
    const min = attSettings?.minDays ?? 1
    const max = attSettings?.maxDays ?? 3650
    if (!trimmed || !Number.isInteger(parsed) || parsed < min || parsed > max) {
      toast(t('settings.data.attachments.customInvalid'), { tone: 'danger' })
      return
    }
    void saveRetention(parsed)
  }

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => { if (alive && r.ok) setServerUrl(r.value.serverUrl ?? null) }).catch(() => undefined)
    return () => { alive = false }
  }, [hub?.url])

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.get().then((r) => {
      if (!alive || !r.ok) return
      setLocations(r.value?.locations ?? {})
      setLocked(r.value?.locked ?? [])
    }).catch(() => undefined)
    return () => { alive = false }
  }, [bridge])

  const moveLocation = async (k: StorageKey) => {
    if (!bridge || busyKey) return
    setBusyKey(k)
    try {
      const r = await bridge.move(k)
      if (!r.ok) throw new Error('E_STORAGE')
      const v = await bridge.get()
      if (v.ok) {
        setLocations(v.value?.locations ?? {})
        setLocked(v.value?.locked ?? [])
      }
      toast(t('settings.saved'), { tone: 'ok' })
    } catch {
      toast(t('settings.data.storage.failed'), { tone: 'danger' })
    } finally { setBusyKey(null) }
  }

  const locationLabel = (k: StorageKey) =>
    k === 'home' ? (lang === 'zh' ? '应用数据' : 'Application data')
      : k === 'vault' ? (lang === 'zh' ? '文档副本' : 'Document copies')
      : k === 'workspace' ? (lang === 'zh' ? '工作区' : 'Workspace')
      : (lang === 'zh' ? '界面数据' : 'UI data')

  return (
    <div className="settings-stack">
      {showAttachments && (
        <Card className="settings-card" data-testid="attachment-retention-card">
        <SectionHeader title={t('settings.data.attachments.title')} sub={t('settings.data.attachments.sub')} />
        {!live || !hub ? (
          <p className="settings-hint">{t('settings.data.attachments.offline')}</p>
        ) : attError ? (
          <div className="settings-banner">
            <p className="settings-hint grow">{t('settings.data.attachments.loadFailed')}</p>
            <Button size="sm" icon={RefreshCw} onClick={loadAttSettings}>{t('live.server.browser.refresh')}</Button>
          </div>
        ) : attLoading && !attSettings ? (
          <p className="settings-hint">{t('common.loading')}</p>
        ) : attSettings ? (
          <>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.data.attachments.policy')}<Saved id="att-retention" /></span>
                <span className="settings-hint">{t('settings.data.attachments.policyHint')}</span>
              </div>
              <div className="settings-row-ctl">
                <div className="settings-rg settings-retention-rg" role="radiogroup" aria-label={t('settings.data.attachments.policy')}>
                  {RETENTION_PRESETS.map((preset) => {
                    const key = preset === null ? 'forever' : String(preset)
                    const checked = attSettings.retentionDays === preset
                    return (
                      <label key={key} data-testid={`attachment-retention-preset-${key}`}>
                        <input
                          type="radio"
                          name="attachment-retention-preset"
                          value={key}
                          checked={checked}
                          disabled={attSaving}
                          onChange={() => void saveRetention(preset)}
                        />
                        <span>{preset === null ? t('settings.data.attachments.forever') : t('settings.data.attachments.presetDays', { n: preset })}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-label">{t('settings.data.attachments.custom')}</span>
                <span className="settings-hint">{t('settings.data.attachments.customHint')}</span>
              </div>
              <div className="settings-row-ctl settings-retention-custom">
                <input
                  type="number"
                  className="input settings-num-input"
                  min={attSettings.minDays}
                  max={attSettings.maxDays}
                  step={1}
                  inputMode="numeric"
                  aria-label={t('settings.data.attachments.custom')}
                  data-testid="attachment-retention-custom-input"
                  value={customDays}
                  disabled={attSaving}
                  onChange={(e) => setCustomDays(e.target.value)}
                  onCompositionStart={(e) => customDaysImeRef.current.onCompositionStart(e.target)}
                  onCompositionEnd={() => customDaysImeRef.current.onCompositionEnd()}
                  onBlur={() => customDaysImeRef.current.reset()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !customDaysImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                      e.preventDefault()
                      submitCustomDays()
                    }
                  }}
                />
                <span className="settings-hint">{t('settings.data.attachments.customUnit')}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="attachment-retention-custom-save"
                  disabled={attSaving}
                  onClick={submitCustomDays}
                >
                  {t('settings.data.attachments.customSave')}
                </Button>
              </div>
            </div>
            <div className="settings-retention-meta" data-testid="attachment-retention-status">
              <Pill tone={attSettings.retentionDays === null ? 'warn' : undefined}>
                {attSettings.retentionDays === null
                  ? t('settings.data.attachments.statusForever')
                  : t('settings.data.attachments.statusDays', { n: attSettings.retentionDays })}
              </Pill>
              {attSettings.stats && (
                <span className="settings-hint" data-testid="attachment-retention-stats">
                  {attSettings.stats.count > 0
                    ? t('settings.data.attachments.stats', { n: attSettings.stats.count, size: formatBytes(attSettings.stats.diskBytes) })
                    : t('settings.data.attachments.statsEmpty')}
                </span>
              )}
            </div>
          </>
        ) : null}
        </Card>
      )}

      {(scope !== 'vault' || Boolean(bridge)) && (
        <Card className="settings-card">
          <SectionHeader title={t('settings.data.storage.title')} sub={t('settings.data.storage.sub')} />
          {bridge ? (
            <div className="stack gap-2">
              {storageKeys.map((k) => (
                <div className="onb-location" key={k}>
                  <div className="grow">
                    <strong>{locationLabel(k)}</strong>
                    <code>{typeof locations[k] === 'string' ? locations[k] as string : (locations[k] as { path?: string })?.path ?? '—'}</code>
                  </div>
                  <Button
                    size="sm"
                    disabled={busyKey !== null || k === 'shellData' || locked.includes(k)}
                    title={k === 'shellData' || locked.includes(k) ? t('settings.data.storage.locked') : undefined}
                    onClick={() => void moveLocation(k)}
                  >
                    {t('first.storage.change')}
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <p className="settings-hint">
              {hub
                ? t('settings.data.storage.webLive', {
                    url: serverUrl || hub.url || (typeof window !== 'undefined' ? window.location.origin : ''),
                  })
                : t('settings.data.storage.webOffline')}
            </p>
          )}
        </Card>
      )}

      {showVault && (
        <>
          <Card className="settings-card">
            <SectionHeader title={t('settings.data.move')} />
            <div className="settings-action-row">
              <div className="stack gap-1">
                <strong>{t('settings.data.import')}</strong>
                <span className="settings-hint">{t('settings.data.import.hint')}</span>
              </div>
              <Button variant="secondary" onClick={() => setImportOpen(true)}>
                <BrandIcon brand="obsidian" variant="mono" size={16} />
                <span>{t('settings.data.import.btn')}</span>
              </Button>
            </div>
          </Card>

          <Card className="settings-card">
            <SectionHeader title={t('settings.data.zones')} sub={t('settings.data.zones.sub')} />
            <ul className="settings-zones">
              {REAL_ZONES.map((z) => (
                <li key={z}>
                  <Pill tone={z === 'system' ? 'warn' : z === 'sealed' ? 'danger' : undefined}>{t(`settings.data.zone.${z}`)}</Pill>
                  <div className="stack gap-1">
                    <span>{t(`settings.data.zone.${z}.what`)}</span>
                    <span className="settings-hint">{t(`settings.data.zone.${z}.who`)}</span>
                  </div>
                </li>
              ))}
            </ul>
          </Card>

          <ObsidianImportModal open={importOpen} onClose={() => setImportOpen(false)} />
        </>
      )}
    </div>
  )
}
