/**
 * Settings — streamlined, real-only configuration.
 * Groups: Connection & runtime (Server, Devices, Agents) · Rhythm & inputs (Notifications, Daily digest, Sources) · Workspace & app (Home, Appearance, Data & privacy, About).
 * `#/settings/onboarding` renders the first-run wizard as a full-screen layer.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Activity, BarChart3, CalendarClock, Compass, Cloud, Database, LayoutDashboard, LayoutGrid, Palette, ShieldCheck, type LucideIcon } from 'lucide-react'
import { Bell, Bot, CalendarDays, ChevronDown, ChevronRight, FileText, Info, Mic, Plug, Radio, Search, Smartphone, AiMark, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useBreakpoint } from '../../lib/router'
import './settings.css'
import { Notifications } from './Notifications'
import { Autonomy } from './Autonomy'
import { Devices } from './Devices'
import { DevicesLive } from './DevicesLive'
import { Server } from './Server'
import { useDemoMode, useLiveMode } from '../../lib/api'
import { Agents } from './Agents'
import { McpServers } from './McpServers'
import { MobileOnboarding } from './MobileOnboarding'
import { Sources } from './Sources'
import { Appearance } from './Appearance'
import { Home } from './Home'
import { WidgetsSettings } from './Widgets'
import { VoiceInputSettings } from './VoiceInput'
import { DataPrivacy } from './DataPrivacy'
import { saveWidgetConfig, useWidgetConfig } from '../../lib/mobileWidgets'
import { About } from './About'
import { DailyDigestSettings } from './DailyDigest'
import { TokenUsageSettings } from './TokenUsage'
import Onboarding from './Onboarding'
import ConsolePage from '../console'
import { useMcpServers } from '../../features/mcp/mcpStore'
import { mcpAuthNeedsSignIn } from '../../lib/api/mcp'
import { usePrefs, applyFontSize, getPrefs } from './prefs'
import { openFeatureGuide } from '../../features/guide/guideModel'
import { APP_VERSION } from './data'
import { WORKBENCH_PATH, defaultWorkbenchText, parseWorkbench } from '../../lib/workbenchDoc'

export type SectionId = 'server' | 'devices' | 'agents' | 'mcp' | 'console' | 'tokens' | 'notifications' | 'autonomy' | 'daily' | 'sources' | 'home' | 'widgets' | 'voice' | 'appearance' | 'data' | 'about'

const ITEM_ICON: Record<SectionId, LucideIcon> = {
  server: Cloud,
  devices: Smartphone,
  agents: Bot,
  mcp: Plug,
  console: Activity,
  tokens: BarChart3,
  notifications: Bell,
  autonomy: ShieldCheck,
  daily: CalendarClock,
  sources: Radio,
  home: LayoutDashboard,
  widgets: LayoutGrid,
  voice: Mic,
  appearance: Palette,
  data: Database,
  about: Info,
}

/** Desktop layered navigation: 5 common everyday items always visible at top, 11 power-user items in a default-collapsed Advanced accordion. */
export const COMMON_SETTINGS_IDS: readonly SectionId[] = ['devices', 'agents', 'server', 'notifications', 'appearance']
export const ADVANCED_SETTINGS_IDS: readonly SectionId[] = ['mcp', 'console', 'tokens', 'autonomy', 'daily', 'sources', 'home', 'widgets', 'voice', 'data', 'about']

const ADVANCED_SETTINGS_SET: ReadonlySet<string> = new Set(ADVANCED_SETTINGS_IDS)
export function isAdvancedSettingsSection(section?: string): boolean {
  return Boolean(section && ADVANCED_SETTINGS_SET.has(section))
}

const GROUPS: { id: string; items: { id: SectionId; icon: LucideIcon }[] }[] = [
  { id: 'connect', items: [{ id: 'server', icon: Cloud }, { id: 'devices', icon: Smartphone }, { id: 'agents', icon: Bot }, { id: 'mcp', icon: Plug }, { id: 'console', icon: Activity }, { id: 'tokens', icon: BarChart3 }] },
  { id: 'control', items: [{ id: 'notifications', icon: Bell }, { id: 'autonomy', icon: ShieldCheck }, { id: 'daily', icon: CalendarClock }, { id: 'sources', icon: Radio }] },
  { id: 'app', items: [{ id: 'home', icon: LayoutDashboard }, { id: 'widgets', icon: LayoutGrid }, { id: 'voice', icon: Mic }, { id: 'appearance', icon: Palette }, { id: 'data', icon: Database }, { id: 'about', icon: Info }] },
]

