/**
 * Frontend Microkernel `UiContributionRegistry` v1 (0.2.0 Phase 1).
 *
 * Strictly lower-layer (`web/src/kernel/`): ZERO imports from `pages/*`.
 * Provides:
 *  - Open Inspector Tab registration (`registerInspectorTab` / `useUiContributions`)
 *  - Dynamic plugin enabled/disabled state synced from `GET /api/v1/plugins`
 *  - Graceful demo-mode fallback (all official built-ins enabled until Core reports otherwise)
 */
import { useSyncExternalStore, type ComponentType } from 'react'
import {
  fetchPlugins,
  onPluginMutated,
  type LocalizedText,
  type PluginDraftSessionOptionView,
  type PluginLinkSchemeView,
  type PluginQuickSettingView,
  type PluginTrustTier,
  type PluginUiManifestSnapshot,
  type PluginWorkspaceViewerView,
} from '../lib/api/plugins'
import { getHub } from '../lib/api/hub'
import { isSafeCustomLinkScheme } from './linkSchemes'

export interface InspectorPluginTabContext {
  sessionId?: string
  deviceId?: string
  projectId?: string
  agentId?: string
  cwd?: string
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  surface: 'chat' | 'inbox'
  hasProject: boolean
}

export type RegisteredDraftSessionOption = PluginDraftSessionOptionView
export type RegisteredWorkspaceViewer = PluginWorkspaceViewerView
export type RegisteredLinkSchemeContribution = PluginLinkSchemeView

export interface RegisteredInspectorTab {
  /** Unique qualified id, e.g. `community.git-worktree:worktree-diff` or `demo:notes`. */
  id: string
  pluginId: string
  trustTier?: PluginTrustTier
  replacesCoreTab?: 'changes'
  title: LocalizedText
  icon?: string
  order: number
  keepMounted?: boolean
  when?: {
    surfaces?: Array<'chat' | 'inbox'>
    hasProject?: boolean
    workspaceContains?: string[]
    botTemplates?: string[]
  }
  render: ComponentType<{ ctx: InspectorPluginTabContext }>
}

export interface RegisteredSettingsSection {
  id: string
  pluginId: string
  group: 'connect' | 'control' | 'plugins' | 'app'
  title: LocalizedText
  icon?: string
}

export interface RegisteredAutonomySubCard {
  id: string
  pluginId: string
  title: LocalizedText
  order: number
}

export interface RegisteredStarterPrompt {
  id: string
  pluginId: string
  title: LocalizedText
  subtitle: LocalizedText
  promptText: LocalizedText
  icon?: string
  order?: number
  actionKind?: 'prefill_prompt' | 'navigate'
  route?: string
}

export interface RegisteredPluginNavItem {
  pluginId: string
  slug: string
  trustTier: PluginTrustTier
  id: string
  label: LocalizedText
  icon: string
  route: string
  officialRouteAlias?: string
  placement: 'primary' | 'secondary' | 'mobile-more'
  order: number
  sdui?: NonNullable<PluginUiManifestSnapshot['navItems']>[number]['sdui']
  view?: NonNullable<PluginUiManifestSnapshot['navItems']>[number]['view']
}

export interface UiContributionSnapshot {
  loadedFromHub: boolean
  hubUrl: string | null
  installedPluginIds: ReadonlySet<string>
  enabledPluginIds: ReadonlySet<string>
  disabledPluginIds: ReadonlySet<string>
  pluginNavItems: readonly RegisteredPluginNavItem[]
  inspectorTabs: readonly RegisteredInspectorTab[]
  draftSessionOptions: readonly RegisteredDraftSessionOption[]
  workspaceViewers: readonly RegisteredWorkspaceViewer[]
  linkSchemes: readonly RegisteredLinkSchemeContribution[]
  settingsSections: readonly RegisteredSettingsSection[]
  quickSettings: readonly PluginQuickSettingView[]
  autonomySubCards: readonly RegisteredAutonomySubCard[]
  starterPrompts: readonly RegisteredStarterPrompt[]
  serverManifest: PluginUiManifestSnapshot | null
}

