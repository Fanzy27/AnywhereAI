/**
 * Settings — streamlined, real-only configuration.
 * Groups: Connection & runtime (Server, Devices, Agents) · Rhythm & inputs (Notifications, Daily digest, Sources) · Workspace & app (Home, Appearance, Data & privacy, About).
 * `#/settings/onboarding` renders the first-run wizard as a full-screen layer.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Activity, ArrowLeft, BarChart3, Blocks, CalendarClock, Compass, Cloud, Database, LayoutDashboard, LayoutGrid, Package, Palette, ShieldCheck, SlidersHorizontal, type LucideIcon } from 'lucide-react'
import { Bell, Bot, CalendarDays, ChevronRight, FileText, Info, Mic, Plug, Radio, Search, Smartphone, AiMark, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { cx } from '../../ui'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { getLastNonSettingsRoute, type NonSettingsRoute } from '../../shell/sidebarState'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { parseRouteQuery, useBreakpoint } from '../../lib/router'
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
import { InstalledPluginsOverviewPanel } from './InstalledPluginsOverviewPanel'
import { PluginSettingsWorkbench, parsePluginSettingsParam } from './PluginSettingsWorkbench'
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
import {
  pluginNavParamOf,
  resolveAdaptiveFallbackRoute,
  useHasActiveTodayWidgets,
  usePluginEnabled,
  usePluginNavItems,
  useUiContributions,
  type UiContributionSnapshot,
} from '../../kernel/uiRegistry'
import { fetchPlugins, onPluginMutated, resolvePluginText, type InstalledPluginView } from '../../lib/api/plugins'
import { clientStream } from '../../lib/api/clientStream'
import { PluginIcon, resolvePluginIconComponent } from '../../features/plugins/PluginIcon'
import { QuickControlTiles } from '../../features/settings/QuickSettingsPopover'
import { buildOfflineDiscoverItems, resolvePluginPresentation } from './pluginMarketplaceModel'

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

/** Pure microkernel / system-level desktop settings (aligned with ux-demo: no duplicate plugin entries or mobile-only widgets). */
export const CORE_SYSTEM_SETTINGS_IDS: readonly SectionId[] = [
  'devices',
  'agents',
  'mcp',
  'autonomy',
  'notifications',
  'voice',
  'appearance',
  'data',
  'console',
  'tokens',
  'server',
  'about',
]

/** Desktop left sidebar core groups (Scheme C: 3 calm groups covering all 12 system sections, paired with dynamic Installed Plugins below). */
export const DESKTOP_SETTINGS_GROUPS: readonly { id: 'core' | 'devices_agents' | 'data_system'; labelKey: string; items: readonly SectionId[] }[] = [
  { id: 'core', labelKey: 'settings.group.core', items: ['appearance', 'notifications', 'voice', 'autonomy'] },
  { id: 'devices_agents', labelKey: 'settings.group.devicesAgents', items: ['devices', 'agents', 'mcp', 'server'] },
  { id: 'data_system', labelKey: 'settings.group.dataSystem', items: ['data', 'tokens', 'console', 'about'] },
]

/** Supplemental bilingual search keywords for installed plugins so Level-1 search reaches Level-2 plugin workbenches. */
export const PLUGIN_SEARCH_KEYWORDS: Readonly<Record<string, string>> = {
  'anywhere.sources': 'sources feishu lark wechat clawbot weflow imap gmail email outlook rss arxiv slack discord telegram webhook monitor ingest 信息源 飞书 微信 扫码 邮箱 邮件 雷达 监听 监控员 入站 流水 分诊',
  'anywhere.reports': 'reports daily digest morning weekly monthly journal recap handoff 周期简报 日报 晨报 周报 月报 复盘 排程 模板',
  'anywhere.docs': 'docs vault markdown obsidian home layout pack workbench sealed open system 文档 文档库 镜像 首页 布局 模板包 工作台 三区 隐藏文献',
  'anywhere.inbox': 'inbox triage archive notifications cards 收件箱 统一收件箱 分流 验收 归档',
  'anywhere.daily': 'daily planner todo calendar caldav feishu schedule reminder 日常管理 待办 日程 日历 双向同步 提醒',
  'community.literature': 'literature paper pdf citation apa ieee bibtex gbt7714 zotero research summary 文献 文献管理 论文 引文 科研 摘要 渲染',
  'community.git-worktree': 'git worktree branch repo guard ssrf hook pr diff credentials 工作树 分支 安全护栏 凭证 清理',
}

