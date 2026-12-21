/**
 * Settings — streamlined, real-only configuration.
 * Groups: Connection & runtime (Server, Devices, Agents) · Rhythm & inputs (Notifications, Daily digest, Sources) · Workspace & app (Home, Appearance, Data & privacy, About).
 * `#/settings/onboarding` renders the first-run wizard as a full-screen layer.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Activity, BarChart3, CalendarClock, Compass, Cloud, Database, LayoutDashboard, LayoutGrid, Package, Palette, ShieldCheck, type LucideIcon } from 'lucide-react'
import { Bell, Bot, CalendarDays, ChevronRight, FileText, Info, Mic, Plug, Radio, Search, Smartphone, AiMark, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { cx } from '../../ui'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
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
import { PluginsMarketplace } from './Plugins'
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
import { useHasActiveTodayWidgets, usePluginEnabled, useUiContributions } from '../../kernel/uiRegistry'

export type SectionId = 'server' | 'devices' | 'agents' | 'mcp' | 'plugins' | 'console' | 'tokens' | 'notifications' | 'autonomy' | 'daily' | 'sources' | 'home' | 'widgets' | 'voice' | 'appearance' | 'data' | 'about'

const ITEM_ICON: Record<SectionId, LucideIcon> = {
  server: Cloud,
  devices: Smartphone,
  agents: Bot,
  mcp: Plug,
  plugins: Package,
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

/** Legacy exports kept for backward compatibility. */
export const COMMON_SETTINGS_IDS: readonly SectionId[] = ['devices', 'agents', 'server', 'notifications', 'appearance']
export const ADVANCED_SETTINGS_IDS: readonly SectionId[] = ['mcp', 'plugins', 'console', 'tokens', 'autonomy', 'daily', 'sources', 'home', 'widgets', 'voice', 'data', 'about']

const ADVANCED_SETTINGS_SET: ReadonlySet<string> = new Set(ADVANCED_SETTINGS_IDS)
export function isAdvancedSettingsSection(section?: string): boolean {
  return Boolean(section && ADVANCED_SETTINGS_SET.has(section))
}

/** Desktop 3-group flat scannable navigation (SET-03): eliminates blind-box 11-item fold and hides mobile-only `widgets`. */
export const DESKTOP_SETTINGS_GROUPS: readonly { id: 'connect' | 'control' | 'app'; items: readonly SectionId[] }[] = [
  { id: 'connect', items: ['devices', 'agents', 'mcp', 'plugins', 'sources', 'server'] },
  { id: 'control', items: ['notifications', 'autonomy', 'console', 'tokens', 'daily', 'home'] },
  { id: 'app', items: ['appearance', 'voice', 'data', 'about'] },
]

export const SETTINGS_SEARCH_KEYWORDS: Record<SectionId, string> = {
  server: 'server hub url token deploy ssh connection 服务器 连接 令牌 部署 中枢',
  devices: 'devices pair qr ssh relay computer phone rename offline 设备 配对 二维码 中转 电脑 手机 重命名',
  agents: 'agents bot model api key claude codex dsh memory digest embedding acp 模型 密钥 智能体 管家 记忆 摘要',
  mcp: 'mcp tools oauth server stdio http plugin 工具 插件 服务',
  plugins: 'plugins marketplace registry sideload aaplug profile discover archived 插件 市场 注册表 侧载 保留数据',
  console: 'console status queue running jobs tasks 控制台 状态 任务 队列',
  tokens: 'tokens usage cost billing quota stats 用量 消耗 账单 统计',
  notifications: 'notifications quiet hours push briefs rules watchers alerts 通知 勿扰 安静时段 推送 简报 规则 提醒',
  autonomy: 'autonomy permissions matrix device tier act read none policy 自主权 权限 矩阵 后台操作 策略',
  daily: 'daily digest journal summary recap report 日报 复盘 每日汇总',
  sources: 'sources gmail imap slack feishu discord telegram weflow feed 信息源 邮件 飞书 监听 桥接',
  home: 'home layout widgets dashboard pack workbench 首页 工作台 布局 模板包 定制',
  widgets: 'widgets ios android home screen 小组件 桌面组件 主屏幕',
  voice: 'voice speech microphone whisper dictation 语音 输入 麦克风 转写',
  appearance: 'appearance theme dark light accent font language sidebar 外观 主题 暗黑 浅色 配色 字体 语言',
  data: 'data privacy storage retention attachments obsidian import sealed 数据 隐私 存储 保留 附件 导入 密封',
  about: 'about version update changelog diagnostics devtools debug logs bug license 关于 版本 更新 检查更新 诊断 开发者工具 调试 日志 报错',
}

