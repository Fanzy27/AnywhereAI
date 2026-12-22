/**
 * Installed Plugins Configuration Overview (`#/settings/plugins-overview`).
 * Mirrors the clean ux-demo `plugins-overview` view: shows every installed plugin with its icon,
 * Quick Settings contribution indicator, one-tap enable/disable switch (with dependency guard),
 * inline Configure shortcut (staying inside `#/settings/plugin:<id>`), and a link to Plugin Store.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowRight, Puzzle, Settings } from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import {
  disablePlugin,
  enablePlugin,
  fetchMarketplaceDiscover,
  fetchPlugins,
  installMarketplacePlugin,
  onPluginMutated,
  resolvePluginText,
  type InstalledPluginView,
  type MarketplaceDiscoverItemView,
} from '../../lib/api/plugins'
import { useUiContributions } from '../../kernel/uiRegistry'
import { errText } from '../../features/live/errors'
import { PluginIconTile } from '../../features/plugins/PluginIcon'
import { PluginDependencyDialog, type DependencyConflictState } from '../plugins/PluginDependencyDialog'
import { buildOfflineDiscoverItems, resolvePluginPresentation } from './pluginMarketplaceModel'

export function InstalledPluginsOverviewPanel({ go }: { go: PageProps['go'] }) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const uiContribs = useUiContributions()

  const [installed, setInstalled] = useState<InstalledPluginView[]>([])
  const [catalog, setCatalog] = useState<MarketplaceDiscoverItemView[]>([])
  const [loaded, setLoaded] = useState(!liveOn)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [depConflict, setDepConflict] = useState<DependencyConflictState | null>(null)

  const formatErr = useCallback(
    (e: unknown) => (isApiError(e) ? errText(t, e.code, e.details, e.message) : e instanceof Error ? e.message : t('live.err.E_NETWORK')),
    [t],
  )

  const reload = useCallback(async () => {
    if (!liveOn) {
      const offline = buildOfflineDiscoverItems(uiContribs.enabledPluginIds)
      setCatalog(offline)
      setInstalled([])
      setLoaded(true)
      return
    }
    try {
      const [pluginsRes, discRes] = await Promise.all([
        fetchPlugins(),
        fetchMarketplaceDiscover().catch(() => null),
      ])
      setInstalled((pluginsRes?.plugins ?? []).filter((p) => p.installed))
      if (discRes?.items) setCatalog(discRes.items)
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setLoaded(true)
    }
  }, [liveOn, uiContribs.enabledPluginIds, toast, formatErr])

  useEffect(() => {
    setLoaded(!liveOn)
    void reload()
  }, [liveOn, reload])

  useEffect(() => {
    if (!liveOn) return
    const offStream = clientStream().subscribePlugins(() => {
      void reload()
    })
    const offMut = onPluginMutated(() => {
      void reload()
    })
    return () => {
      offStream()
      offMut()
    }
  }, [liveOn, reload])

  const catalogById = useMemo(() => new Map(catalog.map((c) => [c.id, c])), [catalog])

  const rows = useMemo(() => {
    if (liveOn) {
      if (!loaded) return []
      return installed.map((rec) => {
        const cat = catalogById.get(rec.pluginId) ?? {
          id: rec.pluginId,
          slug: rec.slug,
          displayName: rec.manifest.displayName,
          description: rec.manifest.description,
          version: rec.version,
          latestVersion: rec.version,
          trustTier: rec.trustTier,
          capabilityTier: 'low_risk_auto_index' as const,
          category: 'agent',
          tags: [],
          origin: rec.builtin ? ('builtin' as const) : ('sideloaded' as const),
          sourceId: null,
          repo: null,
          homepage: null,
          installed: rec.installed,
          enabled: rec.enabled,
          dataState: rec.dataState,
          installedVersion: rec.version,
          updateAvailable: false,
          sideloaded: false,
          reviewed: rec.trustTier === 'official',
          compatibleWithHost: true,
          revocation: null,
          provenance: null,
          manifest: rec.manifest as unknown as Record<string, unknown>,
        }
        const pres = resolvePluginPresentation(cat)
        const contributes = (rec.manifest.contributes ?? {}) as Record<string, unknown>
        const ui = (contributes['ui'] && typeof contributes['ui'] === 'object' ? contributes['ui'] : {}) as Record<string, unknown>
        const hasQuickSetting = Array.isArray(ui['quickSettings']) && ui['quickSettings'].length > 0
        const paramCount = Object.keys(rec.manifest.settingsSchema?.properties ?? {}).length
        return {
          item: cat,
          pres,
          hasQuickSetting,
          paramCount,
        }
      })
    }
    return buildOfflineDiscoverItems(uiContribs.enabledPluginIds)
      .filter((i) => i.installed)
      .map((item) => {
        const pres = resolvePluginPresentation(item)
        const contributes = (item.manifest?.['contributes'] ?? {}) as Record<string, unknown>
        const ui = (contributes['ui'] && typeof contributes['ui'] === 'object' ? contributes['ui'] : {}) as Record<string, unknown>
        const hasQuickSetting = Array.isArray(ui['quickSettings']) && ui['quickSettings'].length > 0
        return { item, pres, hasQuickSetting, paramCount: 0 }
      })
  }, [liveOn, loaded, installed, catalogById, uiContribs.enabledPluginIds])

  const handleToggle = async (
    item: MarketplaceDiscoverItemView,
    next: boolean,
    opts?: { cascade?: boolean; enableDependencies?: boolean },
  ) => {
    if (!liveOn || busyId) return
    setBusyId(item.id)
    try {
      if (next) {
        await enablePlugin(item.id, opts?.enableDependencies ? { enableDependencies: true } : undefined)
        toast(t('plugins.market.toast.enabled', { pluginId: item.id }), { tone: 'ok' })
      } else {
        await disablePlugin(item.id, { cascade: opts?.cascade })
        toast(t('plugins.market.toast.disabled', { pluginId: item.id }), { tone: 'ok' })
      }
      setDepConflict(null)
      await reload()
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
            target: item,
            dependentIds: det.dependents.filter((x): x is string => typeof x === 'string'),
          })
          return
        }
        if (next && !opts?.enableDependencies && det?.reason === 'missing_required_dependencies' && Array.isArray(det.missingDependencies) && det.missingDependencies.length > 0) {
          setDepConflict({
            action: 'enable',
            target: item,
            dependentIds: det.missingDependencies.filter((x): x is string => typeof x === 'string'),
            hasUninstalled: Array.isArray(det.uninstalledDependencies) && det.uninstalledDependencies.length > 0,
          })
          return
        }
      }
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="ipc-root" data-testid="installed-plugins-overview">
      {!loaded ? (
        <div className="pm-section-card" data-testid="ipo-loading">
          <p className="pm-muted">{t('common.loading')}</p>
        </div>
      ) : rows.length === 0 ? (
        <div className="pm-section-card" data-testid="ipo-empty">
          <h4>{t('settings.installedPlugins.emptyTitle')}</h4>
          <p className="pm-muted">{t('settings.installedPlugins.emptyBody')}</p>
          <div>
            <Button size="sm" variant="primary" icon={Puzzle} onClick={() => go('plugins')}>
              {t('settings.installedPlugins.discoverMore')}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="ipo-list" data-testid="ipo-list">
            {rows.map(({ item, pres, hasQuickSetting, paramCount }) => {
              const name = resolvePluginText(item.displayName, lang) || item.id
              const subtitleParts: string[] = []
              if (hasQuickSetting) subtitleParts.push(t('settings.installedPlugins.quickSettingInjected'))
              if (paramCount > 0) subtitleParts.push(t('settings.installedPlugins.paramCount', { count: paramCount }))
              if (subtitleParts.length === 0) subtitleParts.push(resolvePluginText(pres.tagline, lang))

              return (
                <div key={item.id} className="ipo-row" data-testid={`ipo-row-${item.id}`}>
                  <div className="ipo-row-main">
                    <PluginIconTile name={pres.icon} accent={pres.accentColor} size="sm" />
                    <div className="ipo-row-copy">
                      <div className="row gap-2 wrap">
                        <strong>{name}</strong>
                        <span className={`pm-badge pm-badge--${item.trustTier}`}>
                          {t(`plugins.tier.${item.trustTier}`)}
                        </span>
                      </div>
                      <span className="pm-muted clamp-1">{subtitleParts.join(' · ')}</span>
                    </div>
                  </div>
                  <div className="ipo-row-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Settings}
                      data-testid={`ipo-configure-${item.id}`}
                      onClick={() => go('settings', `plugin:${item.id}`)}
                    >
                      {t('plugins.store.action.configure')}
                    </Button>
                    <Switch
                      checked={item.enabled}
                      disabled={!liveOn || busyId !== null}
                      onChange={(next) => void handleToggle(item, next)}
                      label={name}
                    />
                  </div>
                </div>
              )
            })}
          </div>
          <div>
            <Button size="sm" variant="primary" icon={ArrowRight} onClick={() => go('plugins')}>
              {t('settings.installedPlugins.discoverMore')}
            </Button>
          </div>
        </>
      )}

      <PluginDependencyDialog
        conflict={depConflict}
        catalog={catalog}
        busy={busyId !== null}
        onCancel={() => setDepConflict(null)}
        onConfirmCascade={(c) => {
          if (c.action === 'disable') {
            void handleToggle(c.target, false, { cascade: true })
          } else if (c.action === 'enable') {
            if (c.hasUninstalled) {
              setDepConflict(null)
              void installMarketplacePlugin({
                pluginId: c.target.id,
                installDependencies: true,
                confirmRisk: false,
              }).then(() => reload()).catch((e) => toast(formatErr(e), { tone: 'danger' }))
            } else {
              void handleToggle(c.target, true, { enableDependencies: true })
            }
          }
        }}
      />
    </div>
  )
}
