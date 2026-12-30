/**
 * AI-Native Pre-Install Impact Preview Card Modal (`0.2.0` Phase 5 · Scheme A Redesign).
 *
 * Scheme A ("Quiet Icon Strip + Drill-Down Drawer"):
 *  - Calm monochrome hero with plugin icon, trust tier, version, and concise description
 *  - Plain-language "What you'll get" capability highlights
 *  - Clickable Quiet Cat Clan Bot icon strip -> slide-over detail drawer explaining duties,
 *    triggers, kernel-enforced allowed vs hard-blocked boundaries, and granted tools
 *  - Localized plain-language "Before you install" risk & privacy summary (zero raw English clutter)
 *  - Collapsible "Technical Details & AI Context Budget" accordion separating regular user-session
 *    tools from background Bot-only tools, showing prompt previews, sidecar isolation, and wire names
 *  - Mandatory local-execution & community risk confirmation gates (fail-closed)
 */
import { useEffect, useState, type ReactNode } from 'react'
import {
  BookOpen,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  GitBranch,
  Inbox,
  LayoutPanelLeft,
  Link2,
  Lock,
  Puzzle,
  Radio,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from 'lucide-react'
import { BotAvatar, Button, Overlay } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import {
  resolvePluginText,
  type InstallImpactPreviewView,
  type InstallImpactRiskWarningItemView,
} from '../../lib/api/plugins'
import { canConfirmInstallPreview, safeExternalHttpUrl } from './pluginMarketplaceModel'

export interface PluginImpactPreviewModalProps {
  preview: InstallImpactPreviewView | null
  busy: boolean
  repo?: string | null
  homepage?: string | null
  /** Optional initial accordion state (defaults to collapsed). */
  defaultTechOpen?: boolean
  /** Optional initial open Bot drawer index (defaults to closed). */
  defaultBotIdx?: number | null
  onCancel: () => void
  onConfirm: (opts: { confirmRisk: boolean; confirmLocalExec?: boolean }) => void
}

function renderPluginGlyph(icon: string | undefined, pluginId: string): ReactNode {
  const key = (icon || '').toLowerCase()
  if (key === 'git-branch' || pluginId.includes('worktree')) return <GitBranch size={19} strokeWidth={1.8} aria-hidden />
  if (key === 'book-open' || pluginId.includes('literature')) return <BookOpen size={19} strokeWidth={1.8} aria-hidden />
  if (key === 'sparkles' || pluginId.includes('reports')) return <Sparkles size={19} strokeWidth={1.8} aria-hidden />
  if (key === 'file-text' || pluginId.includes('docs')) return <FileText size={19} strokeWidth={1.8} aria-hidden />
  if (key === 'calendar-days' || pluginId.includes('daily')) return <CalendarDays size={19} strokeWidth={1.8} aria-hidden />
  if (key === 'inbox' || pluginId.includes('inbox')) return <Inbox size={19} strokeWidth={1.8} aria-hidden />
  if (key === 'radio' || pluginId.includes('sources')) return <Radio size={19} strokeWidth={1.8} aria-hidden />
  return <Puzzle size={19} strokeWidth={1.8} aria-hidden />
}

function translateLegacyWarning(raw: string, t: ReturnType<typeof useT>): { severity: 'warn' | 'info'; title: string; detail: string } {
  const lower = raw.toLowerCase()
  if (lower.includes('sideloaded') || lower.includes('unverified')) {
    return { severity: 'warn', title: t('plugins.market.preview.legacyWarnSideloadTitle'), detail: raw }
  }
  if (lower.includes('high-capability') || lower.includes('high-risk')) {
    return { severity: 'warn', title: t('plugins.market.preview.legacyWarnHighCapTitle'), detail: raw }
  }
  if (lower.includes('outbound network domains')) {
    return { severity: 'info', title: t('plugins.market.preview.legacyWarnDomainsTitle'), detail: raw }
  }
  if (lower.includes('inject tools and prompts')) {
    return { severity: 'info', title: t('plugins.market.preview.legacyWarnUserSessTitle'), detail: raw }
  }
  if (lower.includes('local device sidecar')) {
    return { severity: 'warn', title: t('plugins.market.preview.legacyWarnLocalExecTitle'), detail: raw }
  }
  return { severity: 'warn', title: t('plugins.market.preview.legacyWarnGenericTitle'), detail: raw }
}

export function PluginImpactPreviewModal({
  preview,
  busy,
  repo,
  homepage,
  defaultTechOpen = false,
  defaultBotIdx = null,
  onCancel,
  onConfirm,
}: PluginImpactPreviewModalProps) {
  const t = useT()
  const lang = useLang()
  const [riskChecked, setRiskChecked] = useState(false)
  const [localExecChecked, setLocalExecChecked] = useState(false)
  const [techOpen, setTechOpen] = useState(defaultTechOpen)
  const [activeBotIdx, setActiveBotIdx] = useState<number | null>(defaultBotIdx)

  // Always reset confirmation gates & transient drawers whenever target plugin/version/origin changes
  useEffect(() => {
    setRiskChecked(false)
    setLocalExecChecked(false)
    setTechOpen(defaultTechOpen)
    setActiveBotIdx(defaultBotIdx)
  }, [preview?.pluginId, preview?.version, preview?.origin, defaultTechOpen, defaultBotIdx])

  if (!preview) return null

  const displayName = resolvePluginText(preview.displayName, lang) || preview.pluginId
  const tagline = resolvePluginText(preview.presentation?.tagline, lang) || resolvePluginText(preview.description, lang)
  const privacySummary = resolvePluginText(preview.privacyStatement?.summary, lang)
  const requiresLocalExec = Boolean(preview.sidecar?.requiresLocalExecConfirmation)
  const canConfirm = canConfirmInstallPreview(preview, riskChecked, busy, localExecChecked)

  const tools = Array.isArray(preview.tools) ? preview.tools : []
  const prompts = Array.isArray(preview.prompts) ? preview.prompts : []
  const contextProviders = Array.isArray(preview.contextProviders) ? preview.contextProviders : []
  const botTemplates = Array.isArray(preview.botTemplates) ? preview.botTemplates : []
  const riskWarnings = Array.isArray(preview.riskWarnings) ? preview.riskWarnings : []
  const riskWarningItems: InstallImpactRiskWarningItemView[] = Array.isArray(preview.riskWarningItems)
    ? preview.riskWarningItems
    : []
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

  // Derive plain-language "What you'll get" items from manifest presentation or UI/tool summary
  const capabilityHighlights: Array<{ title: string; desc: string; icon: 'layout' | 'terminal' | 'sparkles' }> = []
  if (Array.isArray(preview.presentation?.highlights) && preview.presentation.highlights.length > 0) {
    preview.presentation.highlights.slice(0, 3).forEach((h, idx) => {
      capabilityHighlights.push({
        title: resolvePluginText(h.title, lang),
        desc: resolvePluginText(h.description, lang),
        icon: idx === 0 ? 'layout' : idx === 1 ? 'terminal' : 'sparkles',
      })
    })
  } else {
    const ui = preview.uiSummary
    if (ui?.replacesCoreTabs?.length) {
      capabilityHighlights.push({
        title: t('plugins.market.preview.whatYouGetFallbackReplaceTab', { tab: ui.replacesCoreTabs.join(', ') }),
        desc: t('plugins.market.preview.whatYouGetFallbackReplaceTabDesc'),
        icon: 'layout',
      })
    }
    const uiCount = (ui?.navItems ?? 0) + (ui?.inspectorTabs ?? 0) + (ui?.draftOptions ?? 0) + (ui?.quickSettings ?? 0) + (ui?.widgets ?? 0)
    if (uiCount > 0) {
      capabilityHighlights.push({
        title: t('plugins.market.preview.whatYouGetFallbackUi'),
        desc: t('plugins.market.preview.whatYouGetFallbackUiDesc', { count: uiCount }),
        icon: 'sparkles',
      })
    }
    if (tools.length > 0) {
      capabilityHighlights.push({
        title: t('plugins.market.preview.whatYouGetFallbackTools', { count: tools.length }),
        desc: t('plugins.market.preview.whatYouGetFallbackToolsDesc'),
        icon: 'terminal',
      })
    }
  }

  // Normalized localized notices (prefer structured bilingual riskWarningItems; gracefully fallback to legacy riskWarnings)
  const notices: Array<{ severity: 'warn' | 'info'; title: string; detail: string }> = riskWarningItems.length > 0
    ? riskWarningItems.map((it) => ({
        severity: it.severity,
        title: resolvePluginText(it.title, lang),
        detail: resolvePluginText(it.detail, lang),
      }))
    : riskWarnings.map((raw) => translateLegacyWarning(raw, t))
  const hasWarnNotice = notices.some((n) => n.severity === 'warn') || preview.requiresRiskConfirmation

  // Split user-session tools vs bot-only tools for transparent budget inspection (parity with Core `tool-epochs.ts` & `registry.ts`)
  const isUserSessionScope = (scopes: readonly string[]): boolean =>
    scopes.includes('workspace_sessions') || scopes.includes('all_user_sessions')
  const userSessionTools = tools.filter((tool) => isUserSessionScope(tool.scopes ?? []))
  const botOnlyTools = tools.filter((tool) => !isUserSessionScope(tool.scopes ?? []))
  const userToolCount = preview.toolBudget.userSessionToolCount ?? userSessionTools.length
  const botOnlyCount = preview.toolBudget.botOnlyToolCount ?? botOnlyTools.length
  const userPct = preview.toolBudget.userSessionTokenBudgetPercent ?? preview.toolBudget.tokenBudgetPercent
  const userTok = preview.toolBudget.userSessionSchemaTokens ?? preview.toolBudget.estimatedSchemaTokens

  const techSummaryLabel = userToolCount === 0 && botOnlyCount > 0
    ? t('plugins.market.preview.techSummaryBotOnly', { botTools: botOnlyCount })
    : botOnlyCount > 0
      ? t('plugins.market.preview.techSummaryUserWithBot', {
          userTools: userToolCount,
          pct: userPct,
          botTools: botOnlyCount,
        })
      : t('plugins.market.preview.techSummaryUser', {
          userTools: userToolCount,
          pct: userPct,
        })

  const formatScopeList = (scopes: readonly string[]): string => {
    if (!scopes || scopes.length === 0) return t('plugins.market.preview.scopeAll')
    return scopes
      .map((s) => {
        if (s === 'workspace_sessions') return t('plugins.market.preview.scopeUser')
        if (s === 'plugin_bots') return t('plugins.market.preview.scopeBot')
        if (s === 'all_user_sessions') return t('plugins.market.preview.scopeAll')
        if (s === 'steward_bots') return t('plugins.market.preview.scopeSteward')
        return s
      })
      .join(' · ')
  }

  const formatBotPolicyBadge = (policy: string): string => {
    if (policy === 'readonly_sandbox') return t('plugins.market.preview.botPolicyReadonly')
    if (policy === 'deny_all') return t('plugins.market.preview.botPolicyDenyAll')
    if (policy === 'project_scoped') return t('plugins.market.preview.botPolicyProject')
    if (policy === 'full') return t('plugins.market.preview.botPolicyFull')
    return policy
  }

  const formatBotCardinality = (cardinality: string, autoProvision?: boolean): string => {
    if (cardinality === 'per_project') {
      return autoProvision
        ? t('plugins.market.preview.botCardPerProjectAuto')
        : t('plugins.market.preview.botCardPerProject')
    }
    if (cardinality === 'singleton') return t('plugins.market.preview.botCardSingleton')
    if (cardinality === 'multi') return t('plugins.market.preview.botCardMulti')
    return cardinality
  }

  const activeBot = activeBotIdx !== null ? botTemplates[activeBotIdx] ?? null : null

  const handleOverlayClose = () => {
    if (activeBotIdx !== null) {
      setActiveBotIdx(null)
      return
    }
    if (!busy) onCancel()
  }

  const renderToolRow = (tool: InstallImpactPreviewView['tools'][number]) => {
    const isAct = tool.tier === 'act'
    const taintLabel = isAct
      ? tool.taintPolicy === 'safe_scoped_sink'
        ? t('plugins.market.preview.taintScoped')
        : t('plugins.market.preview.taintStrict')
      : null
    return (
      <li key={tool.wireName} className="pm-a-tool-row">
        <div className="pm-a-tool-main">
          <div className="pm-a-tool-human">
            <span>{tool.description || tool.name}</span>
            <span className={`pm-a-tag ${isAct ? 'pm-a-tag--warn' : ''}`}>
              {isAct ? t('plugins.market.preview.tierAct') : t('plugins.market.preview.tierRead')}
            </span>
            {taintLabel && <span className="pm-a-tag pm-a-tag--outline">{taintLabel}</span>}
          </div>
          <div className="pm-a-tool-wire">
            <code>{tool.wireName}</code>
            {isAct && <span> · {tool.taintPolicy}</span>}
          </div>
        </div>
        <div className="pm-a-tool-right">
          <code className="pm-a-tok">~{tool.schemaTokens} tok</code>
          <span className="pm-a-scope">{formatScopeList(tool.scopes)}</span>
        </div>
      </li>
    )
  }

  return (
    <Overlay
      open={Boolean(preview)}
      onClose={handleOverlayClose}
      title={t('plugins.market.preview.title')}
      className="pm-impact-overlay"
      ariaLabel={t('plugins.market.preview.title')}
    >
      <div className="pm-modal-sheet pm-a-sheet" data-testid="plugin-impact-preview-modal">
        <div className="pm-a-body">
          {/* 1. Calm Hero Identity */}
          <div className="pm-a-hero">
            <div className="pm-a-plugin-tile" aria-hidden>
              {renderPluginGlyph(preview.icon, preview.pluginId)}
            </div>
            <div className="pm-a-hero-copy">
              <div className="pm-a-title-line">
                <strong>{displayName}</strong>
                <span className="pm-a-tag">{t(`plugins.tier.${preview.trustTier}`)}</span>
                <span className="pm-a-tag pm-a-tag--outline pm-a-tag--mono">v{preview.version}</span>
                {preview.trustTier === 'official' ? (
                  <span className="pm-a-tag pm-a-tag--ok">{t('plugins.market.preview.officialVerified')}</span>
                ) : (
                  <span className={`pm-a-tag ${preview.trustTier === 'verified' ? 'pm-a-tag--ok' : 'pm-a-tag--warn'}`}>
                    {t(preview.trustTier === 'verified' ? 'plugins.market.badge.reviewed' : 'plugins.market.badge.unreviewed')}
                  </span>
                )}
              </div>
              {tagline && <p className="pm-a-tagline">{tagline}</p>}
              {safeHomepage && (
                <a className="pm-ext-link" href={safeHomepage} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={12} aria-hidden /> {safeHomepage}
                </a>
              )}
            </div>
          </div>

          {/* 2. Required Dependencies (when present) */}
          {requiredDependencies.length > 0 && (
            <section className="pm-a-sec" data-testid="preview-dependencies-section">
              <div className="pm-a-sec-label">
                <span>{t('plugins.market.preview.depsHeading', { count: requiredDependencies.length })}</span>
              </div>
              <div className="pm-a-dep-list">
                {requiredDependencies.map((dep) => {
                  const depName = resolvePluginText(dep.displayName, lang) || dep.pluginId
                  return (
                    <div key={dep.pluginId} className="pm-a-dep-row" data-testid={`preview-dep-${dep.pluginId}`}>
                      <div className="pm-a-dep-left">
                        <Link2 size={13} aria-hidden />
                        <strong>{depName}</strong>
                        <code>{dep.pluginId}@{dep.version}</code>
                      </div>
                      <span
                        className={`pm-a-tag ${
                          dep.status === 'active'
                            ? 'pm-a-tag--ok'
                            : dep.status === 'will_install' || dep.status === 'unavailable'
                              ? 'pm-a-tag--warn'
                              : ''
                        }`}
                      >
                        {t(`plugins.market.preview.depStatus.${dep.status}`)}
                      </span>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* 3. Upgrade Diff (when upgrading an installed version) */}
          {preview.upgradeDiff && (
            <section className="pm-a-sec" data-testid="preview-upgrade-diff">
              <div className="pm-a-sec-label">
                <span>{t('plugins.market.preview.upgradeDiffHeading', { from: preview.upgradeDiff.fromVersion, to: preview.upgradeDiff.toVersion })}</span>
                {compareUrl && (
                  <a className="pm-ext-link" href={compareUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={12} aria-hidden /> {t('plugins.market.preview.compareSource')}
                  </a>
                )}
              </div>
              <div className="pm-a-notice-card">
                {!hasUpgradeChanges ? (
                  <div className="pm-a-notice-item">
                    <span className="pm-a-dot pm-a-dot--ok" aria-hidden />
                    <div className="pm-a-notice-copy">
                      <p>{t('plugins.market.preview.upgradeDiffNone')}</p>
                    </div>
                  </div>
                ) : (
                  <div className="pm-a-notice-item">
                    <div className="pm-a-notice-copy pm-kv-list">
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
                  </div>
                )}
              </div>
            </section>
          )}

          {/* 4. Plain-Language "What you'll get" */}
          {capabilityHighlights.length > 0 && (
            <section className="pm-a-sec" data-testid="preview-highlights-section">
              <div className="pm-a-sec-label">
                <span>{t('plugins.market.preview.whatYouGet')}</span>
              </div>
              <div className="pm-a-cap-list">
                {capabilityHighlights.map((item, idx) => (
                  <div key={idx} className="pm-a-cap-row">
                    <span className="pm-a-cap-ic" aria-hidden>
                      {item.icon === 'layout' ? (
                        <LayoutPanelLeft size={13} />
                      ) : item.icon === 'terminal' ? (
                        <Terminal size={13} />
                      ) : (
                        <Sparkles size={13} />
                      )}
                    </span>
                    <div className="pm-a-cap-copy">
                      <strong>{item.title}</strong>
                      <span>{item.desc}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 5. Scheme A Signature: Quiet Cat Clan Bot Icon Strip -> Click to Slide-Over Drawer */}
          {botTemplates.length > 0 && (
            <section className="pm-a-sec" data-testid="preview-bots-section">
              <div className="pm-a-sec-label">
                <span>{t('plugins.market.preview.botsSection')}</span>
                <span className="pm-a-sec-hint">{t('plugins.market.preview.botsTapHint')}</span>
              </div>
              <div className="pm-a-bot-strip">
                {botTemplates.map((bt, idx) => {
                  const botName = resolvePluginText(bt.name, lang) || bt.templateId
                  const botRole = resolvePluginText(bt.role, lang) || formatBotCardinality(bt.cardinality, bt.autoProvision)
                  const clamped = bt.declaredNativeToolPolicy !== bt.enforcedNativeToolPolicy
                  return (
                    <button
                      key={bt.templateId}
                      type="button"
                      className="pm-a-bot-chip"
                      data-testid={`preview-bot-chip-${bt.templateId}`}
                      onClick={() => setActiveBotIdx(idx)}
                    >
                      <span className="pm-a-bot-avatar" aria-hidden>
                        <BotAvatar
                          agent={{ id: bt.templateId, name: botName, role: botRole, kind: 'server-bot' }}
                          size={22}
                        />
                      </span>
                      <span className="pm-a-bot-copy">
                        <span className="pm-a-bot-title">
                          <span>{botName}</span>
                          <span className="pm-a-tag pm-a-tag--xs">{formatBotPolicyBadge(bt.enforcedNativeToolPolicy)}</span>
                          {clamped && (
                            <span className="pm-a-tag pm-a-tag--xs pm-a-tag--warn">
                              {t('plugins.market.preview.botClamped', {
                                declared: bt.declaredNativeToolPolicy,
                                enforced: bt.enforcedNativeToolPolicy,
                              })}
                            </span>
                          )}
                        </span>
                        <span className="pm-a-bot-sub">{botRole}</span>
                      </span>
                      <span className="pm-a-bot-cta">
                        <span>{t('plugins.market.preview.botLearnMore')}</span>
                        <ChevronRight size={13} aria-hidden />
                      </span>
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          {/* 6. Plain-Language "Before you install" Risks & Privacy Shield */}
          <section className="pm-a-sec" data-testid="preview-risk-warnings">
            <div className="pm-a-sec-label">
              <span>{t('plugins.market.preview.beforeInstall')}</span>
              <span className="pm-a-tag pm-a-tag--ok pm-a-tag--xs">
                {preview.privacyStatement.sensitiveSessionBlocked ? <Lock size={11} aria-hidden /> : <ShieldCheck size={11} aria-hidden />}
                <span>{t('plugins.market.preview.privacyBadge')}</span>
              </span>
            </div>
            <div className={`pm-a-notice-card ${hasWarnNotice ? 'is-warn-accent' : ''}`}>
              {notices.length > 0 ? (
                notices.map((n, idx) => (
                  <div key={idx} className="pm-a-notice-item">
                    <span className={`pm-a-dot ${n.severity === 'warn' ? 'pm-a-dot--warn' : ''}`} aria-hidden />
                    <div className="pm-a-notice-copy">
                      <strong>{n.title}</strong>
                      <p>{n.detail}</p>
                    </div>
                  </div>
                ))
              ) : (
                <div className="pm-a-notice-item">
                  <span className="pm-a-dot pm-a-dot--ok" aria-hidden />
                  <div className="pm-a-notice-copy">
                    <strong>{t('plugins.market.preview.noWarningsTitle')}</strong>
                    <p>{t('plugins.market.preview.noWarningsDesc')}</p>
                  </div>
                </div>
              )}
              <div className="pm-a-notice-item" data-testid="preview-privacy-section">
                <span className="pm-a-dot pm-a-dot--ok" aria-hidden />
                <div className="pm-a-notice-copy">
                  <strong>{t('plugins.market.preview.privacySafeTitle')}</strong>
                  <p>{privacySummary}</p>
                </div>
              </div>
            </div>
          </section>

          {/* 7. Collapsible Technical Details & AI Context Budget */}
          <div className={`pm-a-tech ${techOpen ? 'is-open' : ''}`} data-testid="preview-tools-section">
            <button
              type="button"
              className="pm-a-tech-head"
              data-testid="preview-tech-toggle"
              aria-expanded={techOpen}
              onClick={() => setTechOpen((v) => !v)}
            >
              <span className="pm-a-tech-left">
                <Wrench size={13} aria-hidden />
                <strong>{t('plugins.market.preview.techDetails')}</strong>
                <span className="pm-a-tag pm-a-tag--mono">{techSummaryLabel}</span>
              </span>
              <ChevronDown size={14} className="pm-a-tech-chev" aria-hidden />
            </button>

            {techOpen && (
              <div className="pm-a-tech-body" data-testid="preview-tech-body">
                <div>
                  <div className="pm-a-tech-subhead">
                    <span>{t('plugins.market.preview.techBudgetHeading')}</span>
                    <code>
                      {userToolCount} / {preview.toolBudget.budgetLimitTools} · ~{userTok} / {preview.toolBudget.budgetLimitSchemaTokens} tok ({userPct}%)
                    </code>
                  </div>
                  <div
                    className="pm-budget-bar"
                    role="progressbar"
                    aria-valuenow={userPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className={`pm-budget-fill ${userPct <= 8 ? 'is-ok' : userPct > 70 ? 'is-high' : ''}`}
                      style={{ width: `${Math.max(userPct > 0 ? 3 : 0, Math.min(100, userPct))}%` }}
                    />
                  </div>
                </div>

                {tools.length === 0 ? (
                  <p className="pm-muted">{t('plugins.market.preview.noTools')}</p>
                ) : (
                  <>
                    {userSessionTools.length > 0 && (
                      <div>
                        <div className="pm-a-tech-subhead">
                          <span>{t('plugins.market.preview.techUserToolsHeading', { count: userSessionTools.length })}</span>
                        </div>
                        <ul className="pm-a-tool-rows">
                          {userSessionTools.map(renderToolRow)}
                        </ul>
                      </div>
                    )}
                    {botOnlyTools.length > 0 && (
                      <div>
                        <div className="pm-a-tech-subhead">
                          <span>{t('plugins.market.preview.techBotToolsHeading', { count: botOnlyTools.length })}</span>
                        </div>
                        <ul className="pm-a-tool-rows">
                          {botOnlyTools.map(renderToolRow)}
                        </ul>
                      </div>
                    )}
                  </>
                )}

                <div data-testid="preview-prompts-section">
                  <div className="pm-a-tech-subhead">
                    <span>{t('plugins.market.preview.techPromptsHeading')}</span>
                    <code>
                      {t('plugins.market.preview.promptsMeta', {
                        promptTok: preview.estimatedPromptTokens,
                        ctxTok: preview.estimatedContextTokens,
                      })}
                    </code>
                  </div>
                  {prompts.length === 0 && contextProviders.length === 0 ? (
                    <p className="pm-muted">{t('plugins.market.preview.noPrompts')}</p>
                  ) : (
                    <div className="pm-a-prompt-list">
                      {prompts.map((p) => {
                        const previewText = resolvePluginText(p.template, lang)
                        return (
                          <div key={p.id} className="pm-a-prompt-quote">
                            <div className="pm-a-prompt-head">
                              <code>{p.id}</code>
                              {p.slot && <span className="pm-a-tag pm-a-tag--xs">{`{{${p.slot}}}`}</span>}
                              <code className="pm-a-tok">≤{p.maxTokens} tok</code>
                            </div>
                            {previewText && <p>{previewText}</p>}
                          </div>
                        )
                      })}
                      {contextProviders.map((cp) => (
                        <div key={cp.id} className="pm-a-prompt-quote">
                          <div className="pm-a-prompt-head">
                            <code>{cp.id}</code>
                            <span className="pm-a-tag pm-a-tag--xs">{cp.mode}</span>
                            <span className="pm-a-tag pm-a-tag--xs">{cp.minTaint}</span>
                            <code className="pm-a-tok">≤{cp.maxTokens} tok</code>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div data-testid="preview-permissions-section">
                  <div className="pm-a-tech-subhead">
                    <span>{t('plugins.market.preview.techIsolationHeading')}</span>
                  </div>
                  <div className="pm-a-kv-grid">
                    <div className="pm-a-kv-box">
                      <span>{t('plugins.market.preview.kvPluginId')}</span>
                      <code>{preview.pluginId}@{preview.version}</code>
                    </div>
                    <div className="pm-a-kv-box">
                      <span>{t('plugins.market.preview.kvRuntime')}</span>
                      <strong>
                        {preview.sidecar.runtimeKind === 'builtin-inproc'
                          ? t('plugins.market.preview.runtimeBuiltin')
                          : preview.sidecar.runtimeKind === 'out-of-proc-sidecar'
                            ? t('plugins.market.preview.runtimeSidecar')
                            : preview.sidecar.runtimeKind}
                        {preview.sidecar.memoryLimitMb !== null ? ` · ≤${preview.sidecar.memoryLimitMb} MB` : ''}
                      </strong>
                    </div>
                    <div className="pm-a-kv-box">
                      <span>{t('plugins.market.preview.kvDomains')}</span>
                      <code>{perms.outboundDomains.length > 0 ? perms.outboundDomains.join(', ') : t('plugins.market.preview.noOutbound')}</code>
                    </div>
                    <div className="pm-a-kv-box">
                      <span>{t('plugins.market.preview.kvVerbsStorage')}</span>
                      <code>
                        {[...perms.deviceVerbs, ...perms.oauthProviders, ...perms.storage].join(', ')
                          || t('plugins.market.preview.valueNone')}
                      </code>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 8. Footer Confirmation Gates & Primary CTA */}
        <footer className="pm-a-foot">
          {(requiresLocalExec || preview.requiresRiskConfirmation) && (
            <div className="pm-a-gate-box">
              {requiresLocalExec && (
                <label className={`pm-a-gate-item ${localExecChecked ? 'is-checked' : ''}`} data-testid="preview-local-exec-ack-label">
                  <input
                    type="checkbox"
                    data-testid="preview-local-exec-ack-checkbox"
                    checked={localExecChecked}
                    disabled={busy}
                    onChange={(e) => setLocalExecChecked(e.target.checked)}
                  />
                  <span>
                    <strong>{t('plugins.market.preview.localExecCheckLead')}</strong>{' '}
                    {t('plugins.market.preview.localExecCheckDesc', {
                      mem: preview.sidecar.memoryLimitMb !== null
                        ? t('plugins.market.preview.localExecCheckMem', { mb: preview.sidecar.memoryLimitMb })
                        : '',
                    })}
                  </span>
                </label>
              )}
              {preview.requiresRiskConfirmation && (
                <label className={`pm-a-gate-item ${riskChecked ? 'is-checked' : ''}`} data-testid="preview-risk-ack-label">
                  <input
                    type="checkbox"
                    data-testid="preview-risk-ack-checkbox"
                    checked={riskChecked}
                    disabled={busy}
                    onChange={(e) => setRiskChecked(e.target.checked)}
                  />
                  <span>
                    <strong>{t('plugins.market.preview.riskCheckLead')}</strong>{' '}
                    {t('plugins.market.preview.riskCheckDesc')}
                  </span>
                </label>
              )}
            </div>
          )}

          <div className="pm-a-foot-row">
            {!canConfirm && !busy && (requiresLocalExec || preview.requiresRiskConfirmation) ? (
              <span className="pm-a-gate-hint">{t('plugins.market.preview.gateHint')}</span>
            ) : (
              <span />
            )}
            <div className="pm-a-foot-actions">
              <Button variant="ghost" onClick={onCancel} disabled={busy}>{t('plugins.market.cancel')}</Button>
              <Button
                variant="primary"
                data-testid="preview-confirm-install-btn"
                disabled={!canConfirm}
                onClick={() =>
                  onConfirm({
                    confirmRisk: riskChecked || !preview.requiresRiskConfirmation,
                    ...(requiresLocalExec ? { confirmLocalExec: localExecChecked } : {}),
                  })
                }
              >
                {busy ? t('plugins.market.preview.installing') : t('plugins.market.preview.confirmInstall')}
              </Button>
            </div>
          </div>
        </footer>

        {/* 9. In-Modal Slide-Over Bot Detail Drawer */}
        {activeBot && (() => {
          const botName = resolvePluginText(activeBot.name, lang) || activeBot.templateId
          const botRole = resolvePluginText(activeBot.role, lang) || t('plugins.market.preview.botNoRole')
          const botPrompt = resolvePluginText(activeBot.promptPreview, lang)
          const grantedPluginTools = Array.isArray(activeBot.grantedPluginTools) ? activeBot.grantedPluginTools : []
          const grantedCoreTools = Array.isArray(activeBot.grantedCoreTools) ? activeBot.grantedCoreTools : []
          const triggers = Array.isArray(activeBot.triggers) ? activeBot.triggers : []
          const clamped = activeBot.declaredNativeToolPolicy !== activeBot.enforcedNativeToolPolicy
          const isReadonlyOrDeny =
            activeBot.enforcedNativeToolPolicy === 'readonly_sandbox'
            || activeBot.enforcedNativeToolPolicy === 'deny_all'
            || activeBot.executionStance === 'scoped_mcp_only'
          const hasStrictConfirmGrant = tools.some(
            (tool) => grantedPluginTools.includes(tool.name) && tool.taintPolicy === 'strict_confirm',
          )

          const allowedBullets: string[] = [t('plugins.market.preview.botCanInspectReadonly')]
          if (grantedPluginTools.length > 0) {
            allowedBullets.push(t('plugins.market.preview.botCanUsePluginTools', { count: grantedPluginTools.length }))
          }
          if (grantedCoreTools.length > 0) {
            allowedBullets.push(t('plugins.market.preview.botCanUseCoreTools', { count: grantedCoreTools.length }))
          }
          if (grantedPluginTools.length === 0 && grantedCoreTools.length === 0) {
            allowedBullets.push(t('plugins.market.preview.botCanScopedWrite'))
          }

          const blockedBullets: string[] = []
          if (isReadonlyOrDeny) {
            blockedBullets.push(t('plugins.market.preview.botCannotBash'))
            blockedBullets.push(t('plugins.market.preview.botCannotMutateFiles'))
          }
          if (!activeBot.enforcedAllowExternalMcpRelay) {
            blockedBullets.push(t('plugins.market.preview.botCannotRelay'))
          }
          if (hasStrictConfirmGrant || preview.capabilityTier === 'high_risk_human_gate') {
            blockedBullets.push(t('plugins.market.preview.botCannotBypassApproval'))
          }

          return (
            <div
              className="pm-a-drawer-overlay"
              data-testid="preview-bot-drawer"
              role="dialog"
              aria-modal="true"
              aria-label={botName}
              onClick={() => setActiveBotIdx(null)}
            >
              <div className="pm-a-drawer" onClick={(e) => e.stopPropagation()}>
                <div className="pm-a-drawer-head">
                  <strong>{t('plugins.market.preview.botDrawerTitle')}</strong>
                  <button
                    type="button"
                    className="icon-btn"
                    data-testid="preview-bot-drawer-close"
                    aria-label={t('common.close')}
                    onClick={() => setActiveBotIdx(null)}
                  >
                    <X size={16} aria-hidden />
                  </button>
                </div>

                <div className="pm-a-drawer-body">
                  <div className="pm-a-drawer-hero">
                    <span className="pm-a-drawer-portrait" aria-hidden>
                      <BotAvatar
                        agent={{ id: activeBot.templateId, name: botName, role: botRole, kind: 'server-bot' }}
                        size={30}
                      />
                    </span>
                    <div className="pm-a-drawer-hero-copy">
                      <strong>{botName}</strong>
                      <span>{formatBotCardinality(activeBot.cardinality, activeBot.autoProvision)}</span>
                    </div>
                  </div>

                  <div className="pm-a-drawer-sec">
                    <div className="pm-a-sec-label">
                      <span>{t('plugins.market.preview.botWhatItDoes')}</span>
                      <span className="pm-a-tag pm-a-tag--xs">
                        {activeBot.headless
                          ? t('plugins.market.preview.botHeadless')
                          : t('plugins.market.preview.botRunInteractive')}
                      </span>
                    </div>
                    <p className="pm-a-drawer-p">{botRole}</p>
                  </div>

                  {triggers.length > 0 && (
                    <div className="pm-a-drawer-sec">
                      <div className="pm-a-sec-label">
                        <span>{t('plugins.market.preview.botTriggers')}</span>
                      </div>
                      <div className="pm-a-chip-row">
                        {triggers.map((tr, idx) => (
                          <span key={idx} className="pm-a-tag pm-a-tag--outline">
                            {tr.kind === 'manual'
                              ? t('plugins.market.preview.botTriggerManual')
                              : tr.kind === 'event'
                                ? t('plugins.market.preview.botTriggerEvent', { event: tr.eventName ?? 'event' })
                                : tr.kind === 'schedule'
                                  ? t('plugins.market.preview.botTriggerSchedule', { cron: tr.defaultCron ?? 'cron' })
                                  : tr.kind}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="pm-a-drawer-sec">
                    <div className="pm-a-sec-label">
                      <span>{t('plugins.market.preview.botSecurityBoundary')}</span>
                      <span className="pm-a-tag pm-a-tag--ok pm-a-tag--xs">{t('plugins.market.preview.botUnbypassable')}</span>
                    </div>
                    {clamped && (
                      <div className="pm-a-tag pm-a-tag--warn" style={{ alignSelf: 'flex-start' }}>
                        {t('plugins.market.preview.botClamped', {
                          declared: activeBot.declaredNativeToolPolicy,
                          enforced: activeBot.enforcedNativeToolPolicy,
                        })}
                      </div>
                    )}
                    <div className="pm-a-notice-card">
                      <div className="pm-a-notice-item">
                        <div className="pm-a-notice-copy">
                          <strong className="pm-a-boundary-ok">{t('plugins.market.preview.botCanDo')}</strong>
                          <ul className="pm-a-boundary-list">
                            {allowedBullets.map((b, i) => (
                              <li key={i}><span className="pm-a-mark-ok">✓</span><span>{b}</span></li>
                            ))}
                          </ul>
                        </div>
                      </div>
                      {blockedBullets.length > 0 && (
                        <div className="pm-a-notice-item">
                          <div className="pm-a-notice-copy">
                            <strong className="pm-a-boundary-no">{t('plugins.market.preview.botCannotDo')}</strong>
                            <ul className="pm-a-boundary-list">
                              {blockedBullets.map((b, i) => (
                                <li key={i}><span className="pm-a-mark-no">×</span><span>{b}</span></li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {(botPrompt || grantedPluginTools.length > 0 || grantedCoreTools.length > 0) && (
                    <div className="pm-a-drawer-sec">
                      <div className="pm-a-sec-label">
                        <span>{t('plugins.market.preview.botPromptAndTools')}</span>
                      </div>
                      {botPrompt && <div className="pm-a-prompt-quote"><p>{botPrompt}</p></div>}
                      {(grantedPluginTools.length > 0 || grantedCoreTools.length > 0) && (
                        <div className="pm-a-chip-row">
                          {[...grantedPluginTools, ...grantedCoreTools].map((name) => (
                            <span key={name} className="pm-a-tag pm-a-tag--mono">{name}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="pm-a-drawer-meta">
                    {t('plugins.market.preview.botMetaLine', {
                      id: activeBot.templateId,
                      policy: activeBot.enforcedNativeToolPolicy,
                      relay: t(activeBot.enforcedAllowExternalMcpRelay ? 'plugins.market.preview.stateOn' : 'plugins.market.preview.stateOff'),
                    })}
                  </div>
                </div>
              </div>
            </div>
          )
        })()}
      </div>
    </Overlay>
  )
}