export function filterSettingsSections(
  ids: readonly SectionId[],
  rawQuery: string,
  t: (k: string) => string,
): SectionId[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return [...ids]
  return ids.filter((id) => {
    const title = t(`settings.sec.${id}`).toLowerCase()
    const sub = t(`settings.sec.${id}.sub`).toLowerCase()
    const kw = (SETTINGS_SEARCH_KEYWORDS[id] ?? '').toLowerCase()
    return id.includes(q) || title.includes(q) || sub.includes(q) || kw.includes(q)
  })
}

const GROUPS: { id: string; items: { id: SectionId; icon: LucideIcon }[] }[] = [
  { id: 'connect', items: [{ id: 'server', icon: Cloud }, { id: 'devices', icon: Smartphone }, { id: 'agents', icon: Bot }, { id: 'mcp', icon: Plug }, { id: 'plugins', icon: Package }, { id: 'console', icon: Activity }, { id: 'tokens', icon: BarChart3 }] },
  { id: 'control', items: [{ id: 'notifications', icon: Bell }, { id: 'autonomy', icon: ShieldCheck }, { id: 'daily', icon: CalendarClock }, { id: 'sources', icon: Radio }] },
  { id: 'app', items: [{ id: 'home', icon: LayoutDashboard }, { id: 'widgets', icon: LayoutGrid }, { id: 'voice', icon: Mic }, { id: 'appearance', icon: Palette }, { id: 'data', icon: Database }, { id: 'about', icon: Info }] },
]

