/**
 * Curated Scenario Bundle Preview & Apply Modal (`#/plugins` & `#/settings/plugins`).
 * Enforces trustTier visibility and explicit risk confirmation whenever selected items
 * include uninstalled community/high-risk plugins; disables submit when all selected items
 * are already active.
 */
import { useEffect, useMemo, useState } from 'react'
import { Check, Layers, ShieldAlert, Sparkles } from 'lucide-react'
import { Button, Overlay } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import {
  resolvePluginText,
  type MarketplaceBundleView,
  type MarketplaceDiscoverItemView,
} from '../../lib/api/plugins'
import { PluginIconTile } from '../../features/plugins/PluginIcon'
import {
  resolveBundleRiskyUninstalledItems,
  resolvePluginPresentation,
} from '../settings/pluginMarketplaceModel'

export function PluginBundleModal({
  bundle,
  catalog,
  liveOn,
  busy,
  onClose,
  onApply,
}: {
  bundle: MarketplaceBundleView | null
  catalog: readonly MarketplaceDiscoverItemView[]
  liveOn: boolean
  busy: boolean
  onClose: () => void
  onApply: (bundle: MarketplaceBundleView, selectedPluginIds: string[], opts: { confirmRisk: boolean }) => void
}) {
  const t = useT()
  const lang = useLang()

  const itemById = useMemo(() => new Map(catalog.map((it) => [it.id, it])), [catalog])
  const bundleItems = useMemo(
    () => (bundle?.pluginIds ?? []).map((id) => itemById.get(id)).filter((x): x is MarketplaceDiscoverItemView => Boolean(x)),
    [bundle, itemById],
  )
  const [selectedIds, setSelectedIds] = useState<string[]>(() => (bundle ? [...bundle.pluginIds] : []))
  const [riskChecked, setRiskChecked] = useState(false)

  useEffect(() => {
    if (!bundle) {
      setSelectedIds([])
      setRiskChecked(false)
      return
    }
    setSelectedIds([...bundle.pluginIds])
    setRiskChecked(false)
  }, [bundle])

  const riskyUninstalled = useMemo(
    () => (bundle?.mode === 'minimal' ? [] : resolveBundleRiskyUninstalledItems(selectedIds, catalog)),
    [bundle?.mode, selectedIds, catalog],
  )
  const riskyKey = useMemo(() => riskyUninstalled.map((i) => i.id).sort().join(','), [riskyUninstalled])

  useEffect(() => {
    setRiskChecked(false)
  }, [riskyKey])

  if (!bundle) return null

  const toggleId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const isMinimal = bundle.mode === 'minimal'
  const activeCount = catalog.filter((i) => i.enabled).length
  const needsRiskAck = !isMinimal && riskyUninstalled.length > 0
  const allSelectedActive = isMinimal
    ? activeCount === 0
    : selectedIds.length > 0 && selectedIds.every((id) => {
        const it = itemById.get(id)
        if (!it || !it.installed || !it.enabled) return false
        const missingReq = it.dependencies?.missingRequired ?? []
        return missingReq.length === 0
      })

  const canApply =
    liveOn
    && !busy
    && !allSelectedActive
    && (isMinimal || selectedIds.length > 0)
    && (!needsRiskAck || riskChecked)

  return (
    <Overlay
      open={Boolean(bundle)}
      wide
      onClose={busy ? () => {} : onClose}
      title={resolvePluginText(bundle.name, lang)}
      ariaLabel={resolvePluginText(bundle.name, lang)}
    >
      <div className="ps-bundle-modal" data-testid={`ps-bundle-modal-${bundle.id}`}>
        <div className="ps-bundle-hero" style={{ background: bundle.gradient }}>
          <span className="ps-bundle-hero-tag">
            <Sparkles size={12} aria-hidden />
            {resolvePluginText(bundle.tag, lang)}
          </span>
          <h3>{resolvePluginText(bundle.name, lang)}</h3>
          <p>{resolvePluginText(bundle.tagline, lang)}</p>
        </div>

        {isMinimal ? (
          <div className="ps-bundle-minimal-box">
            <Layers size={18} aria-hidden />
            <div>
              <strong>{t('plugins.store.bundle.minimalTitle')}</strong>
              <p className="pm-muted">{t('plugins.store.bundle.minimalDesc', { count: activeCount })}</p>
            </div>
          </div>
        ) : (
          <div className="ps-bundle-list">
            <div className="ps-bundle-list-head">
              <span>{t('plugins.store.bundle.includes', { count: bundleItems.length })}</span>
              <span className="pm-muted">{t('plugins.store.bundle.selectedCount', { count: selectedIds.length })}</span>
            </div>
            {bundleItems.map((item) => {
              const pres = resolvePluginPresentation(item)
              const checked = selectedIds.includes(item.id)
              const statusLabel = item.enabled
                ? t('plugins.store.status.active')
                : item.installed
                  ? t('plugins.store.bundle.willEnable')
                  : t('plugins.store.bundle.willInstall')
              return (
                <label
                  key={item.id}
                  className={`ps-bundle-row ${checked ? 'is-checked' : ''}`}
                  data-testid={`ps-bundle-item-${item.id}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={() => toggleId(item.id)}
                  />
                  <PluginIconTile name={pres.icon} accent={pres.accentColor} size="sm" />
                  <div className="ps-bundle-row-copy">
                    <div className="ps-bundle-row-title">
                      <strong>{resolvePluginText(item.displayName, lang)}</strong>
                      <span className={`pm-badge pm-badge--${item.trustTier}`}>
                        {t(`plugins.tier.${item.trustTier}`)}
                      </span>
                      {item.trustTier !== 'official' && item.capabilityTier === 'high_risk_human_gate' && (
                        <span className="pm-badge pm-badge--warn">
                          {t('plugins.market.badge.highRisk')}
                        </span>
                      )}
                      <span className={`ps-mini-pill ${item.enabled ? 'is-ok' : ''}`}>
                        {item.enabled && <Check size={11} aria-hidden />}
                        {statusLabel}
                      </span>
                    </div>
                    <p className="pm-muted">{resolvePluginText(pres.tagline, lang)}</p>
                  </div>
                </label>
              )
            })}

            {needsRiskAck && (
              <label className="pm-risk-check" data-testid="ps-bundle-risk-ack-label">
                <input
                  type="checkbox"
                  data-testid="ps-bundle-risk-ack"
                  checked={riskChecked}
                  disabled={busy}
                  onChange={(e) => setRiskChecked(e.target.checked)}
                />
                <span>
                  <ShieldAlert size={14} aria-hidden />{' '}
                  {t('plugins.store.bundle.riskAck', {
                    plugins: riskyUninstalled.map((i) => resolvePluginText(i.displayName, lang) || i.id).join(', '),
                  })}
                </span>
              </label>
            )}
          </div>
        )}

        <footer className="pm-modal-foot">
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('plugins.market.cancel')}
          </Button>
          <Button
            variant={isMinimal ? 'secondary' : 'primary'}
            data-testid="ps-bundle-apply-btn"
            disabled={!canApply}
            onClick={() => onApply(bundle, selectedIds, { confirmRisk: needsRiskAck ? riskChecked : false })}
          >
            {busy
              ? t('plugins.store.bundle.applying')
              : allSelectedActive
                ? t(isMinimal ? 'plugins.store.bundle.alreadyMinimalBtn' : 'plugins.store.bundle.allActiveBtn')
                : isMinimal
                  ? t('plugins.store.bundle.applyMinimal')
                  : t('plugins.store.bundle.apply', { count: selectedIds.length })}
          </Button>
        </footer>
      </div>
    </Overlay>
  )
}
