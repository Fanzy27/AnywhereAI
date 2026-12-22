/**
 * Unified Installed Plugin Configuration Panel (`#/settings/plugin:<id>` AND in-place `#/plugins/:id?tab=config`).
 *
 * Renders:
 *  - Clean loading state (prevents first-frame Not Found flicker) & honest uninstalled guard
 *  - Consumer header with live Enable/Disable toggle (dependency-safe!) when rendered in `settings` context
 *  - Quick Settings contribution callout if the plugin injects tiles/rows into QuickSettingsPopover
 *  - Sidecar execution status & explicit local-exec confirmation button for `out-of-proc-sidecar` plugins
 *  - Dedicated official plugin views (`Sources`, `DailyDigestSettings`, Vault-scoped `DataPrivacy` + `Home`)
 *  - Auto-rendered live editable form from `manifest.settingsSchema` (boolean, string, number, integer, typed enum)
 *  - Plugin-declared declarative SDUI `contributes.ui.settingsSections` via `<SduiPanel />`
 *  - Migration data export & Uninstall with explicit `keep_data` vs `purge` confirmation modal
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  Download,
  ExternalLink,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, Overlay, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import {
  confirmPluginLocalExec,
  disablePlugin,
  enablePlugin,
  exportPluginMigration,
  fetchMarketplaceDiscover,
  fetchPluginPlacement,
  fetchPlugins,
  installMarketplacePlugin,
  resolvePluginText,
  uninstallPlugin,
  updatePluginConfig,
  type InstalledPluginView,
  type MarketplaceDiscoverItemView,
  type PluginSidecarPlacementView,
} from '../../lib/api/plugins'
import { useUiContributions } from '../../kernel/uiRegistry'
import { errText } from '../../features/live/errors'
import { PluginIconTile } from '../../features/plugins/PluginIcon'
import { SduiPanel } from '../../features/plugins/sdui/SduiPanel'
import type { SduiFormField, SduiViewSpec } from '../../features/plugins/sdui/types'
import { PluginDependencyDialog, type DependencyConflictState } from '../plugins/PluginDependencyDialog'
import { buildOfflineDiscoverItems, resolvePluginPresentation } from './pluginMarketplaceModel'
import { Sources } from './Sources'
import { DailyDigestSettings } from './DailyDigest'
import { DataPrivacy } from './DataPrivacy'
import { Home } from './Home'

/** Validate & coerce a raw form values map against a plugin's `settingsSchema.properties`. */
export function coercePluginSettingsPayload(
  rawValues: Record<string, unknown>,
  schemaProps: Readonly<Record<string, SduiFormField>>,
): { ok: true; payload: Record<string, unknown> } | { ok: false; field: string; reason: 'invalid_number' | 'invalid_integer' | 'out_of_range' | 'invalid_enum' | 'required' } {
  const payload: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(schemaProps)) {
    const raw = rawValues[key]
    if (field.type === 'boolean' || field.uiWidget === 'toggle') {
      payload[key] = Boolean(raw)
      continue
    }
    if (field.type === 'number' || field.type === 'integer') {
      const str = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim()
      if (!str) {
        if (field.required) return { ok: false, field: key, reason: 'required' }
        if (typeof field.default === 'number') payload[key] = field.default
        continue
      }
      const num = Number(str)
      if (!Number.isFinite(num)) return { ok: false, field: key, reason: 'invalid_number' }
      if (field.type === 'integer' && !Number.isInteger(num)) {
        return { ok: false, field: key, reason: 'invalid_integer' }
      }
      const minBound = typeof field.min === 'number' ? field.min : field.minimum
      const maxBound = typeof field.max === 'number' ? field.max : field.maximum
      if (typeof minBound === 'number' && num < minBound) return { ok: false, field: key, reason: 'out_of_range' }
      if (typeof maxBound === 'number' && num > maxBound) return { ok: false, field: key, reason: 'out_of_range' }
      if (Array.isArray(field.enum) && field.enum.length > 0 && !field.enum.includes(num)) {
        return { ok: false, field: key, reason: 'invalid_enum' }
      }
      payload[key] = num
      continue
    }
    if (Array.isArray(field.enum) && field.enum.length > 0) {
      const matched = field.enum.find((opt) => opt === raw || String(opt) === String(raw ?? ''))
      if (matched === undefined) return { ok: false, field: key, reason: 'invalid_enum' }
      payload[key] = matched
      continue
    }
    const strVal = String(raw ?? '')
    if (field.required && !strVal.trim()) return { ok: false, field: key, reason: 'required' }
    payload[key] = strVal
  }
  return { ok: true, payload }
}

