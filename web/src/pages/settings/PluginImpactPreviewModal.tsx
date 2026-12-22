/**
 * AI-Native Pre-Install Impact Preview Card Modal (`0.2.0` Phase 5).
 * Shows injected MCP tools & token budget share, prompt slots, bot templates with kernel security floors,
 * requested permissions, outbound domains, sidecar isolation, taint/sensitive-session protection,
 * upgrade diffs, and mandatory risk-confirmation gate for community/unsigned plugins.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, Bot, Cpu, ExternalLink, Link2, Lock, ShieldAlert, ShieldCheck, Wrench } from 'lucide-react'
import { Button, Overlay } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { resolvePluginText, type InstallImpactPreviewView } from '../../lib/api/plugins'
import { canConfirmInstallPreview, safeExternalHttpUrl } from './pluginMarketplaceModel'

export interface PluginImpactPreviewModalProps {
  preview: InstallImpactPreviewView | null
  busy: boolean
  repo?: string | null
  homepage?: string | null
  onCancel: () => void
  onConfirm: (opts: { confirmRisk: boolean }) => void
}

export function PluginImpactPreviewModal({
  preview,
  busy,
  repo,
  homepage,
  onCancel,
  onConfirm,
}: PluginImpactPreviewModalProps) {
  const t = useT()
  const lang = useLang()
  const [riskChecked, setRiskChecked] = useState(false)

  // Always reset risk confirmation whenever the target plugin/version/origin changes or modal closes
  useEffect(() => {
    setRiskChecked(false)
  }, [preview?.pluginId, preview?.version, preview?.origin, preview])

  if (!preview) return null

  const displayName = resolvePluginText(preview.displayName, lang) || preview.pluginId
  const description = resolvePluginText(preview.description, lang)
  const privacySummary = resolvePluginText(preview.privacyStatement?.summary, lang)
  const canConfirm = canConfirmInstallPreview(preview, riskChecked, busy)

  const tools = Array.isArray(preview.tools) ? preview.tools : []
  const prompts = Array.isArray(preview.prompts) ? preview.prompts : []
  const contextProviders = Array.isArray(preview.contextProviders) ? preview.contextProviders : []
  const botTemplates = Array.isArray(preview.botTemplates) ? preview.botTemplates : []
  const riskWarnings = Array.isArray(preview.riskWarnings) ? preview.riskWarnings : []
  const requiredDependencies = Array.isArray(preview.requiredDependencies) ? preview.requiredDependencies : []
  const perms = preview.permissions ?? {
    raw: [],
    outboundDomains: [],
    oauthProviders: [],
    deviceVerbs: [],
    storage: [],
    aiInjectionScopes: [],
  }
  const safeHomepage = safeExternalHttpUrl(homepage)
  const compareUrl =
    preview.upgradeDiff && repo && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)
      ? safeExternalHttpUrl(
          `https://github.com/${repo}/compare/v${encodeURIComponent(preview.upgradeDiff.fromVersion)}...v${encodeURIComponent(preview.upgradeDiff.toVersion)}`,
        )
      : null

  const hasUpgradeChanges = Boolean(
    preview.upgradeDiff
      && (
        preview.upgradeDiff.addedTools.length > 0
        || preview.upgradeDiff.removedTools.length > 0
        || preview.upgradeDiff.addedPermissions.length > 0
        || preview.upgradeDiff.addedOutboundDomains.length > 0
      ),
  )

  return (
    <Overlay
      open={Boolean(preview)}
      onClose={busy ? () => {} : onCancel}
      title={t('plugins.market.preview.title')}
      wide
      ariaLabel={t('plugins.market.preview.title')}
    >
      <div className="pm-modal-sheet" data-testid="plugin-impact-preview-modal">
        <div className="pm-modal-head">
          <div className="pm-modal-title-row">
            <div className="pm-preview-id">
              <strong>{displayName}</strong>
              <code>{preview.pluginId}@{preview.version}</code>
            </div>
            <div className="pm-badges">
              <span className={`pm-badge pm-badge--${preview.trustTier}`}>
                {t(`plugins.tier.${preview.trustTier}`)}
              </span>
              {preview.origin === 'registry' && (
                <span className="pm-badge pm-badge--official">{t('plugins.market.badge.registry')}</span>
              )}
              {preview.origin !== 'builtin' && (
                <span className={`pm-badge ${preview.trustTier === 'verified' ? 'pm-badge--verified' : 'pm-badge--warn'}`}>
                  {t(preview.trustTier === 'verified' ? 'plugins.market.badge.reviewed' : 'plugins.market.badge.unreviewed')}
                </span>
              )}
              <span className={`pm-badge ${preview.capabilityTier === 'high_risk_human_gate' ? 'pm-badge--warn' : 'pm-badge--ok'}`}>
                {t(preview.capabilityTier === 'high_risk_human_gate' ? 'plugins.market.badge.highRisk' : 'plugins.market.badge.lowRisk')}
              </span>
            </div>
          </div>
          <p className="pm-muted">{t('plugins.market.preview.subtitle')}</p>
          {description && <p className="pm-desc">{description}</p>}
          {safeHomepage && (
            <a className="pm-ext-link" href={safeHomepage} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={12} aria-hidden /> {safeHomepage}
            </a>
          )}
        </div>

        <div className="pm-modal-body">
          {riskWarnings.length > 0 && (
            <div className="pm-alert pm-alert--warn" data-testid="preview-risk-warnings">
              <AlertTriangle size={16} aria-hidden />
              <ul>
                {riskWarnings.map((w, idx) => <li key={idx}>{w}</li>)}
              </ul>
            </div>
          )}

          {requiredDependencies.length > 0 && (
            <section className="pm-preview-sec" data-testid="preview-dependencies-section">
              <h4><Link2 size={14} aria-hidden /> {t('plugins.market.preview.depsHeading', { count: requiredDependencies.length })}</h4>
              <ul className="pm-compact-list">
                {requiredDependencies.map((dep) => {
                  const depName = resolvePluginText(dep.displayName, lang) || dep.pluginId
                  const depPerms = dep.permissions
                  const depNotes: string[] = []
                  if (depPerms.outboundDomains.length > 0) depNotes.push(`domains: ${depPerms.outboundDomains.join(', ')}`)
                  if (depPerms.deviceVerbs.length > 0) depNotes.push(`verbs: ${depPerms.deviceVerbs.join(', ')}`)
                  if (depPerms.aiInjectionScopes.length > 0) depNotes.push(`ai: ${depPerms.aiInjectionScopes.join(', ')}`)
                  return (
                    <li key={dep.pluginId} data-testid={`preview-dep-${dep.pluginId}`}>
                      <strong>{depName}</strong>
                      <code>{dep.pluginId}@{dep.version}</code>
                      <span className={`pm-badge pm-badge--${dep.trustTier}`}>{t(`plugins.tier.${dep.trustTier}`)}</span>
                      <span className={`pm-pill ${dep.status === 'will_install' ? 'pm-pill--warn' : dep.status === 'active' ? 'pm-pill--info' : ''}`}>
                        {t(`plugins.market.preview.depStatus.${dep.status}`)}
                      </span>
                      {depNotes.length > 0 && <span className="pm-muted">{depNotes.join(' · ')}</span>}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {preview.upgradeDiff && (
            <section className="pm-preview-sec" data-testid="preview-upgrade-diff">
              <div className="pm-modal-title-row">
                <h4>{t('plugins.market.preview.upgradeDiffHeading', { from: preview.upgradeDiff.fromVersion, to: preview.upgradeDiff.toVersion })}</h4>
                {compareUrl && (
                  <a className="pm-ext-link" href={compareUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={12} aria-hidden /> {t('plugins.market.preview.compareSource')}
                  </a>
                )}
              </div>
              {!hasUpgradeChanges ? (
                <p className="pm-muted">{t('plugins.market.preview.upgradeDiffNone')}</p>
              ) : (
                <div className="pm-kv-list">
                  {preview.upgradeDiff.addedTools.length > 0 && (
                    <div><strong>{t('plugins.market.preview.diffAddedTools')}</strong> <code>{preview.upgradeDiff.addedTools.join(', ')}</code></div>
                  )}
                  {preview.upgradeDiff.removedTools.length > 0 && (
                    <div><strong>{t('plugins.market.preview.diffRemovedTools')}</strong> <code>{preview.upgradeDiff.removedTools.join(', ')}</code></div>
                  )}
                  {preview.upgradeDiff.addedPermissions.length > 0 && (
                    <div><strong>{t('plugins.market.preview.diffAddedPerms')}</strong> <code>{preview.upgradeDiff.addedPermissions.join(', ')}</code></div>
                  )}
                  {preview.upgradeDiff.addedOutboundDomains.length > 0 && (
                    <div><strong>{t('plugins.market.preview.diffAddedDomains')}</strong> <code>{preview.upgradeDiff.addedOutboundDomains.join(', ')}</code></div>
                  )}
                </div>
              )}
            </section>
          )}

          <section className="pm-preview-sec" data-testid="preview-tools-section">
            <h4><Wrench size={14} aria-hidden /> {t('plugins.market.preview.toolsHeading')}</h4>
            <p className="pm-muted">
              {t('plugins.market.preview.toolsBudget', {
                direct: preview.toolBudget.directToolCount,
                folded: preview.toolBudget.foldedToolCount,
                limitTools: preview.toolBudget.budgetLimitTools,
                tokens: preview.toolBudget.estimatedSchemaTokens,
                limitTokens: preview.toolBudget.budgetLimitSchemaTokens,
                pct: preview.toolBudget.tokenBudgetPercent,
              })}
            </p>
            <p className="pm-muted">
              {t('plugins.market.preview.toolsBreakdown', {
                read: preview.toolBudget.readToolCount,
                act: preview.toolBudget.actToolCount,
              })}
            </p>
            <div className="pm-budget-bar" role="progressbar" aria-valuenow={preview.toolBudget.tokenBudgetPercent} aria-valuemin={0} aria-valuemax={100}>
              <div
                className={`pm-budget-fill ${preview.toolBudget.tokenBudgetPercent > 70 ? 'is-high' : ''}`}
                style={{ width: `${Math.min(100, preview.toolBudget.tokenBudgetPercent)}%` }}
              />
            </div>
            {tools.length === 0 ? (
              <p className="pm-muted">{t('plugins.market.preview.noTools')}</p>
            ) : (
              <ul className="pm-tool-list">
                {tools.map((tool) => (
                  <li key={tool.wireName}>
                    <code>{tool.wireName}</code>
                    <span className={`pm-pill ${tool.tier === 'act' ? 'pm-pill--warn' : 'pm-pill--info'}`}>{tool.tier}</span>
                    {tool.tier === 'act' && <span className="pm-pill">{tool.taintPolicy}</span>}
                    {Array.isArray(tool.scopes) && tool.scopes.length > 0 && (
                      <span className="pm-muted">{tool.scopes.join(', ')}</span>
                    )}
                    <span className="pm-muted">~{tool.schemaTokens} tok</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="pm-preview-sec" data-testid="preview-prompts-section">
            <h4>{t('plugins.market.preview.promptsHeading')}</h4>
            {prompts.length === 0 && contextProviders.length === 0 ? (
              <p className="pm-muted">{t('plugins.market.preview.noPrompts')}</p>
            ) : (
              <>
                <p className="pm-muted">
                  {t('plugins.market.preview.promptsMeta', {
                    promptTok: preview.estimatedPromptTokens,
                    ctxTok: preview.estimatedContextTokens,
                  })}
                </p>
                <ul className="pm-compact-list">
                  {prompts.map((p) => (
                    <li key={p.id}>
                      <code>{p.id}</code>
                      {p.slot && <span className="pm-pill">{`{{${p.slot}}}`}</span>}
                      <span className="pm-muted">≤{p.maxTokens} tok</span>
                    </li>
                  ))}
                  {contextProviders.map((cp) => (
                    <li key={cp.id}>
                      <code>{cp.id}</code>
                      <span className="pm-pill">{cp.mode}</span>
                      <span className="pm-pill">{cp.minTaint}</span>
                      <span className="pm-muted">≤{cp.maxTokens} tok</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>

          {botTemplates.length > 0 && (
            <section className="pm-preview-sec" data-testid="preview-bots-section">
              <h4><Bot size={14} aria-hidden /> {t('plugins.market.preview.botsHeading')}</h4>
              <ul className="pm-compact-list">
                {botTemplates.map((bt) => {
                  const clamped = bt.declaredNativeToolPolicy !== bt.enforcedNativeToolPolicy
                  return (
                    <li key={bt.templateId}>
                      <strong>{resolvePluginText(bt.name, lang) || bt.templateId}</strong>
                      <code>{bt.templateId}</code>
                      <span className="pm-pill">{bt.cardinality}</span>
                      {bt.headless && <span className="pm-pill">{t('plugins.market.preview.botHeadless')}</span>}
                      <span className="pm-muted">
                        {t('plugins.market.preview.botPolicy', {
                          policy: bt.enforcedNativeToolPolicy,
                          relay: t(bt.enforcedAllowExternalMcpRelay ? 'plugins.market.preview.stateOn' : 'plugins.market.preview.stateOff'),
                        })}
                      </span>
                      {clamped && (
                        <span className="pm-pill pm-pill--warn">
                          {t('plugins.market.preview.botClamped', {
                            declared: bt.declaredNativeToolPolicy,
                            enforced: bt.enforcedNativeToolPolicy,
                          })}
                        </span>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          <section className="pm-preview-sec" data-testid="preview-permissions-section">
            <h4><Cpu size={14} aria-hidden /> {t('plugins.market.preview.permissionsHeading')}</h4>
            <p className="pm-muted">
              {t('plugins.market.preview.sidecar', {
                kind: preview.sidecar.runtimeKind,
                scope: preview.sidecar.stateScope ?? t('plugins.market.preview.valueNone'),
                placement: preview.sidecar.defaultPlacement ?? t('plugins.market.preview.valueInProcess'),
              })}
              {preview.sidecar.memoryLimitMb !== null && (
                <> · {t('plugins.market.preview.memoryLimit', { mb: preview.sidecar.memoryLimitMb })}</>
              )}
            </p>
            {preview.sidecar.requiresLocalExecConfirmation && (
              <p className="pm-muted">{t('plugins.market.preview.localExecRequired')}</p>
            )}
            {perms.storage.length > 0 && (
              <p className="pm-muted">{t('plugins.market.preview.storagePerms', { perms: perms.storage.join(', ') })}</p>
            )}
            {perms.aiInjectionScopes.length > 0 && (
              <p className="pm-muted">{t('plugins.market.preview.aiScopes', { scopes: perms.aiInjectionScopes.join(', ') })}</p>
            )}
            {perms.outboundDomains.length > 0 && (
              <p className="pm-muted">{t('plugins.market.preview.domains', { domains: perms.outboundDomains.join(', ') })}</p>
            )}
            {perms.oauthProviders.length > 0 && (
              <p className="pm-muted">{t('plugins.market.preview.oauth', { providers: perms.oauthProviders.join(', ') })}</p>
            )}
            {perms.deviceVerbs.length > 0 && (
              <p className="pm-muted">{t('plugins.market.preview.deviceVerbs', { verbs: perms.deviceVerbs.join(', ') })}</p>
            )}
          </section>

          <section className="pm-preview-sec pm-privacy-box" data-testid="preview-privacy-section">
            <h4>
              {preview.privacyStatement.sensitiveSessionBlocked ? <Lock size={14} aria-hidden /> : <ShieldCheck size={14} aria-hidden />}
              {' '}{t('plugins.market.preview.privacyHeading')}
            </h4>
            <p>{privacySummary}</p>
          </section>

          {preview.requiresRiskConfirmation && (
            <label className="pm-risk-check" data-testid="preview-risk-ack-label">
              <input
                type="checkbox"
                data-testid="preview-risk-ack-checkbox"
                checked={riskChecked}
                disabled={busy}
                onChange={(e) => setRiskChecked(e.target.checked)}
              />
              <span><ShieldAlert size={14} aria-hidden /> {t('plugins.market.preview.riskCheckLabel')}</span>
            </label>
          )}
        </div>

        <footer className="pm-modal-foot">
          <Button variant="ghost" onClick={onCancel} disabled={busy}>{t('plugins.market.cancel')}</Button>
          <Button
            variant="primary"
            data-testid="preview-confirm-install-btn"
            disabled={!canConfirm}
            onClick={() => onConfirm({ confirmRisk: riskChecked || !preview.requiresRiskConfirmation })}
          >
            {busy ? t('plugins.market.preview.installing') : t('plugins.market.preview.confirmInstall')}
          </Button>
        </footer>
      </div>
    </Overlay>
  )
}
