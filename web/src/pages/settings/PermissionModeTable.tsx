/**
 * Settings > Agents: read-only "platform tier -> native CLI mode" reference, rendered straight from the protocol
 * catalog that the device adapters use (packages/protocol/src/permission-modes.ts), so this table can never drift
 * from what a session actually launches with.
 */
import { ShieldCheck } from 'lucide-react'
import { Card } from '../../ui'
import { useT } from '../../lib/i18n'
import {
  ENGINE_PERMISSION_CATALOGS,
  SESSION_PERMISSION_TIERS,
} from '../../../../packages/protocol/src/permission-modes.ts'

export function PermissionModeTable() {
  const t = useT()
  return (
    <Card className="settings-card" data-testid="permission-mode-table">
      <div className="row gap-2" style={{ alignItems: 'center' }}>
        <ShieldCheck size={17} aria-hidden />
        <h3>{t('settings.permModes.title')}</h3>
      </div>
      <p className="muted" style={{ margin: '6px 0 10px', fontSize: 12.5 }}>{t('settings.permModes.sub')}</p>
      <div className="settings-table-wrap">
        <table className="settings-table">
          <thead>
            <tr>
              <th>{t('settings.permModes.agent')}</th>
              {SESSION_PERMISSION_TIERS.map((tier) => (
                <th key={tier}>{t(`cx.perm.${tier}`)}</th>
              ))}
              <th>{t('settings.permModes.noPrompt')}</th>
            </tr>
          </thead>
          <tbody>
            {ENGINE_PERMISSION_CATALOGS.map((cat) => (
              <tr key={cat.engine} data-engine={cat.engine}>
                <td className="settings-table-agent" data-label={t('settings.permModes.agent')}>{cat.displayName}</td>
                {SESSION_PERMISSION_TIERS.map((tier) => (
                  <td key={tier} data-label={t(`cx.perm.${tier}`)}><code className="settings-mode-code">{cat.tierMode[tier]}</code></td>
                ))}
                <td className="settings-table-mech" data-label={t('settings.permModes.noPrompt')} title={cat.note}>{t(`settings.permModes.mech.${cat.fullMode}`)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