/** Phone tile colours (iOS Settings style). */
const TILE: Record<SectionId, string> = {
  server: 't-blue', devices: 't-green', agents: 't-teal', mcp: 't-indigo', console: 't-orange', tokens: 't-violet',
  notifications: 't-orange', autonomy: 't-indigo', daily: 't-violet', sources: 't-teal',
  home: 't-blue', widgets: 't-indigo', voice: 't-blue', appearance: 't-gray', data: 't-slate', about: 't-gray',
}
const ALL = GROUPS.flatMap((g) => g.items.map((i) => i.id))
const BODY: Record<SectionId, (go: PageProps['go']) => ReactNode> = {
  server: (go) => <Server go={go} />,
  devices: (go) => <DevicesSection go={go} />,
  agents: (go) => <Agents go={go} />,
  mcp: (go) => <McpServers go={go} />,
  console: (go) => <ConsolePage embedded go={go} />,
  tokens: (go) => <TokenUsageSettings go={go} />,
  notifications: (go) => <Notifications go={go} />,
  autonomy: (go) => <Autonomy go={go} />,
  daily: (go) => <DailyDigestSettings go={go} />,
  sources: () => <Sources />,
  home: (go) => <Home go={go} />,
  widgets: (go) => <WidgetsSettings go={go} />,
  voice: (go) => <VoiceInputSettings go={go} />,
  appearance: () => <Appearance />,
  data: () => <DataPrivacy />,
  about: () => <About />,
}

/** Live mode renders the hub's real devices; offline mode shows an honest offline prompt (no fake mock devices). */
function DevicesSection({ go }: { go: PageProps['go'] }) { return useLiveMode() ? <DevicesLive /> : <Devices go={go} /> }

function useSummaries(): Record<SectionId, string> {
  const t = useT()
  const { devices, sources, agents, theme, accent, lang, documentBodies } = useStore()
  const { voiceInput } = usePrefs()
  const widgetConfig = useWidgetConfig()
  const hubOn = useLiveMode()
  const demo = useDemoMode()
  const { servers: mcpServers } = useMcpServers(hubOn)
  const bad = sources.filter((s) => s.state === 'error').length
  const mcpAttention = mcpServers.filter((s) => s.enabled && (s.connectionStatus === 'error' || mcpAuthNeedsSignIn(s))).length
  const activeAgents = agents.filter((a) => a.state === 'working' || a.state === 'waiting_user' || a.state === 'blocked').length
  return {
    server: hubOn ? t('live.server.sum.on') : t('live.server.sum.off'),
    devices: hubOn ? t('settings.sum.devices', { n: devices.length, m: devices.filter((d) => d.state === 'online').length }) : t('live.server.sum.off'),
    agents: hubOn ? t('settings.sum.agents', { n: agents.length }) : t('live.server.sum.off'),
    mcp: !hubOn ? t('live.server.sum.off') : mcpAttention ? t('settings.sum.mcpIssue', { n: mcpServers.length, m: mcpAttention }) : t('settings.sum.mcp', { n: mcpServers.length }),
    console: hubOn ? t('settings.sum.console', { n: activeAgents }) : t('live.server.sum.off'),
    tokens: (hubOn || demo) ? t('settings.sum.tokens') : t('live.server.sum.off'),
    notifications: hubOn ? t('settings.sum.notificationsLive') : t('settings.sum.notificationsOff'),
    autonomy: hubOn ? t('settings.sum.autonomyLive') : t('live.server.sum.off'),
    daily: hubOn ? t('settings.sum.daily') : t('live.server.sum.off'),
    sources: !hubOn ? t('live.server.sum.off') : bad ? t('settings.sum.sourcesBad', { n: sources.length, m: bad }) : t('settings.sum.sources', { n: sources.length }),
    home: (hubOn || demo) ? (() => { const l = parseWorkbench(documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang)).layout; return t('settings.sum.home', { a: l.main.length, b: l.side.length }) })() : t('live.server.sum.off'),
    widgets: widgetConfig.configured ? t('settings.sum.widgetsOn', { n: widgetConfig.enabledCategories.length }) : t('settings.sum.widgetsUnset'),
    voice: voiceInput.enabled ? t('settings.sum.voiceOn') : t('settings.sum.voiceOff'),
    appearance: `${t(`settings.look.theme.${theme}`)} · ${t(`settings.look.accent.${accent}`)} · ${lang === 'zh' ? '中文' : 'English'}`,
    data: hubOn ? t('settings.sum.dataLive') : t('settings.sum.dataLocal'),
    about: `v${APP_VERSION.split(' ')[0]}`,
  }
}