const DEFAULT_OFFLINE_QUICK_SETTINGS: readonly PluginQuickSettingView[] = [
  {
    pluginId: 'anywhere.sources',
    slug: 'sources',
    trustTier: 'official',
    id: 'sources',
    title: { zh: '信息源', en: 'Sources' },
    subtitle: { zh: '连接与监控', en: 'Connectors' },
    icon: 'radio',
    accentColor: '#0284c7',
    kind: 'tile',
    order: 20,
    targetSection: 'plugin:anywhere.sources',
  },
  {
    pluginId: 'anywhere.reports',
    slug: 'reports',
    trustTier: 'official',
    id: 'daily-digest',
    title: { zh: '每日简报', en: 'Daily Digest' },
    subtitle: { zh: '定时总结推送', en: 'Scheduled digest' },
    icon: 'sparkles',
    accentColor: '#7c3aed',
    kind: 'toggle',
    order: 30,
    targetSection: 'plugin:anywhere.reports',
    configToggleKey: 'dailyEnabled',
    toggleValue: true,
  },
]

const DEFAULT_ENABLED_BUILTINS = [
  'anywhere.reports',
  'anywhere.sources',
  'anywhere.inbox',
  'anywhere.daily',
  'anywhere.docs',
] as const

const CORE_STATIC_NAV_ALIASES = new Set(['chat', 'inbox', 'today', 'docs', 'calendar', 'sources', 'plugins', 'settings'])

const pluginNavItemMap = new Map<string, RegisteredPluginNavItem>()
const inspectorTabMap = new Map<string, RegisteredInspectorTab>()
const draftSessionOptionMap = new Map<string, RegisteredDraftSessionOption>()
const workspaceViewerMap = new Map<string, RegisteredWorkspaceViewer>()
const linkSchemeMap = new Map<string, RegisteredLinkSchemeContribution>()
const settingsSectionMap = new Map<string, RegisteredSettingsSection>()
const autonomySubCardMap = new Map<string, RegisteredAutonomySubCard>()
const starterPromptMap = new Map<string, RegisteredStarterPrompt>()
let installedSet = new Set<string>(DEFAULT_ENABLED_BUILTINS)
let enabledSet = new Set<string>(DEFAULT_ENABLED_BUILTINS)
let disabledSet = new Set<string>()
let loadedFromHub = false
let loadedHubUrl: string | null = null
let serverManifest: PluginUiManifestSnapshot | null = null
let cachedSnapshot: UiContributionSnapshot | null = null

const listeners = new Set<() => void>()

function emit(): void {
  cachedSnapshot = null
  for (const fn of listeners) {
    try { fn() } catch { /* listener error isolated */ }
  }
}