interface SduiSettingsSectionEntry {
  id: string
  title?: unknown
  sdui: SduiViewSpec
}

export function InstalledPluginConfigPanel({
  pluginId,
  go,
  context = 'settings',
  onAfterUninstall,
  onMutated,
}: {
  pluginId: string
  go: PageProps['go']
  /** `'settings'` shows full header + links back to `#/settings/plugins-overview`; `'store'` embeds cleanly inside `#/plugins/:id?tab=config`. */
  context?: 'settings' | 'store'
  onAfterUninstall?: () => void
  onMutated?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const uiContribs = useUiContributions()

  const [loading, setLoading] = useState(liveOn)
  const [record, setRecord] = useState<InstalledPluginView | null>(null)
  const [catalog, setCatalog] = useState<MarketplaceDiscoverItemView[]>(() =>
    liveOn ? [] : buildOfflineDiscoverItems(uiContribs.enabledPluginIds),
  )
  const [placement, setPlacement] = useState<PluginSidecarPlacementView | null>(null)
  const [formValues, setFormValues] = useState<Record<string, unknown>>({})
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [docsSubTab, setDocsSubTab] = useState<'vault' | 'home'>('vault')
  const [depConflict, setDepConflict] = useState<DependencyConflictState | null>(null)
  const [uninstallOpen, setUninstallOpen] = useState(false)
  const [uninstallMode, setUninstallMode] = useState<'keep_data' | 'purge'>('keep_data')
  const [uninstallPurgeAck, setUninstallPurgeAck] = useState(false)

  const formatErr = useCallback(
    (e: unknown) => (isApiError(e) ? errText(t, e.code, e.details, e.message) : e instanceof Error ? e.message : t('live.err.E_NETWORK')),
    [t],
  )

  const reload = useCallback(async () => {
    if (!liveOn) {
      const offlineItems = buildOfflineDiscoverItems(uiContribs.enabledPluginIds)
      setCatalog(offlineItems)
      setRecord(null)
      setPlacement(null)
      setLoading(false)
      return
    }
    try {
      const [pluginsRes, discRes] = await Promise.all([
        fetchPlugins(),
        fetchMarketplaceDiscover().catch(() => null),
      ])
      const found = pluginsRes?.plugins.find((p) => p.pluginId === pluginId) ?? null
      setRecord(found)
      if (discRes?.items) setCatalog(discRes.items)
      if (found) {
        const schemaProps = found.manifest.settingsSchema?.properties ?? {}
        const init: Record<string, unknown> = {}
        for (const [k, def] of Object.entries(schemaProps)) {
          init[k] = found.config[k] !== undefined ? found.config[k] : (def.default ?? (def.type === 'boolean' ? false : ''))
        }
        setFormValues(init)
        setDirty(false)
        if (found.runtimeKind === 'out-of-proc-sidecar' && found.installed) {
          const pl = await fetchPluginPlacement(pluginId).catch(() => null)
          setPlacement(pl?.placement ?? null)
        } else {
          setPlacement(null)
        }
      }
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setLoading(false)
    }
  }, [liveOn, pluginId, uiContribs.enabledPluginIds, toast, formatErr])

  useEffect(() => {
    setLoading(liveOn)
    setUninstallOpen(false)
    setUninstallPurgeAck(false)
    setDepConflict(null)
    void reload()
  }, [liveOn, pluginId, reload])

  const catalogItem = useMemo<MarketplaceDiscoverItemView | null>(() => {
    const fromCat = catalog.find((c) => c.id === pluginId)
    if (fromCat) return fromCat
    if (!record) return null
    return {
      id: record.pluginId,
      slug: record.slug,
      displayName: record.manifest.displayName,
      description: record.manifest.description,
      version: record.version,
      latestVersion: record.version,
      trustTier: record.trustTier,
      capabilityTier: 'low_risk_auto_index',
      category: 'agent',
      tags: [],
      origin: record.builtin ? 'builtin' : 'sideloaded',
      sourceId: null,
      repo: null,
      homepage: null,
      installed: record.installed,
      enabled: record.enabled,
      dataState: record.dataState,
      installedVersion: record.version,
      updateAvailable: false,
      sideloaded: false,
      reviewed: record.trustTier === 'official',
      compatibleWithHost: true,
      revocation: null,
      provenance: null,
      manifest: record.manifest as unknown as Record<string, unknown>,
    }
  }, [catalog, pluginId, record])

  if (loading && !catalogItem) {
    return (
      <div className="ipc-root" data-testid="ipc-loading">
        <div className="pm-section-card">
          <p className="pm-muted">{t('common.loading')}</p>
        </div>
      </div>
    )
  }

  if (!catalogItem) {
    return (
      <div className="ipc-root" data-testid="ipc-not-found">
        <div className="pm-section-card">
          <h4>{t('plugins.config.notFoundTitle')}</h4>
          <p className="pm-muted">{t('plugins.config.notFoundBody', { pluginId })}</p>
          <div>
            <Button size="sm" variant="primary" onClick={() => go('plugins')}>
              {t('plugins.config.openStore')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const pres = resolvePluginPresentation(catalogItem)
  const isInstalled = record ? record.installed : catalogItem.installed
  const isEnabled = record ? record.enabled : catalogItem.enabled

  if (!isInstalled) {
    return (
      <div className="ipc-root" data-testid="ipc-not-installed">
        <div className="pm-section-card">
          <div className="ipc-header-main">
            <PluginIconTile name={pres.icon} accent={pres.accentColor} size="md" />
            <div className="ipc-header-copy">
              <strong>{resolvePluginText(catalogItem.displayName, lang) || pluginId}</strong>
              <p className="pm-muted">{t('plugins.config.notInstalledBody', { name: resolvePluginText(catalogItem.displayName, lang) || pluginId })}</p>
            </div>
          </div>
          {context !== 'store' && (
            <div>
              <Button size="sm" variant="primary" onClick={() => go('plugins', pluginId)}>
                {t('plugins.config.viewInStore')}
              </Button>
            </div>
          )}
        </div>
      </div>
    )
  }

  const schemaProps = record?.manifest.settingsSchema?.properties ?? {}
  // Sort consistently so Postgres JSONB key-length ordering never scrambles field order
  const schemaEntries = Object.entries(schemaProps).sort(([ka], [kb]) => ka.localeCompare(kb))
  const contributes = (record?.manifest.contributes ?? catalogItem.manifest?.['contributes'] ?? {}) as Record<string, unknown>
  const ui = (contributes['ui'] && typeof contributes['ui'] === 'object' ? contributes['ui'] : {}) as Record<string, unknown>
  const quickSettings = Array.isArray(ui['quickSettings'])
    ? (ui['quickSettings'] as Array<{ id?: string; title?: unknown }>)
    : []

  // Collect plugin-declared declarative SDUI settingsSections from manifest & live UI snapshot
  const sduiSettingsSections: SduiSettingsSectionEntry[] = (() => {
    const out: SduiSettingsSectionEntry[] = []
    const seen = new Set<string>()
    const manifestSecs = Array.isArray(ui['settingsSections'])
      ? (ui['settingsSections'] as Array<{ id?: string; title?: unknown; sdui?: SduiViewSpec }>)
      : []
    for (const sec of manifestSecs) {
      if (sec?.id && sec.sdui && !seen.has(sec.id)) {
        seen.add(sec.id)
        out.push({ id: sec.id, title: sec.title, sdui: sec.sdui })
      }
    }
    for (const sec of uiContribs.serverManifest?.settingsSections ?? []) {
      if (sec.pluginId === pluginId && sec.id && sec.sdui && !seen.has(sec.id)) {
        seen.add(sec.id)
        out.push({ id: sec.id, title: sec.title, sdui: sec.sdui })
      }
    }
    return out
  })()

  const handleToggle = async (
    next: boolean,
    opts?: { cascade?: boolean; enableDependencies?: boolean },
  ) => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      if (next) {
        await enablePlugin(pluginId, opts?.enableDependencies ? { enableDependencies: true } : undefined)
        toast(t('plugins.market.toast.enabled', { pluginId }), { tone: 'ok' })
      } else {
        await disablePlugin(pluginId, { cascade: opts?.cascade })
        toast(t('plugins.market.toast.disabled', { pluginId }), { tone: 'ok' })
      }
      setDepConflict(null)
      await reload()
      onMutated?.()
    } catch (e) {
      if (isApiError(e) && e.code === 'E_CONFLICT') {
        const det = e.details as {
          reason?: string
          dependents?: unknown
          missingDependencies?: unknown
          uninstalledDependencies?: unknown
        } | undefined
        if (!next && !opts?.cascade && Array.isArray(det?.dependents) && det.dependents.length > 0) {
          setDepConflict({
            action: 'disable',
            target: catalogItem,
            dependentIds: det.dependents.filter((x): x is string => typeof x === 'string'),
          })
          return
        }
        if (next && !opts?.enableDependencies && det?.reason === 'missing_required_dependencies' && Array.isArray(det.missingDependencies) && det.missingDependencies.length > 0) {
          setDepConflict({
            action: 'enable',
            target: catalogItem,
            dependentIds: det.missingDependencies.filter((x): x is string => typeof x === 'string'),
            hasUninstalled: Array.isArray(det.uninstalledDependencies) && det.uninstalledDependencies.length > 0,
          })
          return
        }
      }
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const handleSaveConfig = async (nextValues?: Record<string, unknown>) => {
    if (!liveOn || busy) return
    const candidate = nextValues ?? formValues
    const coerced = coercePluginSettingsPayload(candidate, schemaProps)
    if (!coerced.ok) {
      const f = schemaProps[coerced.field]
      const fieldLabel = f ? (resolvePluginText(f.title, lang) || coerced.field) : coerced.field
      toast(t('plugins.config.invalidField', { field: fieldLabel }), { tone: 'danger' })
      return
    }
    setBusy(true)
    try {
      await updatePluginConfig(pluginId, coerced.payload)
      setDirty(false)
      toast(t('plugins.config.savedToast'), { tone: 'ok' })
      await reload()
      onMutated?.()
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const handleConfirmLocalExec = async () => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      await confirmPluginLocalExec(pluginId)
      toast(t('plugins.config.localExecConfirmed'), { tone: 'ok' })
      await reload()
      onMutated?.()
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const handleExport = async () => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      const res = await exportPluginMigration(pluginId, { includeSensitive: false })
      const blob = new Blob([JSON.stringify(res.bundle, null, 2) + '\n'], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${pluginId.replace(/[^A-Za-z0-9._-]/g, '_')}-migration.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast(t('plugins.market.toast.migrationExported', { pluginId }), { tone: 'ok' })
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const executeUninstall = async (mode: 'keep_data' | 'purge', cascade = false) => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      await uninstallPlugin(pluginId, mode, undefined, { slug: catalogItem.slug, cascade })
      toast(
        t(mode === 'purge' ? 'plugins.market.toast.uninstalledPurge' : 'plugins.market.toast.uninstalledKeep', {
          pluginId,
        }),
        { tone: 'ok' },
      )
      setUninstallOpen(false)
      setUninstallPurgeAck(false)
      setDepConflict(null)
      onMutated?.()
      if (onAfterUninstall) {
        onAfterUninstall()
      } else if (context === 'settings') {
        go('settings', 'plugins-overview')
      }
    } catch (e) {
      if (!cascade && isApiError(e) && e.code === 'E_CONFLICT') {
        const det = e.details as { dependents?: unknown } | undefined
        if (Array.isArray(det?.dependents) && det.dependents.length > 0) {
          setUninstallOpen(false)
          setUninstallPurgeAck(false)
          setDepConflict({
            action: 'uninstall',
            mode,
            target: catalogItem,
            dependentIds: det.dependents.filter((x): x is string => typeof x === 'string'),
          })
          return
        }
      }
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const awaitingLocalExec = Boolean(
    placement && (placement.meta?.['awaitingLocalExecConfirmation'] === true || !placement.localExecConfirmedAt),
  )

  return (
    <div className="ipc-root" data-testid={`ipc-panel-${pluginId}`}>
      {/* Plugin Identity & Quick Enable Card (hidden when already hosted inside PluginDetailView Hero) */}
      {context === 'settings' && (
        <section className="ipc-header-card">
          <div className="ipc-header-main">
            <PluginIconTile name={pres.icon} accent={pres.accentColor} size="lg" />
            <div className="ipc-header-copy">
              <div className="ipc-header-title">
                <strong>{resolvePluginText(catalogItem.displayName, lang) || pluginId}</strong>
                <span className={`pm-badge pm-badge--${catalogItem.trustTier}`}>
                  {t(`plugins.tier.${catalogItem.trustTier}`)}
                </span>
                <span className={`pm-badge ${isEnabled ? 'pm-badge--ok' : ''}`}>
                  {t(isEnabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                </span>
              </div>
              <p className="pm-muted">{resolvePluginText(pres.tagline, lang)}</p>
            </div>
          </div>

          <div className="ipc-header-actions">
            <Button
              size="sm"
              variant="ghost"
              icon={ExternalLink}
              onClick={() => go('plugins', pluginId)}
            >
              {t('plugins.config.viewInStore')}
            </Button>
            <Switch
              checked={isEnabled}
              disabled={!liveOn || busy}
              onChange={(next) => void handleToggle(next)}
              label={t(isEnabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
            />
          </div>
        </section>
      )}

      {/* Quick Settings Injection Callout */}
      {quickSettings.length > 0 && isEnabled && (
        <div className="ipc-qs-banner">
          <SlidersHorizontal size={15} style={{ color: pres.accentColor }} aria-hidden />
          <span>
            {t('plugins.config.quickSettingActive', {
              title: resolvePluginText(quickSettings[0]?.title, lang),
            })}
          </span>
        </div>
      )}

      {/* Sidecar Runtime & Local Exec Confirmation Card (for out-of-proc community plugins) */}
      {record?.runtimeKind === 'out-of-proc-sidecar' && (
        <section className="ipc-schema-card" data-testid="ipc-sidecar-card">
          <div className="pm-card-head">
            <div className="ps-card-block-head">
              <Server size={15} aria-hidden />
              <h3>{t('plugins.config.sidecarTitle')}</h3>
            </div>
            <span className={`pm-badge ${awaitingLocalExec ? 'pm-badge--warn' : 'pm-badge--ok'}`}>
              {awaitingLocalExec ? t('plugins.config.sidecarPending') : t('plugins.config.sidecarReady')}
            </span>
          </div>
          {awaitingLocalExec ? (
            <div className="pm-alert pm-alert--warn">
              <AlertTriangle size={15} aria-hidden />
              <div className="grow">
                <strong>{t('plugins.config.localExecTitle')}</strong>
                <p className="pm-muted">{t('plugins.config.localExecDesc')}</p>
              </div>
              <Button size="sm" variant="primary" disabled={!liveOn || busy} onClick={() => void handleConfirmLocalExec()}>
                {t('plugins.config.confirmLocalExec')}
              </Button>
            </div>
          ) : (
            <p className="pm-muted">
              <ShieldCheck size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 5 }} aria-hidden />
              {t('plugins.config.sidecarSummary', {
                mode: placement?.placementMode ?? 'server-unit',
              })}
            </p>
          )}
        </section>
      )}

      {/* Disabled Notice */}
      {!isEnabled ? (
        <div className="pm-section-card" data-testid="ipc-disabled-notice">
          <h4>{t('plugins.disabled.sectionTitle')}</h4>
          <p className="pm-muted">{t('plugins.disabled.sectionBody', { plugin: resolvePluginText(catalogItem.displayName, lang) || pluginId })}</p>
          <div>
            <Button size="sm" variant="primary" disabled={!liveOn || busy} onClick={() => void handleToggle(true)}>
              {t('plugins.market.action.enable')}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* Dedicated Rich Official Plugin Views */}
          {pluginId === 'anywhere.sources' && <Sources />}
          {pluginId === 'anywhere.reports' && <DailyDigestSettings go={go} />}
          {pluginId === 'anywhere.docs' && (
            <div className="ipc-root">
              <div className="ipc-sub-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  className={`ipc-sub-tab ${docsSubTab === 'vault' ? 'is-active' : ''}`}
                  aria-selected={docsSubTab === 'vault'}
                  onClick={() => setDocsSubTab('vault')}
                >
                  {t('plugins.config.docsVaultTab')}
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`ipc-sub-tab ${docsSubTab === 'home' ? 'is-active' : ''}`}
                  aria-selected={docsSubTab === 'home'}
                  onClick={() => setDocsSubTab('home')}
                >
                  {t('settings.sec.home')}
                </button>
              </div>
              {docsSubTab === 'vault' ? <DataPrivacy scope="vault" /> : <Home go={go} />}
            </div>
          )}
          {pluginId === 'anywhere.daily' && (
            <section className="ipc-schema-card">
              <h3>{t('plugins.config.shortcutsTitle')}</h3>
              <p className="pm-muted">{t('plugins.config.dailyHint')}</p>
              <div className="pm-toolbar">
                <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('today')}>
                  {t('nav.today')}
                </Button>
                <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('calendar')}>
                  {t('nav.calendar')}
                </Button>
                {context === 'settings' && (
                  <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('settings', 'notifications')}>
                    {t('settings.sec.notifications')}
                  </Button>
                )}
              </div>
            </section>
          )}
          {pluginId === 'anywhere.inbox' && (
            <section className="ipc-schema-card">
              <h3>{t('plugins.config.shortcutsTitle')}</h3>
              <p className="pm-muted">{t('plugins.config.inboxHint')}</p>
              <div className="pm-toolbar">
                <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('inbox')}>
                  {t('nav.inbox')}
                </Button>
                {context === 'settings' && (
                  <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('settings', 'autonomy')}>
                    {t('settings.sec.autonomy')}
                  </Button>
                )}
              </div>
            </section>
          )}

          {/* Auto-Rendered Live Schema Form (`manifest.settingsSchema`) */}
          {schemaEntries.length > 0 && (
            <section className="ipc-schema-card" data-testid="ipc-schema-form">
              <h3>{t('plugins.config.preferencesTitle')}</h3>
              <div>
                {schemaEntries.map(([key, field]) => {
                  const val = formValues[key]
                  const label = resolvePluginText(field.title, lang) || key
                  const desc = field.description ? resolvePluginText(field.description, lang) : ''
                  const isToggle = field.type === 'boolean' || field.uiWidget === 'toggle'
                  const isSelect = field.uiWidget === 'select' || (Array.isArray(field.enum) && field.enum.length > 0)
                  const isNumber = field.type === 'number' || field.type === 'integer'

                  return (
                    <div key={key} className="ipc-field-row" data-testid={`ipc-field-${key}`}>
                      <div className="ipc-field-copy">
                        <strong>{label}</strong>
                        {desc && <span className="pm-muted">{desc}</span>}
                      </div>
                      <div className="ipc-field-control">
                        {isToggle ? (
                          <Switch
                            checked={Boolean(val)}
                            disabled={!liveOn || busy}
                            onChange={(checked) => {
                              const next = { ...formValues, [key]: checked }
                              setFormValues(next)
                              void handleSaveConfig(next)
                            }}
                            label={label}
                          />
                        ) : isSelect ? (
                          <select
                            className="pm-select"
                            disabled={!liveOn || busy}
                            value={String(val ?? field.default ?? '')}
                            onChange={(e) => {
                              const matched = (field.enum ?? []).find((opt) => String(opt) === e.target.value)
                              const next = { ...formValues, [key]: matched !== undefined ? matched : e.target.value }
                              setFormValues(next)
                              void handleSaveConfig(next)
                            }}
                          >
                            {(field.enum ?? []).map((opt) => (
                              <option key={String(opt)} value={String(opt)}>
                                {String(opt)}
                              </option>
                            ))}
                          </select>
                        ) : isNumber ? (
                          <input
                            type="number"
                            className="pm-search"
                            step={field.type === 'integer' ? 1 : 'any'}
                            min={field.min ?? field.minimum}
                            max={field.max ?? field.maximum}
                            disabled={!liveOn || busy}
                            value={val === undefined || val === null ? '' : String(val)}
                            onChange={(e) => {
                              setFormValues((prev) => ({ ...prev, [key]: e.target.value }))
                              setDirty(true)
                            }}
                          />
                        ) : (
                          <input
                            type={field.secret || field.uiWidget === 'password' ? 'password' : 'text'}
                            className="pm-search"
                            disabled={!liveOn || busy}
                            value={String(val ?? '')}
                            onChange={(e) => {
                              setFormValues((prev) => ({ ...prev, [key]: e.target.value }))
                              setDirty(true)
                            }}
                          />
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
              {dirty && (
                <div>
                  <Button size="sm" variant="primary" disabled={!liveOn || busy} onClick={() => void handleSaveConfig()}>
                    {t('plugins.config.saveBtn')}
                  </Button>
                </div>
              )}
            </section>
          )}

          {/* Plugin-Declared Declarative SDUI Settings Sections */}
          {sduiSettingsSections.map((sec) => (
            <section
              key={sec.id}
              className="ipc-schema-card"
              data-testid={`ipc-sdui-section-${sec.id}`}
            >
              {sec.title !== undefined && (
                <h3>{resolvePluginText(sec.title, lang) || sec.id}</h3>
              )}
              <SduiPanel
                pluginId={pluginId}
                spec={sec.sdui}
                trustTier={catalogItem.trustTier}
              />
            </section>
          ))}
        </>
      )}

      {/* Data Export & Uninstall Bar */}
      <section className="ipc-danger-bar">
        <div>
          <strong style={{ fontSize: 13 }}>{t('plugins.config.dataManageTitle')}</strong>
          <p className="pm-muted">{t('plugins.config.dataManageSub')}</p>
        </div>
        <div className="pm-toolbar">
          <Button size="sm" variant="secondary" icon={Download} disabled={!liveOn || busy} onClick={() => void handleExport()}>
            {t('plugins.market.action.exportMigration')}
          </Button>
          <Button
            size="sm"
            variant="danger"
            icon={Trash2}
            data-testid={`ipc-uninstall-btn-${pluginId}`}
            disabled={!liveOn || busy}
            onClick={() => {
              setUninstallMode(catalogItem.revocation?.severity === 'critical_malware' ? 'purge' : 'keep_data')
              setUninstallPurgeAck(false)
              setUninstallOpen(true)
            }}
          >
            {t('plugins.market.action.uninstall')}
          </Button>
        </div>
      </section>

      {/* Explicit Uninstall Confirmation Modal (`keep_data` vs `purge`) */}
      <Overlay
        open={uninstallOpen}
        onClose={busy ? () => {} : () => { setUninstallOpen(false); setUninstallPurgeAck(false) }}
        title={t('plugins.market.uninstallTitle', { name: resolvePluginText(catalogItem.displayName, lang) || pluginId })}
        ariaLabel={t('plugins.market.uninstallTitle', { name: resolvePluginText(catalogItem.displayName, lang) || pluginId })}
      >
        <div className="pm-modal-sheet" data-testid="ipc-uninstall-modal">
          <div className="pm-modal-head">
            <code>{pluginId}</code>
          </div>
          <div className="pm-modal-body">
            <label className={`pm-radio-card ${uninstallMode === 'keep_data' ? 'is-selected' : ''}`}>
              <input
                type="radio"
                name={`ipc-uninstall-mode-${pluginId}`}
                disabled={busy}
                checked={uninstallMode === 'keep_data'}
                onChange={() => {
                  setUninstallMode('keep_data')
                  setUninstallPurgeAck(false)
                }}
              />
              <div>
                <strong>{t('plugins.market.uninstallKeepTitle')}</strong>
                <p className="pm-muted">{t('plugins.market.uninstallKeepDesc')}</p>
              </div>
            </label>
            <label className={`pm-radio-card is-danger ${uninstallMode === 'purge' ? 'is-selected' : ''}`}>
              <input
                type="radio"
                name={`ipc-uninstall-mode-${pluginId}`}
                disabled={busy}
                checked={uninstallMode === 'purge'}
                onChange={() => setUninstallMode('purge')}
              />
              <div>
                <strong>{t('plugins.market.uninstallPurgeTitle')}</strong>
                <p className="pm-muted">{t('plugins.market.uninstallPurgeDesc')}</p>
              </div>
            </label>
            {uninstallMode === 'purge' && (
              <label className="pm-risk-check">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={uninstallPurgeAck}
                  onChange={(e) => setUninstallPurgeAck(e.target.checked)}
                />
                <span>{t('plugins.market.uninstallPurgeAck', { pluginId })}</span>
              </label>
            )}
          </div>
          <footer className="pm-modal-foot">
            <Button variant="ghost" disabled={busy} onClick={() => { setUninstallOpen(false); setUninstallPurgeAck(false) }}>
              {t('plugins.market.cancel')}
            </Button>
            <Button
              variant={uninstallMode === 'purge' ? 'danger' : 'primary'}
              data-testid="ipc-uninstall-confirm-btn"
              disabled={busy || (uninstallMode === 'purge' && !uninstallPurgeAck)}
              onClick={() => void executeUninstall(uninstallMode, false)}
            >
              {t('plugins.market.uninstallConfirm')}
            </Button>
          </footer>
        </div>
      </Overlay>

      <PluginDependencyDialog
        conflict={depConflict}
        catalog={catalog}
        busy={busy}
        onCancel={() => setDepConflict(null)}
        onConfirmCascade={(c) => {
          if (c.action === 'disable') {
            void handleToggle(false, { cascade: true })
          } else if (c.action === 'enable') {
            if (c.hasUninstalled) {
              setDepConflict(null)
              void installMarketplacePlugin({
                pluginId,
                installDependencies: true,
                confirmRisk: false,
              }).then(async () => {
                await reload()
                onMutated?.()
              }).catch((e) => toast(formatErr(e), { tone: 'danger' }))
            } else {
              void handleToggle(true, { enableDependencies: true })
            }
          } else {
            void executeUninstall(c.mode ?? 'keep_data', true)
          }
        }}
      />
    </div>
  )
}
