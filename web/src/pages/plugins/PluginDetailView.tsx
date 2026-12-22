/**
 * Consumer-First Click-In Plugin Detail & In-Place Configuration Page (`#/plugins/:pluginId`).
 * Emphasizes human-friendly value, visual preview, dependencies/synergies, and hides raw
 * technical details inside a default-collapsed accordion. For installed plugins, offers a
 * smooth in-place `Overview | Configuration` switcher (`?tab=config`) reusing
 * `InstalledPluginConfigPanel` without ever jumping out to `#/settings`.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Info,
  LayoutGrid,
  Link2,
  PanelRight,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { WindowBarContent } from '../../shell/WindowBar'
import {
  resolvePluginText,
  type MarketplaceDiscoverItemView,
} from '../../lib/api/plugins'
import { PluginIconTile } from '../../features/plugins/PluginIcon'
import { PluginSettingsWorkbench } from '../settings/PluginSettingsWorkbench'
import {
  resolvePluginPresentation,
  safeExternalHttpUrl,
  type PluginGainChip,
} from '../settings/pluginMarketplaceModel'

function gainIcon(kind: PluginGainChip['kind']) {
  switch (kind) {
    case 'nav': return LayoutGrid
    case 'quick': return SlidersHorizontal
    case 'viewer': return PanelRight
    case 'bot': return Bot
    case 'widget': return LayoutGrid
    default: return Sparkles
  }
}

export function PluginDetailView({
  item,
  catalog,
  liveOn,
  busyKey,
  activeTab = 'overview',
  onTabChange,
  onBack,
  onOpenPlugin,
  onInstallOrUpgrade,
  onToggleEnabled,
  onRequestUninstall,
  onExportMigration,
  onOpenImportMigration,
  onAfterUninstall,
  onMutated,
  go,
}: {
  item: MarketplaceDiscoverItemView
  catalog: readonly MarketplaceDiscoverItemView[]
  liveOn: boolean
  busyKey: string | null
  activeTab?: 'overview' | 'config'
  onTabChange?: (tab: 'overview' | 'config') => void
  onBack: () => void
  onOpenPlugin: (pluginId: string) => void
  onInstallOrUpgrade: (item: MarketplaceDiscoverItemView) => void
  onToggleEnabled: (item: MarketplaceDiscoverItemView, nextEnabled: boolean) => void
  onRequestUninstall: (item: MarketplaceDiscoverItemView) => void
  onExportMigration: (item: MarketplaceDiscoverItemView) => void
  onOpenImportMigration: (item: MarketplaceDiscoverItemView) => void
  onAfterUninstall?: () => void
  onMutated?: () => void
  go?: PageProps['go']
}) {
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const [techOpen, setTechOpen] = useState(false)

  useEffect(() => {
    setTechOpen(false)
  }, [item.id])

  const pres = useMemo(() => resolvePluginPresentation(item), [item])
  const byId = useMemo(() => new Map(catalog.map((c) => [c.id, c])), [catalog])

  const manifest = (item.manifest && typeof item.manifest === 'object' ? item.manifest : {}) as Record<string, unknown>
  const contributes = (manifest['contributes'] && typeof manifest['contributes'] === 'object'
    ? manifest['contributes']
    : {}) as Record<string, unknown>
  const ui = (contributes['ui'] && typeof contributes['ui'] === 'object'
    ? contributes['ui']
    : {}) as Record<string, unknown>
  const tools = Array.isArray(contributes['tools']) ? (contributes['tools'] as Array<{ name?: string; tier?: string }>) : []
  const bots = Array.isArray(contributes['botTemplates']) ? (contributes['botTemplates'] as Array<{ key?: string; defaultName?: unknown }>) : []
  const quickSettings = Array.isArray(ui['quickSettings']) ? (ui['quickSettings'] as Array<{ id?: string; title?: unknown }>) : []
  const runtime = (manifest['runtime'] && typeof manifest['runtime'] === 'object'
    ? manifest['runtime']
    : {}) as { core?: { kind?: string; memoryLimitMb?: number; defaultPlacement?: string } }
  const permissions = Array.isArray(manifest['permissions']) ? manifest['permissions'] : []

  const requiredIds = item.dependencies?.required ?? []
  const recommendedIds = (item.dependencies?.recommended ?? []).filter((id) => !requiredIds.includes(id))
  const activeDependentIds = item.dependencies?.activeDependents ?? []

  const safeHomepage = safeExternalHttpUrl(item.homepage)
  const blockedRev = Boolean(item.revocation && item.revocation.severity !== 'advisory' && item.origin !== 'builtin')
  const incompatible = item.compatibleWithHost === false
  const titleText = resolvePluginText(item.displayName, lang) || item.id
  const effectiveTab: 'overview' | 'config' = item.installed && activeTab === 'config' ? 'config' : 'overview'

  const renderRelatedCard = (relId: string, relationKind: 'required' | 'recommended' | 'dependent') => {
    const rel = byId.get(relId)
    const relPres = rel ? resolvePluginPresentation(rel) : null
    const relTitle = rel ? (resolvePluginText(rel.displayName, lang) || relId) : relId
    const relTagline = rel ? resolvePluginText(relPres!.tagline, lang) : relId
    const relEnabled = rel?.enabled ?? false
    const relInstalled = rel?.installed ?? false
    return (
      <button
        key={`${relationKind}:${relId}`}
        type="button"
        className="ps-rel-card"
        data-testid={`ps-rel-${relId}`}
        onClick={() => onOpenPlugin(relId)}
      >
        <PluginIconTile name={relPres?.icon ?? 'puzzle'} accent={relPres?.accentColor ?? '#64748b'} size="sm" />
        <div className="ps-rel-copy">
          <div className="ps-rel-head">
            <strong>{relTitle}</strong>
            <span className={`ps-mini-pill ${relEnabled ? 'is-ok' : relationKind === 'required' ? 'is-warn' : ''}`}>
              {relEnabled
                ? t('plugins.store.status.active')
                : relInstalled
                  ? t('plugins.market.badge.disabled')
                  : relationKind === 'required'
                    ? t('plugins.store.dep.autoInstall')
                    : t('plugins.store.status.available')}
            </span>
          </div>
          <p className="pm-muted clamp-1">{relTagline}</p>
        </div>
        <ChevronRight size={15} className="ps-rel-chev" aria-hidden />
      </button>
    )
  }

  return (
    <div className={`ps-detail ${effectiveTab === 'config' ? 'is-config-workbench' : ''}`} data-testid={`ps-detail-${item.id}`}>
      {/* Phone Top Bar Title: display the active plugin name instead of repeating "Plugin Store" */}
      {bp === 'phone' && (
        <WindowBarContent slot="title">
          <h2 className="strip-title clamp-1" data-testid="ps-phone-detail-title">{titleText}</h2>
        </WindowBarContent>
      )}

      {effectiveTab === 'config' ? (
        <div className="ps-detail-workbench-wrap" data-testid={`ps-detail-inline-config-${item.id}`}>
          <div className="ps-detail-workbench-topbar">
            <div className="ps-detail-tabs" role="tablist" data-testid="ps-detail-tabs" aria-label={titleText}>
              <button
                type="button"
                role="tab"
                className="ps-detail-tab"
                data-testid="ps-detail-tab-overview"
                aria-selected={false}
                onClick={() => onTabChange?.('overview')}
              >
                <Info size={14} aria-hidden />
                <span>{t('plugins.store.detail.tabOverview')}</span>
              </button>
              <button
                type="button"
                role="tab"
                className="ps-detail-tab is-active"
                data-testid="ps-detail-tab-config"
                aria-selected={true}
                onClick={() => onTabChange?.('config')}
              >
                <Settings size={14} aria-hidden />
                <span>{t('plugins.store.action.configure')}</span>
              </button>
            </div>
          </div>
          <PluginSettingsWorkbench
            pluginId={item.id}
            go={go ?? (() => {})}
            context="store"
            origin="store"
            onBack={() => onTabChange?.('overview')}
            onAfterUninstall={() => {
              onTabChange?.('overview')
              onAfterUninstall?.()
            }}
            onMutated={onMutated}
          />
        </div>
      ) : (
        <>
      {/* Top Breadcrumb Bar (single clean back link on desktop; hidden on phone where PhoneTopBar owns Back) */}
      <div className="ps-detail-nav">
        <button type="button" className="ps-back-btn" data-testid="ps-detail-back" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />
          <span>{t('plugins.store.backToStore')}</span>
        </button>
        <div className="ps-detail-nav-right">
          {safeHomepage && (
            <a
              className="ps-link-btn"
              href={safeHomepage}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={14} aria-hidden />
              <span>{t('plugins.store.action.homepage')}</span>
            </a>
          )}
        </div>
      </div>

      {/* Consumer Hero Card */}
      <section className="ps-detail-hero">
        <div className="ps-detail-hero-main">
          <PluginIconTile name={pres.icon} accent={pres.accentColor} size="lg" />
          <div className="ps-detail-hero-copy">
            <div className="ps-detail-title-row">
              <h1>{titleText}</h1>
              <span className={`pm-badge pm-badge--${item.trustTier}`}>
                {t(`plugins.tier.${item.trustTier}`)}
              </span>
              {item.installed && (
                <span className={`pm-badge ${item.enabled ? 'pm-badge--ok' : ''}`}>
                  {t(item.enabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                </span>
              )}
              {item.updateAvailable && (
                <span className="pm-badge pm-badge--warn">
                  {t('plugins.market.badge.updateAvailable', { version: item.latestVersion })}
                </span>
              )}
            </div>
            <p className="ps-detail-tagline">{resolvePluginText(pres.tagline, lang)}</p>
            <div className="ps-detail-meta">
              <span>{pres.authorName}</span>
              <span aria-hidden>·</span>
              <span>{t(`plugins.market.category.${item.category}`)}</span>
              {item.reviewed && (
                <>
                  <span aria-hidden>·</span>
                  <span className="ps-verified-inline">
                    <ShieldCheck size={13} aria-hidden />
                    {t('plugins.store.securityVerified')}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="ps-detail-cta">
          {!item.installed ? (
            <Button
              size="md"
              variant="primary"
              data-testid={`ps-detail-install-${item.id}`}
              disabled={!liveOn || busyKey !== null || incompatible || blockedRev}
              onClick={() => onInstallOrUpgrade(item)}
            >
              {t(item.origin === 'builtin' ? 'plugins.store.action.restore' : 'plugins.store.action.get')}
            </Button>
          ) : (
            <div className="ps-detail-installed-actions">
              <Button
                size="md"
                variant="secondary"
                icon={Settings}
                data-testid={`ps-detail-configure-${item.id}`}
                onClick={() => onTabChange?.('config')}
              >
                {t('plugins.store.action.configure')}
              </Button>
              {item.updateAvailable && (
                <Button
                  size="md"
                  variant="primary"
                  disabled={!liveOn || busyKey !== null || incompatible}
                  onClick={() => onInstallOrUpgrade(item)}
                >
                  {t('plugins.market.action.upgrade')}
                </Button>
              )}
              <div className="ps-detail-switch-pill">
                <Switch
                  checked={item.enabled}
                  disabled={!liveOn || busyKey !== null || (!item.enabled && blockedRev)}
                  onChange={(next) => onToggleEnabled(item, next)}
                  label={t(item.enabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* In-Place `Overview | Configuration` Segmented Switcher for Installed Plugins (never leaves `#/plugins/:id`) */}
      {item.installed && (
        <div className="ps-detail-tabs" role="tablist" data-testid="ps-detail-tabs" aria-label={titleText}>
          <button
            type="button"
            role="tab"
            className="ps-detail-tab is-active"
            data-testid="ps-detail-tab-overview"
            aria-selected={true}
            onClick={() => onTabChange?.('overview')}
          >
            <Info size={14} aria-hidden />
            <span>{t('plugins.store.detail.tabOverview')}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="ps-detail-tab"
            data-testid="ps-detail-tab-config"
            aria-selected={false}
            onClick={() => onTabChange?.('config')}
          >
            <Settings size={14} aria-hidden />
            <span>{t('plugins.store.action.configure')}</span>
          </button>
        </div>
      )}
          {/* "What you get" Gain Pills */}
          {pres.gains.length > 0 && (
            <section className="ps-gains-strip" aria-label={t('plugins.store.detail.whatYouGet')}>
              <span className="ps-gains-label">{t('plugins.store.detail.whatYouGet')}</span>
              <div className="ps-gains-list">
                {pres.gains.map((g, idx) => {
                  const Icon = gainIcon(g.kind)
                  return (
                    <span key={`${g.kind}-${idx}`} className="ps-gain-chip">
                      <Icon size={13} aria-hidden />
                      <span>{resolvePluginText(g.label, lang)}</span>
                    </span>
                  )
                })}
              </div>
            </section>
          )}

          {/* 2-Column Body: Story & Visual Preview | Ecosystem, Quick Settings & Collapsible Tech Drawer */}
          <div className="ps-detail-grid">
            <div className="ps-detail-main-col">
              {/* Plain-language overview */}
              <section className="ps-card-block">
                <h2>{t('plugins.store.detail.overview')}</h2>
                <p className="ps-overview-copy">{resolvePluginText(pres.overview, lang)}</p>

                {/* Miniature interface preview card */}
                {pres.preview && (
                  <div
                    className="ps-preview-mock"
                    style={{ borderColor: `color-mix(in srgb, ${pres.accentColor} 28%, var(--line))` }}
                  >
                    <div className="ps-preview-mock-head">
                      <span
                        className="ps-preview-dot"
                        style={{ background: pres.accentColor }}
                        aria-hidden
                      />
                      <strong>{resolvePluginText(pres.preview.title, lang)}</strong>
                    </div>
                    <div className="ps-preview-mock-body">
                      {pres.preview.lines.map((line, i) => (
                        <div key={i} className="ps-preview-mock-line">
                          {resolvePluginText(line, lang)}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>

              {/* Key Highlights */}
              {pres.highlights.length > 0 && (
                <section className="ps-card-block">
                  <h2>{t('plugins.store.detail.highlights')}</h2>
                  <div className="ps-highlights-grid">
                    {pres.highlights.map((h, i) => (
                      <div key={i} className="ps-highlight-item">
                        <CheckCircle2 size={16} style={{ color: pres.accentColor }} aria-hidden />
                        <div>
                          <strong>{resolvePluginText(h.title, lang)}</strong>
                          <p className="pm-muted">{resolvePluginText(h.description, lang)}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>

            <aside className="ps-detail-side-col">
              {/* Quick Settings Contribution Callout */}
              {quickSettings.length > 0 && (
                <section className="ps-card-block ps-qs-callout">
                  <div className="ps-card-block-head">
                    <SlidersHorizontal size={15} style={{ color: pres.accentColor }} aria-hidden />
                    <h3>{t('plugins.store.detail.quickSettingsTitle')}</h3>
                  </div>
                  <p className="pm-muted">
                    {t('plugins.store.detail.quickSettingsDesc', {
                      title: resolvePluginText(quickSettings[0]?.title, lang),
                    })}
                  </p>
                </section>
              )}

              {/* Dependencies & Recommended Synergies */}
              {(requiredIds.length > 0 || recommendedIds.length > 0 || activeDependentIds.length > 0) && (
                <section className="ps-card-block" data-testid="ps-detail-dependencies">
                  <div className="ps-card-block-head">
                    <Link2 size={15} aria-hidden />
                    <h3>{t('plugins.store.detail.ecosystemTitle')}</h3>
                  </div>

                  {requiredIds.length > 0 && (
                    <div className="ps-rel-group">
                      <div className="ps-rel-group-label">{t('plugins.store.detail.requiredDeps')}</div>
                      {requiredIds.map((id) => renderRelatedCard(id, 'required'))}
                    </div>
                  )}

                  {recommendedIds.length > 0 && (
                    <div className="ps-rel-group">
                      <div className="ps-rel-group-label">{t('plugins.store.detail.recommendedSynergies')}</div>
                      {recommendedIds.map((id) => renderRelatedCard(id, 'recommended'))}
                    </div>
                  )}

                  {activeDependentIds.length > 0 && (
                    <div className="ps-rel-group">
                      <div className="ps-rel-group-label">{t('plugins.store.detail.usedBy')}</div>
                      {activeDependentIds.map((id) => renderRelatedCard(id, 'dependent'))}
                    </div>
                  )}
                </section>
              )}

              {/* Default-Collapsed Technical Details & Data Controls Accordion */}
              <section className="ps-card-block ps-tech-accordion" data-testid="ps-detail-tech-accordion">
                <button
                  type="button"
                  className="ps-accordion-trigger"
                  data-testid="ps-detail-tech-toggle"
                  aria-expanded={techOpen}
                  onClick={() => setTechOpen((v) => !v)}
                >
                  <span>{t('plugins.store.detail.techDetails')}</span>
                  {techOpen ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
                </button>

                {techOpen && (
                  <div className="ps-accordion-body" data-testid="ps-detail-tech-body">
                    <dl className="ps-tech-dl">
                      <div>
                        <dt>{t('plugins.store.detail.techId')}</dt>
                        <dd><code>{item.id}</code></dd>
                      </div>
                      <div>
                        <dt>{t('plugins.store.detail.techVersion')}</dt>
                        <dd><code>v{item.installedVersion ?? item.version}</code></dd>
                      </div>
                      <div>
                        <dt>{t('plugins.store.detail.techRuntime')}</dt>
                        <dd>
                          {runtime.core?.kind === 'out-of-proc-sidecar'
                            ? t('plugins.store.detail.runtimeSidecar', { mb: runtime.core.memoryLimitMb ?? 160 })
                            : runtime.core?.kind === 'builtin-inproc'
                              ? t('plugins.store.detail.runtimeBuiltin')
                              : t('plugins.store.detail.runtimeLightweight')}
                        </dd>
                      </div>
                      <div>
                        <dt>{t('plugins.store.detail.techPrivacy')}</dt>
                        <dd>
                          {item.trustTier === 'official'
                            ? t('plugins.store.detail.privacyOfficial')
                            : t('plugins.store.detail.privacyCommunity')}
                        </dd>
                      </div>
                    </dl>

                    {tools.length > 0 && (
                      <div className="ps-tech-sub">
                        <strong>{t('plugins.store.detail.techTools', { count: tools.length })}</strong>
                        <div className="pm-badges">
                          {tools.map((tl, idx) => (
                            <code key={`${tl.name ?? idx}`} className="ps-tech-chip">
                              {tl.name ?? 'tool'}
                            </code>
                          ))}
                        </div>
                      </div>
                    )}

                    {bots.length > 0 && (
                      <div className="ps-tech-sub">
                        <strong>{t('plugins.store.detail.techBots', { count: bots.length })}</strong>
                        <div className="pm-badges">
                          {bots.map((b, idx) => (
                            <span key={`${b.key ?? idx}`} className="pm-pill">
                              {resolvePluginText(b.defaultName, lang) || b.key}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {permissions.length > 0 && (
                      <div className="ps-tech-sub">
                        <strong>{t('plugins.store.detail.techPerms', { count: permissions.length })}</strong>
                        <div className="pm-badges">
                          {permissions.slice(0, 8).map((p, idx) => (
                            <code key={idx} className="ps-tech-chip">
                              {typeof p === 'string' ? p : String((p as { kind?: string }).kind ?? 'perm')}
                            </code>
                          ))}
                        </div>
                      </div>
                    )}

                    {item.installed && (
                      <div className="ps-tech-actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={Download}
                          disabled={!liveOn || busyKey !== null}
                          onClick={() => onExportMigration(item)}
                        >
                          {t('plugins.market.action.exportMigration')}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={Upload}
                          disabled={!liveOn || busyKey !== null}
                          onClick={() => onOpenImportMigration(item)}
                        >
                          {t('plugins.market.action.importMigration')}
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          icon={Trash2}
                          data-testid={`ps-detail-uninstall-${item.id}`}
                          disabled={!liveOn || busyKey !== null}
                          onClick={() => onRequestUninstall(item)}
                        >
                          {t('plugins.market.action.uninstall')}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </aside>
          </div>
        </>
      )}
    </div>
  )
}