/** Legacy plugin-owned settings hash params silently redirected to their plugin config or Plugin Store. */
export const LEGACY_PLUGIN_SETTINGS_REDIRECTS: Readonly<Record<string, { page: 'plugins' } | { pluginId: string }>> = {
  plugins: { page: 'plugins' },
  sources: { pluginId: 'anywhere.sources' },
  daily: { pluginId: 'anywhere.reports' },
  reports: { pluginId: 'anywhere.reports' },
  home: { pluginId: 'anywhere.docs' },
}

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
  { id: 'connect', items: [{ id: 'server', icon: Cloud }, { id: 'devices', icon: Smartphone }, { id: 'agents', icon: Bot }, { id: 'mcp', icon: Plug }, { id: 'console', icon: Activity }, { id: 'tokens', icon: BarChart3 }] },
  { id: 'control', items: [{ id: 'notifications', icon: Bell }, { id: 'autonomy', icon: ShieldCheck }] },
  { id: 'app', items: [{ id: 'widgets', icon: LayoutGrid }, { id: 'voice', icon: Mic }, { id: 'appearance', icon: Palette }, { id: 'data', icon: Database }, { id: 'about', icon: Info }] },
]

/** Phone tile colours (iOS Settings style). */
const TILE: Record<SectionId, string> = {
  server: 't-blue', devices: 't-green', agents: 't-teal', mcp: 't-indigo', plugins: 't-violet', console: 't-orange', tokens: 't-violet',
  notifications: 't-orange', autonomy: 't-indigo', daily: 't-violet', sources: 't-teal',
  home: 't-blue', widgets: 't-indigo', voice: 't-blue', appearance: 't-gray', data: 't-slate', about: 't-gray',
}
const ALL: SectionId[] = [...new Set([...GROUPS.flatMap((g) => g.items.map((i) => i.id)), 'plugins', 'daily', 'sources', 'home'] as SectionId[])]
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
  data: () => <DataPrivacy scope="system" />,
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
  const totalPluginCount = uiContribs.installedPluginIds.size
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

/** Resolve the target workspace route for `← Back to App`, preserving query strings and falling back if a plugin surface was disabled. */
export function resolveSettingsBackToAppTarget(
  target: NonSettingsRoute,
  uiSnap: UiContributionSnapshot,
): NonSettingsRoute {
  const fallback = resolveAdaptiveFallbackRoute(target.page, uiSnap, target.param)
  if (fallback && fallback !== target.page) {
    return { page: fallback }
  }
  return target
}

/** Remembers the last Level-1 section visited before drilling into a plugin workbench. */
let lastLevel1SettingsSection: string = 'devices'