export default function Page({ param, go }: PageProps) {
  const { setCommandOpen } = useStore()
  const bp = useBreakpoint()
  const t = useT()
  const prefs = usePrefs()
  useEffect(() => { applyFontSize(getPrefs().fontSize) }, [])
  const sums = useSummaries()
  const hubOn = useLiveMode()
  const widgetConfig = useWidgetConfig()

  const section: SectionId | undefined = (ALL as string[]).includes(param ?? '') ? (param as SectionId) : undefined
  const isSectionAdvanced = isAdvancedSettingsSection(section)
  const [advOpen, setAdvOpen] = useState<boolean>(isSectionAdvanced)
  useEffect(() => {
    if (isSectionAdvanced) setAdvOpen(true)
  }, [isSectionAdvanced])

  const phoneShell = typeof window !== 'undefined' && (Boolean(window.Capacitor?.isNativePlatform?.()) || (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && !window.aaNative))
  const closeWizard = prefs.onboardingDone ? () => go('settings') : undefined
  if (param === 'onboarding') return phoneShell ? <MobileOnboarding go={go} onClose={closeWizard} /> : <Onboarding go={go} onPause={closeWizard} />

  const open = (s: SectionId) => go('settings', s)
  const startGuide = () => {
    go('today')
    openFeatureGuide()
  }
  const onboardCard = (
    <div className="stack gap-1">
      <button className="settings-onboard" onClick={() => go('settings', 'onboarding')}>
        <span className="tile tile-accent" aria-hidden><AiMark size={18} strokeWidth={1.75} /></span>
        <span className="grow stack"><strong>{t(prefs.onboardingDone ? 'settings.onboard.redo' : 'settings.onboard.first')}</strong><span className="settings-hint">{t('settings.onboard.sub')}</span></span>
        <ChevronRight size={18} strokeWidth={1.8} aria-hidden />
      </button>
      <button className="settings-onboard" data-settings-guide="true" onClick={startGuide}>
        <span className="tile" aria-hidden><Compass size={18} strokeWidth={1.75} /></span>
        <span className="grow stack"><strong>{t('guide.entry.title')}</strong><span className="settings-hint">{t('guide.entry.sub')}</span></span>
        <ChevronRight size={18} strokeWidth={1.8} aria-hidden />
      </button>
    </div>
  )

  /* ---------- phone: the "More" tab — iOS Settings-style grouped list → pushed sub-page ---------- */
  if (bp === 'phone') {
    if (!section) {
      const row = (key: string, icon: LucideIcon, tone: string, title: string, onClick: () => void, value?: string) => (
        <li key={key}><button type="button" className="ph-row" data-row={key} onClick={onClick}>
          <span className={cx('ph-tile', tone)} aria-hidden>{(() => { const I = icon; return <I strokeWidth={2} /> })()}</span>
          <span className="ph-row-copy"><span className="ph-row-title">{title}</span></span>
          {value && <span className="ph-row-value">{value}</span>}
          <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
        </button></li>
      )
      const phoneGroups = GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => i.id !== 'server' && i.id !== 'sources' && i.id !== 'console') })).filter((g) => g.items.length)
      return (
        <div className="page settings ph-more">
          <ul className="ph-group">
            <li><button type="button" className="ph-row ph-hero" onClick={() => open('server')}>
              <span className="ph-hero-mark" aria-hidden><AiMark size={38} strokeWidth={1.5} /></span>
              <span className="ph-row-copy"><span className="ph-row-title">AnywhereAI</span><span className="ph-row-sub"><span className={cx('ph-status-dot', hubOn && 'is-on')} />{sums.server}</span></span>
              <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
            </button></li>
          </ul>
          {!widgetConfig.configured && !widgetConfig.promptDismissed && (
            <div className="wg-nudge" role="region" aria-label={t('settings.widgets.nudge.title')}>
              <button type="button" className="wg-nudge-main" onClick={() => open('widgets')}>
                <span className="ph-tile t-indigo" aria-hidden><LayoutGrid strokeWidth={2} /></span>
                <span className="stack grow">
                  <strong>{t('settings.widgets.nudge.title')}</strong>
                  <span className="settings-hint">{t('settings.widgets.nudge.sub')}</span>
                </span>
                <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
              </button>
              <button
                type="button"
                className="wg-nudge-close"
                aria-label={t('common.close')}
                onClick={() => saveWidgetConfig({ promptDismissed: true })}
              >
                <X size={15} aria-hidden />
              </button>
            </div>
          )}
          <ul className="ph-group has-tiles">
            {row('docs', FileText, 't-blue', t('nav.docs'), () => go('docs'))}
            {row('calendar', CalendarDays, 't-red', t('nav.calendar'), () => go('calendar'))}
            {row('command', Search, 't-gray', t('shell.search'), () => setCommandOpen(true))}
            {row('sources', Radio, 't-teal', t('nav.sources'), () => go('sources'), sums.sources)}
            {row('console', Activity, 't-orange', t('nav.console'), () => go('console'))}
          </ul>
          {phoneGroups.map((g) => (
            <section key={g.id} aria-labelledby={`settings-g-${g.id}`}>
              <h3 className="ph-sec" id={`settings-g-${g.id}`}>{t(`settings.group.${g.id}`)}</h3>
              <ul className="ph-group has-tiles">
                {g.items.map((i) => row(
                  i.id,
                  i.icon,
                  TILE[i.id],
                  t(`settings.sec.${i.id}`),
                  () => open(i.id),
                  i.id === 'widgets'
                    ? sums.widgets
                    : i.id === 'voice'
                      ? sums.voice
                      : undefined,
                ))}
                {g.id === 'app' && row('guide', Compass, 't-indigo', t('guide.entry.title'), startGuide)}
                {g.id === 'app' && row('onboarding', AiMark, 't-violet', t(prefs.onboardingDone ? 'settings.onboard.redo' : 'settings.onboard.first'), () => go('settings', 'onboarding'))}
              </ul>
            </section>
          ))}
        </div>
      )
    }
    return (
      <div className="page settings ph-sub">
        <p className="muted settings-sub-lead">{t(`settings.sec.${section}.sub`)}</p>
        <div className="settings-content">{BODY[section](go)}</div>
      </div>
    )
  }

  /* ---------- tablet / desktop: layered nav (Common + default-collapsed Advanced) + content ---------- */
  const cur: SectionId = section ?? (hubOn ? 'notifications' : 'server')
  const renderNavItem = (id: SectionId) => {
    const Icon = ITEM_ICON[id]
    return (
      <button key={id} type="button" className="settings-nav-item" data-settings-sec={id} aria-current={cur === id ? 'page' : undefined} onClick={() => open(id)}>
        <Icon size={17} strokeWidth={1.8} aria-hidden />
        <span className="grow clamp-1">{t(`settings.sec.${id}`)}</span>
        {id === 'server' && <span className={cx('settings-nav-dot', hubOn && 'is-on')} aria-hidden />}
      </button>
    )
  }
  return (
    <div className="page settings">
      <div className={cx('settings-shell', bp === 'tablet' && 'is-tablet')}>
        <nav className="settings-nav" aria-label={t('settings.nav')}>
          {onboardCard}
          <div className="settings-nav-group" data-testid="settings-common-group">
            <div className="eyebrow settings-group-title">{t('settings.group.common')}</div>
            {COMMON_SETTINGS_IDS.map(renderNavItem)}
          </div>
          <div className="settings-nav-group settings-adv-nav" data-testid="settings-advanced-group">
            <button
              type="button"
              className="settings-adv-nav-toggle"
              data-testid="settings-advanced-toggle"
              aria-expanded={advOpen}
              onClick={() => setAdvOpen((v) => !v)}
            >
              <span className="eyebrow">{t('settings.group.advanced')}</span>
              <span className="settings-adv-nav-meta">
                <span className="settings-adv-nav-count">{ADVANCED_SETTINGS_IDS.length}</span>
                <ChevronDown size={15} strokeWidth={1.9} aria-hidden className={cx('settings-chev', advOpen && 'is-open')} />
              </span>
            </button>
            {advOpen && (
              <div className="settings-adv-nav-list" data-testid="settings-advanced-list">
                {ADVANCED_SETTINGS_IDS.map(renderNavItem)}
              </div>
            )}
          </div>
        </nav>
        <section className="settings-pane" aria-labelledby="settings-title">
          <header className="settings-pane-head"><h2 id="settings-title">{t(`settings.sec.${cur}`)}</h2><p className="muted">{t(`settings.sec.${cur}.sub`)}</p></header>
          <div className="settings-content">{BODY[cur](go)}</div>
        </section>
      </div>
    </div>
  )
}
