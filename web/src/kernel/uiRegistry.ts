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
  type LocalizedText,
  type PluginDraftSessionOptionView,
  type PluginUiManifestSnapshot,
} from '../lib/api/plugins'
import { getHub } from '../lib/api/hub'

export interface InspectorPluginTabContext {
  sessionId?: string
  deviceId?: string
  projectId?: string
  agentId?: string
  cwd?: string
  surface: 'chat' | 'inbox'
  hasProject: boolean
}

export type RegisteredDraftSessionOption = PluginDraftSessionOptionView

export interface RegisteredInspectorTab {
  /** Unique qualified id, e.g. `community.orca-git:worktree-diff` or `demo:notes`. */
  id: string
  pluginId: string
  title: LocalizedText
  icon?: string
  order: number
  keepMounted?: boolean
  when?: {
    surfaces?: Array<'chat' | 'inbox'>
    hasProject?: boolean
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

export interface UiContributionSnapshot {
  loadedFromHub: boolean
  hubUrl: string | null
  enabledPluginIds: ReadonlySet<string>
  disabledPluginIds: ReadonlySet<string>
  inspectorTabs: readonly RegisteredInspectorTab[]
  draftSessionOptions: readonly RegisteredDraftSessionOption[]
  settingsSections: readonly RegisteredSettingsSection[]
  autonomySubCards: readonly RegisteredAutonomySubCard[]
  serverManifest: PluginUiManifestSnapshot | null
}

const DEFAULT_ENABLED_BUILTINS = ['anywhere.reports', 'anywhere.sources'] as const

const inspectorTabMap = new Map<string, RegisteredInspectorTab>()
const draftSessionOptionMap = new Map<string, RegisteredDraftSessionOption>()
const settingsSectionMap = new Map<string, RegisteredSettingsSection>()
const autonomySubCardMap = new Map<string, RegisteredAutonomySubCard>()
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

export function getUiContributionsSnapshot(): UiContributionSnapshot {
  if (cachedSnapshot) return cachedSnapshot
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
  cachedSnapshot = {
    loadedFromHub,
    hubUrl: loadedHubUrl,
    enabledPluginIds: new Set(enabledSet),
    disabledPluginIds: new Set(disabledSet),
    inspectorTabs: tabs,
    draftSessionOptions,
    settingsSections: sections,
    autonomySubCards,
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
  enabledPluginIds: readonly string[]
  disabledPluginIds: readonly string[]
  hubUrl?: string | null
  serverManifest?: PluginUiManifestSnapshot | null
}): void {
  enabledSet = new Set(input.enabledPluginIds)
  disabledSet = new Set(input.disabledPluginIds)
  loadedFromHub = true
  loadedHubUrl = input.hubUrl ?? getHub()?.url ?? null
  serverManifest = input.serverManifest ?? null
  emit()
}

export function resetUiContributionsForTest(): void {
  inspectorTabMap.clear()
  draftSessionOptionMap.clear()
  settingsSectionMap.clear()
  autonomySubCardMap.clear()
  refreshSeq++
  inFlightRefresh = null
  enabledSet = new Set(DEFAULT_ENABLED_BUILTINS)
  disabledSet = new Set()
  loadedFromHub = false
  loadedHubUrl = null
  serverManifest = null
  emit()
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

/** Match a plugin Inspector tab against current surface & project context. */
export function matchesInspectorTabContext(
  tab: RegisteredInspectorTab,
  ctx: { surface: 'chat' | 'inbox'; hasProject: boolean },
): boolean {
  if (!tab.when) return true
  if (tab.when.surfaces && tab.when.surfaces.length > 0 && !tab.when.surfaces.includes(ctx.surface)) {
    return false
  }
  if (tab.when.hasProject === true && !ctx.hasProject) return false
  if (tab.when.hasProject === false && ctx.hasProject) return false
  return true
}

let inFlightRefresh: { hubKey: string; seq: number; promise: Promise<void> } | null = null
let refreshSeq = 0

function resetPluginStateToDefaults(): void {
  enabledSet = new Set(DEFAULT_ENABLED_BUILTINS)
  disabledSet = new Set()
  loadedFromHub = false
  loadedHubUrl = null
  serverManifest = null
  emit()
}

/** Sync plugin enabled/disabled state & UI manifest from Core (`GET /api/v1/plugins`). */
export async function refreshPluginsFromHub(): Promise<void> {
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
  if (inFlightRefresh && inFlightRefresh.hubKey === hubKey) {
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