export default function Page({ param, query, go, initialNavQuery = '' }: PageProps & { initialNavQuery?: string }) {
  const { setCommandOpen } = useStore()
  const bp = useBreakpoint()
  const t = useT()
  const lang = useLang()
  const prefs = usePrefs()
  useEffect(() => { applyFontSize(getPrefs().fontSize) }, [])
  const sums = useSummaries()
  const hubOn = useLiveMode()
  const widgetConfig = useWidgetConfig()
  const uiContribs = useUiContributions()
  const reportsEnabled = usePluginEnabled('anywhere.reports')
  const sourcesEnabled = usePluginEnabled('anywhere.sources')
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const hasToday = useHasActiveTodayWidgets()
  const pluginNavItems = usePluginNavItems()

  const [installedPlugins, setInstalledPlugins] = useState<InstalledPluginView[]>([])
  const [pluginsLoaded, setPluginsLoaded] = useState(!hubOn)
  useEffect(() => {
    if (!hubOn) {
      setInstalledPlugins([])
      setPluginsLoaded(true)
      return
    }
    let cancelled = false
    setPluginsLoaded(false)
    const pull = () => {
      void fetchPlugins()
        .then((res) => {
          if (!cancelled && res?.plugins) {
            setInstalledPlugins(res.plugins.filter((p) => p.installed))
            setPluginsLoaded(true)
          }
        })
        .catch(() => {
          if (!cancelled) setPluginsLoaded(true)
        })
    }
    pull()
    const offStream = clientStream().subscribePlugins(pull)
    const offMut = onPluginMutated(pull)
    return () => {
      cancelled = true
      offStream()
      offMut()
    }
  }, [hubOn])

  // Silent backward-compatible redirects for legacy plugin-owned hash routes (`#/settings/sources`, `#/settings/reports`, `#/settings/daily`, `#/settings/home`, `#/settings/plugins`).
  useEffect(() => {
    if (!param) return
    const rule = LEGACY_PLUGIN_SETTINGS_REDIRECTS[param]
    if (!rule) return
    if ('page' in rule) {
      go('plugins', undefined, { replace: true })
      return
    }
    if (hubOn && !uiContribs.loadedFromHub && !pluginsLoaded) return
    const isInstalled = hubOn
      ? (uiContribs.loadedFromHub ? uiContribs.installedPluginIds.has(rule.pluginId) : installedPlugins.some((p) => p.pluginId === rule.pluginId))
      : true
    if (isInstalled) {
      go('settings', `plugin:${rule.pluginId}`, { replace: true })
    } else {
      go('plugins', rule.pluginId, { replace: true })
    }
  }, [param, go, hubOn, uiContribs.loadedFromHub, uiContribs.installedPluginIds, pluginsLoaded, installedPlugins])

  const shortenPluginLabel = (full: string): string => {
    const trimmed = full.trim()
    const zhCut = trimmed.split('（')[0]?.trim() || trimmed
    const enCut = zhCut.split(' (')[0]?.trim() || zhCut
    return enCut
  }

  const sidebarPlugins = useMemo(() => {
    if (hubOn) {
      if (!pluginsLoaded) return []
      return installedPlugins.map((p) => {
        const full = resolvePluginText(p.manifest.displayName, lang) || p.pluginId
        const pres = resolvePluginPresentation({
          id: p.pluginId,
          slug: p.slug,
          displayName: p.manifest.displayName,
          description: p.manifest.description,
          version: p.version,
          latestVersion: p.version,
          trustTier: p.trustTier,
          capabilityTier: 'low_risk_auto_index',
          category: 'agent',
          tags: [],
          origin: p.builtin ? 'builtin' : 'sideloaded',
          sourceId: null,
          repo: null,
          homepage: null,
          installed: p.installed,
          enabled: p.enabled,
          dataState: p.dataState,
          installedVersion: p.version,
          updateAvailable: false,
          sideloaded: false,
          reviewed: p.trustTier === 'official',
          compatibleWithHost: true,
          revocation: null,
          provenance: null,
          manifest: p.manifest as unknown as Record<string, unknown>,
        })
        return {
          id: p.pluginId,
          name: full,
          shortName: shortenPluginLabel(full),
          description: resolvePluginText(p.manifest.description, lang) || '',
          workbenchSearchText: (() => {
            const ui = (p.manifest.contributes as Record<string, unknown> | undefined)?.['ui'] as Record<string, unknown> | undefined
            const wb = ui?.['settingsWorkbench'] as { pages?: Array<{ title?: unknown; subtitle?: unknown }> } | undefined
            return (wb?.pages ?? []).map((pg) => `${resolvePluginText(pg.title as never, lang)} ${resolvePluginText(pg.subtitle as never, lang)}`).join(' ')
          })(),
          icon: pres.icon,
          accentColor: pres.accentColor,
          enabled: p.enabled,
        }
      })
    }
    return buildOfflineDiscoverItems(uiContribs.enabledPluginIds)
      .filter((i) => i.installed)
      .map((i) => {
        const pres = resolvePluginPresentation(i)
        const full = resolvePluginText(i.displayName, lang) || i.id
        return {
          id: i.id,
          name: full,
          shortName: shortenPluginLabel(full),
          description: resolvePluginText(i.description, lang) || '',
          workbenchSearchText: '',
          icon: pres.icon,
          accentColor: pres.accentColor,
          enabled: i.enabled,
        }
      })
  }, [hubOn, pluginsLoaded, installedPlugins, lang, uiContribs.enabledPluginIds])

  const isSectionVisible = useCallback(
    (id: SectionId): boolean =>
      !(id === 'daily' && !reportsEnabled)
      && !(id === 'sources' && !sourcesEnabled)
      && !(id === 'home' && !hasToday),
    [reportsEnabled, sourcesEnabled, hasToday],
  )

  const activePluginsOverview = param === 'plugins-overview'
  const parsedPluginParam = parsePluginSettingsParam(param)
  const activePluginConfigId = parsedPluginParam?.pluginId
  const activePluginSubKey = parsedPluginParam?.subKey
  const routeQuery = useMemo(() => parseRouteQuery(query), [query])
  const drillOrigin: 'settings' | 'quick' = routeQuery.get('from') === 'quick' ? 'quick' : 'settings'
  const section: SectionId | undefined = !activePluginsOverview && !activePluginConfigId && (ALL as string[]).includes(param ?? '') ? (param as SectionId) : undefined

  useEffect(() => {
    if (activePluginsOverview) {
      lastLevel1SettingsSection = 'plugins-overview'
    } else if (section) {
      lastLevel1SettingsSection = section
    }
  }, [activePluginsOverview, section])
  const [navQuery, setNavQuery] = useState(initialNavQuery)
  const visibleDesktopGroups = useMemo(
    () => DESKTOP_SETTINGS_GROUPS.map((g) => ({ ...g, items: g.items.filter(isSectionVisible) })).filter((g) => g.items.length > 0),
    [isSectionVisible],
  )
  const desktopSectionIds = useMemo(() => visibleDesktopGroups.flatMap((g) => g.items), [visibleDesktopGroups])
  const filteredDesktopIds = useMemo(
    () => filterSettingsSections(desktopSectionIds, navQuery, t),
    [desktopSectionIds, navQuery, t],
  )
  const filteredSidebarPlugins = useMemo(() => {
    const q = navQuery.trim().toLowerCase()
    if (!q) return sidebarPlugins
    return sidebarPlugins.filter((p) => {
      const hay = `${p.id} ${p.name} ${p.shortName} ${p.description} ${p.workbenchSearchText} ${PLUGIN_SEARCH_KEYWORDS[p.id] ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [sidebarPlugins, navQuery])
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

  /* ---------- phone: the "More" tab — Plugin Store Hero + Quick Control Tiles + Installed Plugins + Core Settings ---------- */
  if (bp === 'phone') {
    if (activePluginsOverview) {
      return (
        <SwipeBackLayer mode="inline" active onBack={() => go('settings')}>
          <div className="page settings ph-sub">
            <p className="muted settings-sub-lead">{t('settings.installedPlugins.overviewSub')}</p>
            <div className="settings-content">
              <InstalledPluginsOverviewPanel go={go} />
            </div>
          </div>
        </SwipeBackLayer>
      )
    }
    if (activePluginConfigId) {
      return (
        <SwipeBackLayer mode="inline" active onBack={() => go('settings')}>
          <div className="page settings ph-sub is-workbench is-phone-workbench">
            <PluginSettingsWorkbench
              pluginId={activePluginConfigId}
              subKey={activePluginSubKey}
              go={go}
              context="settings"
              origin={drillOrigin}
              onBack={() => go('settings')}
              onSelectSubKey={(nextSub) =>
                go('settings', nextSub ? `plugin:${activePluginConfigId}/${nextSub}` : `plugin:${activePluginConfigId}`, { replace: true })
              }
            />
          </div>
        </SwipeBackLayer>
      )
    }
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
        if (id === 'server' || id === 'console' || id === 'devices' || id === 'agents' || id === 'mcp' || id === 'plugins' || id === 'notifications' || id === 'autonomy' || id === 'appearance' || id === 'widgets' || id === 'voice' || id === 'about') {
          return sums[id]
        }
        return undefined
      }
      const rawPhoneGroups = GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => i.id !== 'server' && i.id !== 'sources' && i.id !== 'console' && isSectionVisible(i.id)) })).filter((g) => g.items.length)
      const searchablePhoneGroups = GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => i.id !== 'sources' && isSectionVisible(i.id)) })).filter((g) => g.items.length)
      const phoneMatchSet = navFiltering
        ? new Set(filterSettingsSections(searchablePhoneGroups.flatMap((g) => g.items.map((i) => i.id)), navQuery, t))
        : null
      const phoneGroups = phoneMatchSet
        ? searchablePhoneGroups.map((g) => ({ ...g, items: g.items.filter((i) => phoneMatchSet.has(i.id)) })).filter((g) => g.items.length)
        : rawPhoneGroups
      const phoneMatchesPluginStore = navFiltering && filterSettingsSections(['plugins'], navQuery, t).length > 0
      const phonePluginRows = navFiltering ? filteredSidebarPlugins : sidebarPlugins
      const showPhonePluginsSection = !navFiltering || phonePluginRows.length > 0 || phoneMatchesPluginStore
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

              {/* A+C Mobile Hero Entry: First-Class Plugin Store & Bundles */}
              <button
                type="button"
                className="ph-store-hero"
                data-testid="mobile-store-hero"
                onClick={() => go('plugins')}
              >
                <span className="ph-store-hero-ic" aria-hidden>
                  <Blocks size={21} strokeWidth={1.85} />
                </span>
                <span className="ph-store-hero-copy">
                  <strong>{t('settings.mobile.storeHeroTitle')}</strong>
                  <span>{t('settings.mobile.storeHeroSub', { enabled: uiContribs.enabledPluginIds.size })}</span>
                </span>
                <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
              </button>

              {/* A+C Mobile 2-Column Quick Control Tiles (Devices + Plugin quickSettings) */}
              <QuickControlTiles go={go} className="ph-quick-tiles" />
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
                {pluginNavItems.map((nav) =>
                  row(
                    `p:${nav.pluginId}:${nav.id}`,
                    resolvePluginIconComponent(nav.icon),
                    't-orange',
                    resolvePluginText(nav.label, lang) || nav.id,
                    () => go('p', pluginNavParamOf(nav)),
                  ),
                )}
                {dailyEnabled && row('calendar', CalendarDays, 't-red', t('nav.calendar'), () => go('calendar'))}
                {row('command', Search, 't-gray', t('shell.search'), () => setCommandOpen(true))}
                {row('console', Activity, 't-orange', t('nav.console'), () => go('console'), sums.console)}
              </ul>
            </>
          )}
          {showPhonePluginsSection && (
            <section aria-labelledby="settings-g-installed-plugins">
              <h3 className="ph-sec" id="settings-g-installed-plugins">
                {t('settings.group.installedPluginsCount', { count: phonePluginRows.length })}
              </h3>
              <ul className="ph-group has-tiles">
                {(!navFiltering || phoneMatchesPluginStore) && (
                  <li>
                    <button
                      type="button"
                      className="ph-row"
                      data-row="plugins-overview"
                      onClick={() => go('settings', 'plugins-overview')}
                    >
                      <span className="ph-tile t-indigo" aria-hidden><SlidersHorizontal size={17} strokeWidth={2} /></span>
                      <span className="ph-row-copy"><span className="ph-row-title">{t('settings.installedPlugins.overview')}</span></span>
                      <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
                    </button>
                  </li>
                )}
                {phoneMatchesPluginStore && (
                  <li>
                    <button
                      type="button"
                      className="ph-row"
                      data-row="plugins-store"
                      onClick={() => go('plugins')}
                    >
                      <span className="ph-tile t-violet" aria-hidden><Blocks size={17} strokeWidth={2} /></span>
                      <span className="ph-row-copy"><span className="ph-row-title">{t('settings.installedPlugins.browseStore')}</span></span>
                      <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
                    </button>
                  </li>
                )}
                {phonePluginRows.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="ph-row"
                      data-row={`plugin:${p.id}`}
                      onClick={() => go('settings', `plugin:${p.id}`)}
                    >
                      <span className="ph-tile t-violet" style={{ background: p.accentColor }} aria-hidden>
                        <PluginIcon name={p.icon} size={17} strokeWidth={2} />
                      </span>
                      <span className="ph-row-copy"><span className="ph-row-title">{p.shortName}</span></span>
                      <span className="ph-row-value">{t(p.enabled ? 'settings.installedPlugins.stateOn' : 'settings.installedPlugins.stateOff')}</span>
                      <ChevronRight size={18} strokeWidth={2} aria-hidden className="ph-chev" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {phoneGroups.length === 0 && !showPhonePluginsSection ? (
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
                  () => (i.id === 'console' ? go('console') : open(i.id)),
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

  /* ---------- tablet / desktop: Level-2 Plugin Drill-Down Workbench (single sidebar, zero double-sidebar!) ---------- */
  if (activePluginConfigId) {
    const backTarget = drillOrigin === 'quick'
      ? 'plugins-overview'
      : (lastLevel1SettingsSection || (hubOn ? 'devices' : 'server'))
    return (
      <div className="page settings is-workbench" data-testid="settings-level2-workbench">
        <PluginSettingsWorkbench
          pluginId={activePluginConfigId}
          subKey={activePluginSubKey}
          go={go}
          context="settings"
          origin={drillOrigin}
          onBack={() => go('settings', backTarget)}
          onSelectSubKey={(nextSub) =>
            go('settings', nextSub ? `plugin:${activePluginConfigId}/${nextSub}` : `plugin:${activePluginConfigId}`, { replace: true })
          }
        />
      </div>
    )
  }

  /* ---------- tablet / desktop: Scheme C immersive Level-1 sidebar + elevated pure-white rounded canvas ---------- */
  const cur: SectionId = section ?? (hubOn ? 'devices' : 'server')
  const handleBackToApp = () => {
    const resolved = resolveSettingsBackToAppTarget(getLastNonSettingsRoute(), uiContribs)
    go(resolved.page, resolved.param, resolved.query ? { query: resolved.query } : undefined)
  }
  const renderNavItem = (id: SectionId) => {
    const Icon = ITEM_ICON[id]
    const isCurrent = !activePluginsOverview && cur === id
    return (
      <button key={id} type="button" className="settings-nav-item" data-settings-sec={id} aria-current={isCurrent ? 'page' : undefined} onClick={() => open(id)}>
        <Icon size={15} strokeWidth={1.75} className="settings-nav-ico" aria-hidden />
        <span className="grow clamp-1">{t(`settings.sec.${id}`)}</span>
        {id === 'server' && <span className={cx('settings-nav-dot', hubOn && 'is-on')} aria-hidden />}
      </button>
    )
  }
  const renderPluginNavItem = (p: { id: string; name: string; shortName: string; icon: string; accentColor: string; enabled: boolean }) => (
    <button
      key={`plugin:${p.id}`}
      type="button"
      className={cx('settings-nav-item is-plugin-drill', !p.enabled && 'is-disabled')}
      data-settings-plugin={p.id}
      title={p.name}
      onClick={() => go('settings', `plugin:${p.id}`)}
    >
      <span className="settings-nav-ico" aria-hidden>
        <PluginIcon name={p.icon} size={15} strokeWidth={1.75} />
      </span>
      <span className="grow clamp-1">{p.shortName}</span>
      <span className="settings-nav-plugin-trail" aria-hidden>
        {!p.enabled && (
          <span
            className="settings-plugin-off-tag"
            title={t('settings.installedPlugins.stateOff')}
          >
            {t('settings.installedPlugins.stateOff')}
          </span>
        )}
        <ChevronRight size={13} strokeWidth={1.85} className="settings-nav-plugin-chev" />
      </span>
    </button>
  )
  return (
    <div className="page settings is-level1-shell is-scheme-c">
      <div className={cx('settings-shell', bp === 'tablet' && 'is-tablet')}>
        <nav className="settings-nav" aria-label={t('settings.nav')}>
          <div className="settings-nav-top">
            <button
              type="button"
              className="settings-back-app"
              data-testid="settings-back-to-app"
              onClick={handleBackToApp}
            >
              <ArrowLeft size={15} strokeWidth={1.85} aria-hidden />
              <span>{t('settings.backToApp')}</span>
            </button>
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
          </div>
          <div className="settings-nav-scroll">
            {navFiltering ? (
              filteredDesktopIds.length > 0 || filteredSidebarPlugins.length > 0 ? (
                <div className="settings-nav-results" data-testid="settings-search-results">
                  {filteredDesktopIds.length > 0 && (
                    <div className="settings-nav-group">
                      <div className="settings-group-title">{t('settings.nav.searchGroupCore')}</div>
                      {filteredDesktopIds.map(renderNavItem)}
                    </div>
                  )}
                  {filteredSidebarPlugins.length > 0 && (
                    <div className="settings-nav-group">
                      <div className="settings-group-title">{t('settings.nav.searchGroupPlugins')}</div>
                      {filteredSidebarPlugins.map(renderPluginNavItem)}
                    </div>
                  )}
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
              <>
                {visibleDesktopGroups.map((group) => (
                  <div
                    key={group.id}
                    className="settings-nav-group"
                    data-testid={group.id === 'core' ? 'settings-group-core' : `settings-group-${group.id}`}
                  >
                    <div className="settings-group-title">{t(group.labelKey)}</div>
                    {group.items.map(renderNavItem)}
                  </div>
                ))}
                <div className="settings-nav-group" data-testid="settings-group-installed-plugins">
                  <div className="settings-group-title">
                    {t('settings.group.installedPluginsCount', { count: sidebarPlugins.length })}
                  </div>
                  <button
                    type="button"
                    className="settings-nav-item"
                    data-settings-sec="plugins-overview"
                    data-testid="settings-nav-plugins-overview"
                    aria-current={activePluginsOverview ? 'page' : undefined}
                    onClick={() => go('settings', 'plugins-overview')}
                  >
                    <SlidersHorizontal size={15} strokeWidth={1.75} className="settings-nav-ico" aria-hidden />
                    <span className="grow clamp-1">{t('settings.installedPlugins.overview')}</span>
                  </button>
                  {sidebarPlugins.map(renderPluginNavItem)}
                  <button
                    type="button"
                    className="settings-nav-store-link"
                    data-testid="settings-nav-open-store"
                    onClick={() => go('plugins')}
                  >
                    <span className="row gap-2"><Blocks size={14} strokeWidth={1.75} aria-hidden />{t('settings.installedPlugins.browseStore')}</span>
                    <ChevronRight size={13} aria-hidden />
                  </button>
                </div>
                <div className="settings-nav-footer">
                  <button type="button" className="settings-nav-item is-subtle" onClick={() => go('settings', 'onboarding')}>
                    <AiMark size={15} strokeWidth={1.75} className="settings-nav-ico" aria-hidden />
                    <span className="grow clamp-1">{t(prefs.onboardingDone ? 'settings.onboard.redo' : 'settings.onboard.first')}</span>
                  </button>
                  <button type="button" className="settings-nav-item is-subtle" data-settings-guide="true" onClick={startGuide}>
                    <Compass size={15} strokeWidth={1.75} className="settings-nav-ico" aria-hidden />
                    <span className="grow clamp-1">{t('guide.entry.title')}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </nav>
        <div className="settings-canvas-shell">
          <section className="settings-canvas" aria-labelledby="settings-title">
            <div className="settings-pane">
              {activePluginsOverview ? (
                <>
                  <header className="settings-pane-head">
                    <h2 id="settings-title">{t('settings.installedPlugins.overviewTitle')}</h2>
                    <p className="muted">{t('settings.installedPlugins.overviewSub')}</p>
                  </header>
                  <div className="settings-content">
                    <InstalledPluginsOverviewPanel go={go} />
                  </div>
                </>
              ) : (
                <>
                  <header className="settings-pane-head"><h2 id="settings-title">{t(`settings.sec.${cur}`)}</h2><p className="muted">{t(`settings.sec.${cur}.sub`)}</p></header>
                  <div className="settings-content">{renderSectionBody(cur)}</div>
                </>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