/** Phone tile colours (iOS Settings style). */
const TILE: Record<SectionId, string> = {
  server: 't-blue', devices: 't-green', agents: 't-teal', mcp: 't-indigo', plugins: 't-violet', console: 't-orange', tokens: 't-violet',
  notifications: 't-orange', autonomy: 't-indigo', daily: 't-violet', sources: 't-teal',
  home: 't-blue', widgets: 't-indigo', voice: 't-blue', appearance: 't-gray', data: 't-slate', about: 't-gray',
}
const ALL = GROUPS.flatMap((g) => g.items.map((i) => i.id))
const BODY: Record<SectionId, (go: PageProps['go'], query?: string) => ReactNode> = {
  server: (go) => <Server go={go} />,
  devices: (go) => <DevicesSection go={go} />,
  agents: (go, query) => <Agents go={go} query={query} />,
  mcp: (go) => <McpServers go={go} />,
  plugins: (go) => <PluginsMarketplace go={go} />,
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
function DevicesSection({ go }: { go: PageProps['go'] }) { return useLiveMode() ? <DevicesLive go={go} /> : <Devices go={go} /> }

function useSummaries(): Record<SectionId, string> {
  const t = useT()
  const { devices, sources, agents, theme, accent, lang, documentBodies } = useStore()
  const { voiceInput } = usePrefs()
  const widgetConfig = useWidgetConfig()
  const hubOn = useLiveMode()
  const demo = useDemoMode()
  const { servers: mcpServers } = useMcpServers(hubOn)
  const uiContribs = useUiContributions()
  const bad = sources.filter((s) => s.state === 'error').length
  const mcpAttention = mcpServers.filter((s) => s.enabled && (s.connectionStatus === 'error' || mcpAuthNeedsSignIn(s))).length
  const activeAgents = agents.filter((a) => a.state === 'working' || a.state === 'waiting_user' || a.state === 'blocked').length
  const enabledPluginCount = uiContribs.enabledPluginIds.size
  const totalPluginCount = enabledPluginCount + uiContribs.disabledPluginIds.size
  return {
    server: hubOn ? t('live.server.sum.on') : t('live.server.sum.off'),
    devices: hubOn ? t('settings.sum.devices', { n: devices.length, m: devices.filter((d) => d.state === 'online').length }) : t('live.server.sum.off'),
    agents: hubOn ? t('settings.sum.agents', { n: agents.length }) : t('live.server.sum.off'),
    mcp: !hubOn ? t('live.server.sum.off') : mcpAttention ? t('settings.sum.mcpIssue', { n: mcpServers.length, m: mcpAttention }) : t('settings.sum.mcp', { n: mcpServers.length }),
    plugins: t('settings.sum.plugins', { enabled: enabledPluginCount, total: totalPluginCount }),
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

export default function Page({ param, query, go }: PageProps) {
  const { setCommandOpen } = useStore()
  const bp = useBreakpoint()
  const t = useT()
  const prefs = usePrefs()
  useEffect(() => { applyFontSize(getPrefs().fontSize) }, [])
  const sums = useSummaries()
  const hubOn = useLiveMode()
  const widgetConfig = useWidgetConfig()
  const reportsEnabled = usePluginEnabled('anywhere.reports')
  const sourcesEnabled = usePluginEnabled('anywhere.sources')
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const hasToday = useHasActiveTodayWidgets()
  const isSectionVisible = useCallback(
    (id: SectionId): boolean =>
      !(id === 'daily' && !reportsEnabled)
      && !(id === 'sources' && !sourcesEnabled)
      && !(id === 'home' && !hasToday),
    [reportsEnabled, sourcesEnabled, hasToday],
  )

  const section: SectionId | undefined = (ALL as string[]).includes(param ?? '') ? (param as SectionId) : undefined
  const [navQuery, setNavQuery] = useState('')
  const visibleDesktopGroups = useMemo(
    () => DESKTOP_SETTINGS_GROUPS.map((g) => ({ ...g, items: g.items.filter(isSectionVisible) })).filter((g) => g.items.length > 0),
    [isSectionVisible],
  )
  const desktopSectionIds = useMemo(() => visibleDesktopGroups.flatMap((g) => g.items), [visibleDesktopGroups])
  const filteredDesktopIds = useMemo(
    () => filterSettingsSections(desktopSectionIds, navQuery, t),
    [desktopSectionIds, navQuery, t],
  )
  const navFiltering = navQuery.trim().length > 0
  const renderSectionBody = (sec: SectionId): ReactNode => {
    if (sec === 'daily' && !reportsEnabled) {
      return (
        <div className="settings-section" data-testid="settings-plugin-disabled">
          <p className="settings-hint"><strong>{t('plugins.disabled.sectionTitle')}</strong></p>
          <p className="settings-hint">{t('plugins.disabled.sectionBody', { plugin: 'anywhere.reports' })}</p>
        </div>
      )
    }
    if (sec === 'sources' && !sourcesEnabled) {
      return (
        <div className="settings-section" data-testid="settings-plugin-disabled">
          <p className="settings-hint"><strong>{t('plugins.disabled.sectionTitle')}</strong></p>
          <p className="settings-hint">{t('plugins.disabled.sectionBody', { plugin: 'anywhere.sources' })}</p>
        </div>
      )
    }
    if (sec === 'home' && !hasToday) {
      return (
        <div className="settings-section" data-testid="settings-plugin-disabled">
          <p className="settings-hint"><strong>{t('plugins.disabled.sectionTitle')}</strong></p>
          <p className="settings-hint">{t('plugins.disabled.sectionBody', { plugin: 'anywhere.daily' })}</p>
        </div>
      )
    }
    return BODY[sec](go, query)
  }

  const phoneShell = typeof window !== 'undefined' && (Boolean(window.Capacitor?.isNativePlatform?.()) || (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && !window.aaNative))
  const closeWizard = prefs.onboardingDone ? () => go('settings') : undefined
  if (param === 'onboarding') return phoneShell ? <MobileOnboarding go={go} onClose={closeWizard} /> : <Onboarding go={go} onPause={closeWizard} />

  const open = (s: SectionId) => go('settings', s)
  const startGuide = () => {
    go(hasToday ? 'today' : 'chat')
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
      const phoneSummary = (id: SectionId): string | undefined => {
        if (id === 'devices' || id === 'agents' || id === 'mcp' || id === 'plugins' || id === 'notifications' || id === 'autonomy' || id === 'appearance' || id === 'widgets' || id === 'voice' || id === 'about') {
          return sums[id]
        }
        return undefined
      }
      const rawPhoneGroups = GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => i.id !== 'server' && i.id !== 'sources' && i.id !== 'console' && isSectionVisible(i.id)) })).filter((g) => g.items.length)
      const phoneMatchSet = navFiltering
        ? new Set(filterSettingsSections(rawPhoneGroups.flatMap((g) => g.items.map((i) => i.id)), navQuery, t))
        : null
      const phoneGroups = phoneMatchSet
        ? rawPhoneGroups.map((g) => ({ ...g, items: g.items.filter((i) => phoneMatchSet.has(i.id)) })).filter((g) => g.items.length)
        : rawPhoneGroups
      return (
        <div className="page settings ph-more">
          <div className="settings-nav-search is-phone">
            <Search size={15} className="settings-nav-search-ic" aria-hidden />
            <input
              type="search"
              className="settings-nav-search-input"
              data-testid="settings-mobile-search"
              value={navQuery}
              placeholder={t('settings.nav.searchPh')}
              aria-label={t('settings.nav.searchPh')}
              onChange={(e) => setNavQuery(e.target.value)}
            />
            {navFiltering && (
              <button type="button" className="settings-nav-search-clear" aria-label={t('settings.nav.clearSearch')} onClick={() => setNavQuery('')}>
                <X size={14} aria-hidden />
              </button>
            )}
          </div>
          {!navFiltering && (
            <>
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
                {docsEnabled && row('docs', FileText, 't-blue', t('nav.docs'), () => go('docs'))}
                {dailyEnabled && row('calendar', CalendarDays, 't-red', t('nav.calendar'), () => go('calendar'))}
                {row('command', Search, 't-gray', t('shell.search'), () => setCommandOpen(true))}
                {sourcesEnabled && row('sources', Radio, 't-teal', t('nav.sources'), () => go('sources'), sums.sources)}
                {row('console', Activity, 't-orange', t('nav.console'), () => go('console'), sums.console)}
              </ul>
            </>
          )}
          {phoneGroups.length === 0 ? (
            <div className="settings-nav-empty">
              <p className="settings-hint">{t('settings.nav.searchEmpty')}</p>
            </div>
          ) : phoneGroups.map((g) => (
            <section key={g.id} aria-labelledby={`settings-g-${g.id}`}>
              <h3 className="ph-sec" id={`settings-g-${g.id}`}>{t(`settings.group.${g.id}`)}</h3>
              <ul className="ph-group has-tiles">
                {g.items.map((i) => row(
                  i.id,
                  i.icon,
                  TILE[i.id],
                  t(`settings.sec.${i.id}`),
                  () => open(i.id),
                  phoneSummary(i.id),
                ))}
                {!navFiltering && g.id === 'app' && row('guide', Compass, 't-indigo', t('guide.entry.title'), startGuide)}
                {!navFiltering && g.id === 'app' && row('onboarding', AiMark, 't-violet', t(prefs.onboardingDone ? 'settings.onboard.redo' : 'settings.onboard.first'), () => go('settings', 'onboarding'))}
              </ul>
            </section>
          ))}
        </div>
      )
    }
    return (
      <SwipeBackLayer mode="inline" active onBack={() => go('settings')}>
        <div className="page settings ph-sub">
          <p className="muted settings-sub-lead">{t(`settings.sec.${section}.sub`)}</p>
          <div className="settings-content">{renderSectionBody(section)}</div>
        </div>
      </SwipeBackLayer>
    )
  }

  /* ---------- tablet / desktop: searchable 3-group flat nav (SET-03) + content ---------- */
  const cur: SectionId = section ?? (hubOn ? 'devices' : 'server')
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
          <div className="settings-nav-search">
            <Search size={14} className="settings-nav-search-ic" aria-hidden />
            <input
              type="search"
              className="settings-nav-search-input"
              data-testid="settings-nav-search"
              value={navQuery}
              placeholder={t('settings.nav.searchPh')}
              aria-label={t('settings.nav.searchPh')}
              onChange={(e) => setNavQuery(e.target.value)}
            />
            {navFiltering && (
              <button
                type="button"
                className="settings-nav-search-clear"
                aria-label={t('settings.nav.clearSearch')}
                onClick={() => setNavQuery('')}
              >
                <X size={13} aria-hidden />
              </button>
            )}
          </div>
          {!navFiltering && onboardCard}
          {navFiltering ? (
            filteredDesktopIds.length > 0 ? (
              <div className="settings-nav-group" data-testid="settings-search-results">
                {filteredDesktopIds.map(renderNavItem)}
              </div>
            ) : (
              <div className="settings-nav-empty" data-testid="settings-search-empty">
                <p className="settings-hint">{t('settings.nav.searchEmpty')}</p>
                <button type="button" className="settings-nav-clear-link" onClick={() => setNavQuery('')}>
                  {t('settings.nav.clearSearch')}
                </button>
              </div>
            )
          ) : (
            visibleDesktopGroups.map((group) => (
              <div key={group.id} className="settings-nav-group" data-testid={`settings-group-${group.id}`}>
                <div className="eyebrow settings-group-title">{t(`settings.group.${group.id}`)}</div>
                {group.items.map(renderNavItem)}
              </div>
            ))
          )}
        </nav>
        <section className="settings-pane" aria-labelledby="settings-title">
          <header className="settings-pane-head"><h2 id="settings-title">{t(`settings.sec.${cur}`)}</h2><p className="muted">{t(`settings.sec.${cur}.sub`)}</p></header>
          <div className="settings-content">{renderSectionBody(cur)}</div>
        </section>
      </div>
    </div>
  )
}