function slugFromNavRoute(route: string, fallbackSlug: string): string {
  const clean = route.replace(/^#?\/+/, '')
  const m = /^p\/([^/]+)/.exec(clean)
  return m?.[1] || fallbackSlug
}

function normalizeNavPlacement(raw: string): 'primary' | 'secondary' | 'mobile-more' {
  if (raw === 'primary' || raw === 'secondary' || raw === 'mobile-more') return raw
  return 'primary'
}

export function pluginNavParamOf(nav: Pick<RegisteredPluginNavItem, 'slug' | 'id' | 'route'>): string {
  const clean = nav.route.replace(/^#?\/+/, '')
  const expectedPrefix = `p/${nav.slug}/`
  if (clean.startsWith(expectedPrefix) && clean.length > expectedPrefix.length) {
    return clean.slice(2)
  }
  return `${nav.slug}/${nav.id}`
}

function isCoreStaticRoute(route: string): boolean {
  const clean = route.replace(/^#?\/+/, '')
  const firstSeg = clean.split('/')[0] ?? ''
  return CORE_STATIC_NAV_ALIASES.has(firstSeg)
}

export function getUiContributionsSnapshot(): UiContributionSnapshot {
  if (cachedSnapshot) return cachedSnapshot
  const mergedPluginNav = new Map<string, RegisteredPluginNavItem>()
  for (const nav of pluginNavItemMap.values()) {
    if (nav.officialRouteAlias && CORE_STATIC_NAV_ALIASES.has(nav.officialRouteAlias)) continue
    if (isCoreStaticRoute(nav.route)) continue
    if (nav.pluginId === 'kernel' || isPluginEnabled(nav.pluginId)) {
      mergedPluginNav.set(`${nav.pluginId}:${nav.id}`, nav)
    }
  }
  for (const raw of serverManifest?.navItems ?? []) {
    if (raw.officialRouteAlias && CORE_STATIC_NAV_ALIASES.has(raw.officialRouteAlias)) continue
    const cleanRoute = raw.route.replace(/^#?\/+/, '')
    if (isCoreStaticRoute(cleanRoute)) continue
    if (!isPluginEnabled(raw.pluginId)) continue
    const slug = raw.slug ?? serverManifest?.pluginRuntimeWeb?.[raw.pluginId]?.slug ?? slugFromNavRoute(cleanRoute, raw.pluginId)
    const trustTier: PluginTrustTier = raw.trustTier ?? serverManifest?.pluginRuntimeWeb?.[raw.pluginId]?.trustTier ?? (raw.pluginId.startsWith('anywhere.') ? 'official' : 'community_local')
    if (trustTier !== 'official' && !cleanRoute.startsWith(`p/${slug}/`)) continue
    const key = `${raw.pluginId}:${raw.id}`
    if (!mergedPluginNav.has(key)) {
      mergedPluginNav.set(key, {
        pluginId: raw.pluginId,
        slug,
        trustTier,
        id: raw.id,
        label: raw.label,
        icon: raw.icon,
        route: cleanRoute || `p/${slug}/${raw.id}`,
        ...(raw.officialRouteAlias ? { officialRouteAlias: raw.officialRouteAlias } : {}),
        placement: normalizeNavPlacement(raw.placement),
        order: Number.isFinite(raw.order) ? raw.order : 50,
        ...(raw.sdui ? { sdui: raw.sdui } : {}),
        ...(raw.view ? { view: raw.view } : {}),
      })
    }
  }
  const pluginNavItems = [...mergedPluginNav.values()].sort(
    (a, b) => a.order - b.order || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id),
  )
  const tabs = [...inspectorTabMap.values()]
    .filter((tab) => tab.pluginId === 'kernel' || isPluginEnabled(tab.pluginId))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  const sections = [...settingsSectionMap.values()]
    .filter((s) => s.pluginId === 'kernel' || isPluginEnabled(s.pluginId))
  const autonomySubCards = [...autonomySubCardMap.values()]
    .filter((c) => c.pluginId === 'kernel' || isPluginEnabled(c.pluginId))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  const mergedDraftOptions = new Map<string, RegisteredDraftSessionOption>()
  for (const opt of draftSessionOptionMap.values()) {
    if (opt.pluginId === 'kernel' || isPluginEnabled(opt.pluginId)) {
      mergedDraftOptions.set(`${opt.pluginId}:${opt.id}`, opt)
    }
  }
  for (const opt of serverManifest?.draftSessionOptions ?? []) {
    if (isPluginEnabled(opt.pluginId)) {
      const key = `${opt.pluginId}:${opt.id}`
      if (!mergedDraftOptions.has(key)) mergedDraftOptions.set(key, opt)
    }
  }
  const draftSessionOptions = [...mergedDraftOptions.values()].sort((a, b) =>
    `${a.pluginId}:${a.id}`.localeCompare(`${b.pluginId}:${b.id}`),
  )
  const mergedViewers = new Map<string, RegisteredWorkspaceViewer>()
  for (const v of workspaceViewerMap.values()) {
    if (v.pluginId === 'kernel' || isPluginEnabled(v.pluginId)) {
      mergedViewers.set(`${v.pluginId}:${v.id}`, v)
    }
  }
  for (const v of serverManifest?.workspaceViewers ?? []) {
    if (isPluginEnabled(v.pluginId)) {
      const key = `${v.pluginId}:${v.id}`
      if (!mergedViewers.has(key)) mergedViewers.set(key, v)
    }
  }
  const workspaceViewers = [...mergedViewers.values()].sort((a, b) =>
    `${a.pluginId}:${a.id}`.localeCompare(`${b.pluginId}:${b.id}`),
  )
  const mergedSchemes = new Map<string, RegisteredLinkSchemeContribution>()
  for (const ls of linkSchemeMap.values()) {
    if ((ls.pluginId === 'kernel' || isPluginEnabled(ls.pluginId)) && isSafeCustomLinkScheme(ls.scheme)) {
      if (!mergedSchemes.has(ls.scheme)) mergedSchemes.set(ls.scheme, ls)
    }
  }
  for (const ls of serverManifest?.linkSchemes ?? []) {
    if (isPluginEnabled(ls.pluginId) && isSafeCustomLinkScheme(ls.scheme)) {
      if (!mergedSchemes.has(ls.scheme)) mergedSchemes.set(ls.scheme, ls)
    }
  }
  const linkSchemes = [...mergedSchemes.values()].sort((a, b) => a.scheme.localeCompare(b.scheme))
  const mergedStarters = new Map<string, RegisteredStarterPrompt>()
  for (const sp of starterPromptMap.values()) {
    if (sp.pluginId === 'kernel' || isPluginEnabled(sp.pluginId)) {
      mergedStarters.set(`${sp.pluginId}:${sp.id}`, sp)
    }
  }
  for (const sp of serverManifest?.starterPrompts ?? []) {
    if (isPluginEnabled(sp.pluginId)) {
      const key = `${sp.pluginId}:${sp.id}`
      if (!mergedStarters.has(key)) mergedStarters.set(key, sp)
    }
  }
  const starterPrompts = [...mergedStarters.values()].sort(
    (a, b) => (a.order ?? 50) - (b.order ?? 50) || `${a.pluginId}:${a.id}`.localeCompare(`${b.pluginId}:${b.id}`),
  )
  const rawQuickSettings = loadedFromHub && serverManifest?.quickSettings
    ? serverManifest.quickSettings
    : DEFAULT_OFFLINE_QUICK_SETTINGS
  const quickSettings = rawQuickSettings
    .filter((q) => isPluginEnabled(q.pluginId))
    .sort((a, b) => a.order - b.order || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id))
  cachedSnapshot = {
    loadedFromHub,
    hubUrl: loadedHubUrl,
    installedPluginIds: new Set(installedSet),
    enabledPluginIds: new Set(enabledSet),
    disabledPluginIds: new Set(disabledSet),
    pluginNavItems,
    inspectorTabs: tabs,
    draftSessionOptions,
    workspaceViewers,
    linkSchemes,
    settingsSections: sections,
    quickSettings,
    autonomySubCards,
    starterPrompts,
    serverManifest,
  }
  return cachedSnapshot
}

export function subscribeUiContributions(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Check whether a plugin is enabled (defaults to `true` for official built-ins in demo mode or before Hub responds). */
export function isPluginEnabled(pluginId: string): boolean {
  if (disabledSet.has(pluginId)) return false
  if (enabledSet.has(pluginId)) return true
  if (!loadedFromHub && pluginId.startsWith('anywhere.')) return true
  return false
}

export function setPluginsUiState(input: {
  installedPluginIds?: readonly string[]
  enabledPluginIds: readonly string[]
  disabledPluginIds: readonly string[]
  hubUrl?: string | null
  serverManifest?: PluginUiManifestSnapshot | null
}): void {
  installedSet = new Set(input.installedPluginIds ?? input.serverManifest?.installedPluginIds ?? input.enabledPluginIds)
  enabledSet = new Set(input.enabledPluginIds)
  disabledSet = new Set(input.disabledPluginIds)
  loadedFromHub = true
  loadedHubUrl = input.hubUrl ?? getHub()?.url ?? null
  serverManifest = input.serverManifest ?? null
  emit()
}

export function resetUiContributionsForTest(): void {
  pluginNavItemMap.clear()
  inspectorTabMap.clear()
  draftSessionOptionMap.clear()
  workspaceViewerMap.clear()
  linkSchemeMap.clear()
  settingsSectionMap.clear()
  autonomySubCardMap.clear()
  starterPromptMap.clear()
  refreshSeq++
  inFlightRefresh = null
  installedSet = new Set(DEFAULT_ENABLED_BUILTINS)
  enabledSet = new Set(DEFAULT_ENABLED_BUILTINS)
  disabledSet = new Set()
  loadedFromHub = false
  loadedHubUrl = null
  serverManifest = null
  emit()
}

export function registerPluginNavItem(item: RegisteredPluginNavItem): () => void {
  const key = `${item.pluginId}:${item.id}`
  pluginNavItemMap.set(key, item)
  emit()
  return () => {
    if (pluginNavItemMap.get(key) === item) {
      pluginNavItemMap.delete(key)
      emit()
    }
  }
}

export function unregisterPluginNavItem(pluginId: string, navId: string): void {
  if (pluginNavItemMap.delete(`${pluginId}:${navId}`)) emit()
}

export function registerInspectorTab(tab: RegisteredInspectorTab): () => void {
  inspectorTabMap.set(tab.id, tab)
  emit()
  return () => {
    if (inspectorTabMap.get(tab.id) === tab) {
      inspectorTabMap.delete(tab.id)
      emit()
    }
  }
}

export function unregisterInspectorTab(id: string): void {
  if (inspectorTabMap.delete(id)) emit()
}

export function registerSettingsSection(section: RegisteredSettingsSection): () => void {
  settingsSectionMap.set(section.id, section)
  emit()
  return () => {
    if (settingsSectionMap.get(section.id) === section) {
      settingsSectionMap.delete(section.id)
      emit()
    }
  }
}

export function registerAutonomySubCard(card: RegisteredAutonomySubCard): () => void {
  autonomySubCardMap.set(card.id, card)
  emit()
  return () => {
    if (autonomySubCardMap.get(card.id) === card) {
      autonomySubCardMap.delete(card.id)
      emit()
    }
  }
}

export function registerStarterPrompt(prompt: RegisteredStarterPrompt): () => void {
  const key = `${prompt.pluginId}:${prompt.id}`
  starterPromptMap.set(key, prompt)
  emit()
  return () => {
    if (starterPromptMap.get(key) === prompt) {
      starterPromptMap.delete(key)
      emit()
    }
  }
}

export function registerDraftSessionOption(option: RegisteredDraftSessionOption): () => void {
  const key = `${option.pluginId}:${option.id}`
  draftSessionOptionMap.set(key, option)
  emit()
  return () => {
    if (draftSessionOptionMap.get(key) === option) {
      draftSessionOptionMap.delete(key)
      emit()
    }
  }
}

export function unregisterDraftSessionOption(pluginId: string, optionId: string): void {
  if (draftSessionOptionMap.delete(`${pluginId}:${optionId}`)) emit()
}

export function registerWorkspaceViewer(viewer: RegisteredWorkspaceViewer): () => void {
  const key = `${viewer.pluginId}:${viewer.id}`
  workspaceViewerMap.set(key, viewer)
  emit()
  return () => {
    if (workspaceViewerMap.get(key) === viewer) {
      workspaceViewerMap.delete(key)
      emit()
    }
  }
}

export function unregisterWorkspaceViewer(pluginId: string, viewerId: string): void {
  if (workspaceViewerMap.delete(`${pluginId}:${viewerId}`)) emit()
}

export function registerLinkScheme(scheme: RegisteredLinkSchemeContribution): () => void {
  if (!isSafeCustomLinkScheme(scheme.scheme)) {
    return () => {}
  }
  const key = `${scheme.pluginId}:${scheme.scheme}`
  linkSchemeMap.set(key, scheme)
  emit()
  return () => {
    if (linkSchemeMap.get(key) === scheme) {
      linkSchemeMap.delete(key)
      emit()
    }
  }
}

export function unregisterLinkScheme(pluginId: string, scheme: string): void {
  if (linkSchemeMap.delete(`${pluginId}:${scheme}`)) emit()
}

export interface CoreTabReplacementMatch {
  qualifiedId: string
  pluginId: string
  trustTier: PluginTrustTier
}

export interface InspectorTabMatchContext {
  surface: 'chat' | 'inbox'
  hasProject: boolean
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
  workspaceHints?: readonly string[] | undefined
  botTemplate?: string | null | undefined
  disableExternalWebview?: boolean
}

function isEnabledInSnapshot(pluginId: string, snap: UiContributionSnapshot): boolean {
  if (pluginId === 'kernel') return true
  if (snap.disabledPluginIds.has(pluginId)) return false
  if (snap.enabledPluginIds.has(pluginId)) return true
  if (!snap.loadedFromHub && pluginId.startsWith('anywhere.')) return true
  return false
}

/**
 * Resolve whether an enabled plugin replaces a core Inspector tab (e.g. `community.git-worktree` v1.0 replacing `"changes"`).
 * Merges and deterministically orders code-registered + manifest-declared candidates by `(order, qualifiedId)`.
 * Automatically returns `null` when the plugin is disabled/uninstalled OR in a `sensitive` session for non-official plugins,
 * OR when `when.workspaceContains` / `when.botTemplates` / platform webview gates do not match,
 * guaranteeing seamless Core tab fallback!
 */
export function resolveCoreTabReplacement(
  coreTab: 'changes',
  ctx: InspectorTabMatchContext,
  snap: UiContributionSnapshot = getUiContributionsSnapshot(),
): CoreTabReplacementMatch | null {
  const candidates: Array<CoreTabReplacementMatch & { order: number }> = []
  const seen = new Set<string>()

  for (const tab of snap.inspectorTabs) {
    if (tab.replacesCoreTab !== coreTab) continue
    if (!isEnabledInSnapshot(tab.pluginId, snap)) continue
    const tier: PluginTrustTier = tab.trustTier ?? (tab.pluginId.startsWith('anywhere.') ? 'official' : 'community_local')
    if (ctx.sessionPrivacy === 'sensitive' && tier !== 'official') continue
    if (!matchesInspectorTabContext(tab, ctx)) continue
    seen.add(tab.id)
    candidates.push({ qualifiedId: tab.id, pluginId: tab.pluginId, trustTier: tier, order: tab.order })
  }

  for (const raw of snap.serverManifest?.inspectorTabs ?? []) {
    if (raw.replacesCoreTab !== coreTab) continue
    if (!isEnabledInSnapshot(raw.pluginId, snap)) continue
    const qualifiedId = `${raw.pluginId}:${raw.id}`
    if (seen.has(qualifiedId) || seen.has(raw.id)) continue
    const tier: PluginTrustTier = raw.trustTier ?? (raw.pluginId.startsWith('anywhere.') ? 'official' : 'community_local')
    if (ctx.sessionPrivacy === 'sensitive' && tier !== 'official') continue
    const hasWebview = raw.view?.tier === 'sandboxed-webview' && Boolean(raw.view.entry)
    const fallbackSdui = raw.sdui ?? raw.view?.mobileFallback ?? raw.view?.sdui
    if (!hasWebview && !fallbackSdui) continue
    if (ctx.disableExternalWebview && hasWebview && !fallbackSdui) continue
    const when = raw.when as RegisteredInspectorTab['when'] | undefined
    if (!matchesInspectorTabContext({ when }, ctx)) continue
    seen.add(qualifiedId)
    candidates.push({ qualifiedId, pluginId: raw.pluginId, trustTier: tier, order: raw.order })
  }

  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.order - b.order || a.qualifiedId.localeCompare(b.qualifiedId))
  const winner = candidates[0]!
  return { qualifiedId: winner.qualifiedId, pluginId: winner.pluginId, trustTier: winner.trustTier }
}

/** Match a plugin DraftSession option contribution against current workspace/project context. */
export function matchesDraftSessionOptionContext(
  option: RegisteredDraftSessionOption,
  ctx: { hasProject: boolean; cwd?: string | undefined; workspaceHints?: readonly string[] | undefined },
): boolean {
  if (!option.when) return true
  if (option.when.hasProject === true && !ctx.hasProject) return false
  if (option.when.hasProject === false && ctx.hasProject) return false
  if (option.when.workspaceContains && option.when.workspaceContains.length > 0 && ctx.workspaceHints && ctx.workspaceHints.length > 0) {
    const hints = new Set(ctx.workspaceHints)
    const hit = option.when.workspaceContains.some((pat) => hints.has(pat))
    if (!hit) return false
  }
  return true
}

/** Match a plugin Inspector tab against current surface, project, workspace, and bot-template context. */
export function matchesInspectorTabContext(
  tab: Pick<RegisteredInspectorTab, 'when'>,
  ctx: InspectorTabMatchContext,
): boolean {
  if (!tab.when) return true
  if (tab.when.surfaces && tab.when.surfaces.length > 0 && !tab.when.surfaces.includes(ctx.surface)) {
    return false
  }
  if (tab.when.hasProject === true && !ctx.hasProject) return false
  if (tab.when.hasProject === false && ctx.hasProject) return false
  if (tab.when.workspaceContains && tab.when.workspaceContains.length > 0 && ctx.workspaceHints !== undefined) {
    const hints = new Set(ctx.workspaceHints)
    if (!tab.when.workspaceContains.some((pat) => hints.has(pat))) return false
  }
  if (tab.when.botTemplates && tab.when.botTemplates.length > 0) {
    if (!ctx.botTemplate || !tab.when.botTemplates.includes(ctx.botTemplate)) return false
  }
  return true
}

let inFlightRefresh: { hubKey: string; seq: number; promise: Promise<void> } | null = null
let refreshSeq = 0

function resetPluginStateToDefaults(): void {
  installedSet = new Set(DEFAULT_ENABLED_BUILTINS)
  enabledSet = new Set(DEFAULT_ENABLED_BUILTINS)
  disabledSet = new Set()
  loadedFromHub = false
  loadedHubUrl = null
  serverManifest = null
  emit()
}

/** Sync plugin enabled/disabled state & UI manifest from Core (`GET /api/v1/plugins`). */
export async function refreshPluginsFromHub(opts?: { force?: boolean }): Promise<void> {
  const hub = getHub()
  if (!hub) {
    refreshSeq++
    inFlightRefresh = null
    if (loadedFromHub) {
      resetPluginStateToDefaults()
    }
    return
  }
  const hubKey = `${hub.url}\0${hub.token}`
  if (!opts?.force && inFlightRefresh && inFlightRefresh.hubKey === hubKey) {
    return inFlightRefresh.promise
  }
  // If switching to a different Hub while an earlier Hub's state is cached, clear stale state immediately.
  if (loadedFromHub && loadedHubUrl !== hub.url) {
    resetPluginStateToDefaults()
  }
  const targetUrl = hub.url
  const seq = ++refreshSeq
  const task = (async () => {
    try {
      const data = await fetchPlugins()
      if (!data) return
      // Ignore stale response if Hub switched or a newer refresh started mid-flight.
      const curHub = getHub()
      if (seq !== refreshSeq || !curHub || `${curHub.url}\0${curHub.token}` !== hubKey) return
      setPluginsUiState({
        installedPluginIds: data.ui?.installedPluginIds ?? data.plugins.filter((p) => p.installed).map((p) => p.pluginId),
        enabledPluginIds: data.ui?.enabledPluginIds ?? data.plugins.filter((p) => p.enabled).map((p) => p.pluginId),
        disabledPluginIds: data.ui?.disabledPluginIds ?? data.plugins.filter((p) => !p.enabled).map((p) => p.pluginId),
        hubUrl: targetUrl,
        serverManifest: data.ui ?? null,
      })
    } catch {
      // Fail-open on older Core hubs that don't yet expose /api/v1/plugins
    } finally {
      if (inFlightRefresh?.seq === seq) inFlightRefresh = null
    }
  })()
  inFlightRefresh = { hubKey, seq, promise: task }
  return task
}

onPluginMutated(() => {
  void refreshPluginsFromHub({ force: true })
})

export function useUiContributions(): UiContributionSnapshot {
  return useSyncExternalStore(subscribeUiContributions, getUiContributionsSnapshot, getUiContributionsSnapshot)
}

export function usePluginEnabled(pluginId: string): boolean {
  const snap = useUiContributions()
  if (snap.disabledPluginIds.has(pluginId)) return false
  if (snap.enabledPluginIds.has(pluginId)) return true
  if (!snap.loadedFromHub && pluginId.startsWith('anywhere.')) return true
  return false
}

/**
 * Adaptive Today surface predicate (`0.2.0` Phase 4):
 * Returns true if `anywhere.daily` is active OR any enabled plugin contributes `homeWidgets` in the
 * synced plugin UI manifest. When all Today-contributing plugins/widgets are disabled/uninstalled,
 * `#/today` automatically hides from nav/command-palette/mobile tabs and redirects to `#/chat`.
 */
export function hasActiveTodayWidgets(snap: UiContributionSnapshot = getUiContributionsSnapshot()): boolean {
  if (isEnabledInSnapshot('anywhere.daily', snap)) return true
  if (snap.serverManifest?.homeWidgets?.some((w) => isEnabledInSnapshot(w.pluginId, snap))) return true
  return false
}

export function useHasActiveTodayWidgets(): boolean {
  const snap = useUiContributions()
  return hasActiveTodayWidgets(snap)
}

export function usePluginNavItems(placement?: 'primary' | 'secondary' | 'mobile-more'): readonly RegisteredPluginNavItem[] {
  const snap = useUiContributions()
  if (!placement) return snap.pluginNavItems
  return snap.pluginNavItems.filter((n) => n.placement === placement)
}

/**
 * Pure adaptive fallback route resolver (`0.2.0` Phase 4+):
 * Smoothly redirects disabled plugin surfaces (`today`, `calendar`, `docs`, `inbox`, `sources`, `p/:slug/...`) to `'chat'`
 * so disabling/uninstalling plugins never leaves users on empty, broken, or 404 routes.
 */
export function resolveAdaptiveFallbackRoute(
  page: string,
  snap: UiContributionSnapshot = getUiContributionsSnapshot(),
  param?: string,
): 'chat' | null {
  if (page === 'today' && !hasActiveTodayWidgets(snap)) return 'chat'
  if (page === 'calendar' && !isEnabledInSnapshot('anywhere.daily', snap)) return 'chat'
  if (page === 'docs' && !isEnabledInSnapshot('anywhere.docs', snap)) return 'chat'
  if (page === 'inbox' && !isEnabledInSnapshot('anywhere.inbox', snap)) return 'chat'
  if (page === 'sources' && !isEnabledInSnapshot('anywhere.sources', snap)) return 'chat'
  if (page === 'p') {
    if (!param) return 'chat'
    const slug = param.split('/')[0]?.trim()
    if (!slug) return 'chat'
    if (snap.loadedFromHub) {
      const hasMatch = snap.pluginNavItems.some((n) => n.slug === slug || n.pluginId === slug)
      if (!hasMatch) return 'chat'
    }
  }
  return null
}
