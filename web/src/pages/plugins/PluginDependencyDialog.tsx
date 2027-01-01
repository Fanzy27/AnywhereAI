/**
 * Dependency Conflict & Missing-Dependency Confirmation Dialog (`#/plugins` & `#/settings`).
 * Handles:
 *  - `disable` / `uninstall`: warns about active dependent plugins and offers one-click cascade.
 *  - `enable`: informs about missing required dependencies (`409 missing_required_dependencies`)
 *    and offers one-click chained enable/setup.
 */
import { AlertTriangle, Link2 } from 'lucide-react'
import { Button, Overlay } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { resolvePluginText, type MarketplaceDiscoverItemView } from '../../lib/api/plugins'
import { PluginIconTile } from '../../features/plugins/PluginIcon'
import { resolvePluginPresentation } from '../settings/pluginMarketplaceModel'

export interface DependencyConflictState {
  action: 'disable' | 'uninstall' | 'enable'
  mode?: 'keep_data' | 'purge'
  target: MarketplaceDiscoverItemView
  dependentIds: string[]
  hasUninstalled?: boolean
}

export function PluginDependencyDialog({
  conflict,
  catalog,
  busy,
  onCancel,
  onConfirmCascade,
}: {
  conflict: DependencyConflictState | null
  catalog: readonly MarketplaceDiscoverItemView[]
  busy: boolean
  onCancel: () => void
  onConfirmCascade: (conflict: DependencyConflictState) => void
}) {
  const t = useT()
  const lang = useLang()

  if (!conflict) return null

  const byId = new Map(catalog.map((i) => [i.id, i]))
  const targetName = resolvePluginText(conflict.target.displayName, lang) || conflict.target.id
  const related = conflict.dependentIds.map((id) => {
    const item = byId.get(id)
    const pres = item ? resolvePluginPresentation(item) : null
    return {
      id,
      name: item ? resolvePluginText(item.displayName, lang) || id : id,
      icon: pres?.icon ?? 'puzzle',
      accent: pres?.accentColor ?? '#64748b',
    }
  })

  const isEnable = conflict.action === 'enable'
  const title = isEnable
    ? t('plugins.store.depEnable.title')
    : t('plugins.store.depConflict.title')
  const body = isEnable
    ? t('plugins.store.depEnable.body', { name: targetName, count: related.length })
    : t(
        conflict.action === 'uninstall'
          ? 'plugins.store.depConflict.bodyUninstall'
          : 'plugins.store.depConflict.bodyDisable',
        { name: targetName, count: related.length },
      )
  const confirmLabel = isEnable
    ? t('plugins.store.depEnable.confirm')
    : t(
        conflict.action === 'uninstall'
          ? 'plugins.store.depConflict.confirmUninstall'
          : 'plugins.store.depConflict.confirmDisable',
      )

  return (
    <Overlay
      open={Boolean(conflict)}
      onClose={busy ? () => {} : onCancel}
      title={title}
      ariaLabel={title}
    >
      <div className="pm-modal-sheet" data-testid="ps-dependency-conflict-modal">
        <div className={`pm-alert ${isEnable ? '' : 'pm-alert--warn'}`}>
          {isEnable ? <Link2 size={16} aria-hidden /> : <AlertTriangle size={16} aria-hidden />}
          <div className="grow">
            <strong>{body}</strong>
          </div>
        </div>
        <div className="ps-dep-conflict-list">
          {related.map((dep) => (
            <div key={dep.id} className="ps-dep-conflict-row">
              <PluginIconTile name={dep.icon} accent={dep.accent} size="xs" />
              <div className="ps-dep-conflict-copy">
                <strong>{dep.name}</strong>
                <span className="pm-muted">{dep.id}</span>
              </div>
            </div>
          ))}
        </div>
        <footer className="pm-modal-foot">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            {t('plugins.market.cancel')}
          </Button>
          <Button
            variant={isEnable ? 'primary' : 'danger'}
            data-testid="ps-dep-cascade-confirm-btn"
            disabled={busy}
            onClick={() => onConfirmCascade(conflict)}
          >
            {confirmLabel}
          </Button>
        </footer>
      </div>
    </Overlay>
  )
}
