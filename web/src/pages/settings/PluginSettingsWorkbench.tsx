/**
 * Unified Level-2 Plugin Drill-Down Detailed Settings Workbench (`web/src/pages/settings/PluginSettingsWorkbench.tsx`).
 *
 * Shared identically across all 3 entry paths:
 *  - Entry A: Settings Level-1 left sidebar (`#/settings/plugin:<id>` / `#/settings/plugin:<id>/<subKey>`) -> `← 返回设置`
 *  - Entry B: Bottom-left Quick Settings Popover tiles (`?from=quick`) -> `← 返回设置`
 *  - Entry C: Plugin Store Detail Page (`#/plugins/:id?tab=config`) -> in-place expansion with `← 返回插件详情` (never jumps to `#/settings`)
 *
 * Eliminates nested double-sidebars completely:
 *  - Official `anywhere.sources` mounts its native rich `.sources-workspace` with the standardized Back bar + Plugin Header Card injected at the top of `.sources-sidebar`.
 *  - Official `anywhere.reports`, `anywhere.docs`, and any plugin declaring `contributes.ui.settingsWorkbench` render a dedicated single 256px sub-navigation sidebar + full-width right detail pane.
 *  - Lightweight plugins with only `settingsSchema` smoothly inherit the same Level-2 frame (`← Back` + Plugin Header Card + General Settings + Data & Uninstall).
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Database,
  Download,
  ExternalLink,
  Plus,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, Overlay, Switch, cx } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { WindowBarContent } from '../../shell/WindowBar'
import { useStore } from '../../lib/store'
import { hubClient, useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import {
  confirmPluginLocalExec,
  disablePlugin,
  enablePlugin,
  exportPluginMigration,
  fetchMarketplaceDiscover,
  fetchPluginPlacement,
  fetchPlugins,
  installMarketplacePlugin,
  resolvePluginText,
  uninstallPlugin,
  updatePluginConfig,
  type InstalledPluginView,
  type LocalizedText,
  type MarketplaceDiscoverItemView,
  type PluginSettingsDynamicListView,
  type PluginSettingsSubPageView,
  type PluginSettingsWorkbenchView,
  type PluginSidecarPlacementView,
} from '../../lib/api/plugins'
import { useUiContributions } from '../../kernel/uiRegistry'
import { errText } from '../../features/live/errors'
import { PluginIcon, PluginIconTile } from '../../features/plugins/PluginIcon'
import { SduiPanel } from '../../features/plugins/sdui/SduiPanel'
import {
  interpolateSduiString,
  isSafeSduiApiPath,
  type SduiFormField,
  type SduiViewSpec,
} from '../../features/plugins/sdui/types'
import { PluginDependencyDialog, type DependencyConflictState } from '../plugins/PluginDependencyDialog'
import { buildOfflineDiscoverItems, resolvePluginPresentation } from './pluginMarketplaceModel'
import { coercePluginSettingsPayload } from './InstalledPluginConfigPanel'
import SourcesPage from '../sources'
import { DailyDigestSettings } from './DailyDigest'
import { DataPrivacy } from './DataPrivacy'
import { Home } from './Home'

export interface ResolvedWorkbenchSubPage {
  id: string
  group?: string
  title: LocalizedText
  subtitle?: LocalizedText
  icon: string
  groupLabel?: LocalizedText
  mode: 'schema-subset' | 'sdui' | 'builtin-view' | 'general' | 'manage'
  schemaKeys?: string[]
  sdui?: SduiViewSpec
  builtinViewKey?: string
}

export interface WorkbenchDynamicListItem {
  id: string
  title: LocalizedText
  subtitle?: LocalizedText
  icon?: string
  status?: string
}

const RESERVED_WORKBENCH_PAGE_IDS: ReadonlySet<string> = new Set(['manage', 'more-preferences'])
const SAFE_DYN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function isReservedWorkbenchPageId(rawId: string): boolean {
  const lower = rawId.trim().toLowerCase()
  return RESERVED_WORKBENCH_PAGE_IDS.has(lower) || lower.startsWith('dyn:') || lower.startsWith('dyn-new:')
}

export function sanitizeWorkbenchDynamicLists(raw: unknown): PluginSettingsDynamicListView[] {
  if (!Array.isArray(raw)) return []
  const out: PluginSettingsDynamicListView[] = []
  const seen = new Set<string>()
  for (const entry of raw.slice(0, 4)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const dl = entry as PluginSettingsDynamicListView
    if (typeof dl.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(dl.id)) continue
    const lowerId = dl.id.toLowerCase()
    if (seen.has(lowerId)) continue
    if (typeof dl.listEndpoint !== 'string' || !isSafeSduiApiPath(dl.listEndpoint)) continue
    if (typeof dl.detailSduiEndpoint !== 'string' || !isSafeSduiApiPath(dl.detailSduiEndpoint)) continue
    if (dl.createAction !== undefined) {
      if (
        !dl.createAction
        || typeof dl.createAction !== 'object'
        || typeof dl.createAction.sduiEndpoint !== 'string'
        || !isSafeSduiApiPath(dl.createAction.sduiEndpoint)
      ) {
        continue
      }
    }
    seen.add(lowerId)
    out.push(dl)
  }
  return out
}

export function normalizeDynamicListItems(raw: unknown): WorkbenchDynamicListItem[] {
  const arr = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
      ? (raw as { items: unknown[] }).items
      : [])
  const out: WorkbenchDynamicListItem[] = []
  const seen = new Set<string>()
  for (const item of arr.slice(0, 100)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : ''
    if (!id || !SAFE_DYN_ID_RE.test(id) || id.includes('..') || seen.has(id)) continue
    seen.add(id)
    const rawTitle = rec['title'] ?? rec['label'] ?? rec['name'] ?? id
    const title: LocalizedText =
      typeof rawTitle === 'string' || (rawTitle && typeof rawTitle === 'object' && !Array.isArray(rawTitle))
        ? (rawTitle as LocalizedText)
        : id
    const rawSub = rec['subtitle'] ?? rec['description']
    const subtitle: LocalizedText | undefined =
      typeof rawSub === 'string' || (rawSub && typeof rawSub === 'object' && !Array.isArray(rawSub))
        ? (rawSub as LocalizedText)
        : undefined
    const icon = typeof rec['icon'] === 'string' && rec['icon'].trim().length <= 48 ? rec['icon'].trim() : undefined
    const status = typeof rec['status'] === 'string' ? rec['status'] : (typeof rec['state'] === 'string' ? rec['state'] : undefined)
    out.push({
      id,
      title,
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(icon ? { icon } : {}),
      ...(status ? { status } : {}),
    })
  }
  return out
}

export type ActiveDynamicListSelection =
  | { kind: 'item'; list: PluginSettingsDynamicListView; itemId: string; subKey: string }
  | { kind: 'create'; list: PluginSettingsDynamicListView; subKey: string }

export function parseDynamicWorkbenchSubKey(
  subKey: string | undefined,
  lists: readonly PluginSettingsDynamicListView[],
): ActiveDynamicListSelection | null {
  if (!subKey || lists.length === 0) return null
  if (subKey.startsWith('dyn-new:')) {
    const listId = subKey.slice('dyn-new:'.length)
    const list = lists.find((l) => l.id === listId && Boolean(l.createAction))
    return list ? { kind: 'create', list, subKey } : null
  }
  if (subKey.startsWith('dyn:')) {
    const rest = subKey.slice('dyn:'.length)
    const sep = rest.indexOf(':')
    if (sep <= 0) return null
    const listId = rest.slice(0, sep)
    const itemId = rest.slice(sep + 1)
    if (!SAFE_DYN_ID_RE.test(itemId) || itemId.includes('..')) return null
    const list = lists.find((l) => l.id === listId)
    return list ? { kind: 'item', list, itemId, subKey } : null
  }
  return null
}

/**
 * Pure sub-page resolver for any plugin's Level-2 Settings Workbench.
 * Respects `manifest.contributes.ui.settingsWorkbench`, gracefully synthesizes rich official defaults
 * in offline/legacy snapshots, blocks reserved-ID hijacking (`manage`, `more-preferences`), and always
 * appends the kernel-owned `manage` (Data & Uninstall) entry.
 */
export function resolvePluginWorkbenchSubPages(opts: {
  pluginId: string
  trustTier: 'official' | 'verified' | 'community_local'
  workbench?: PluginSettingsWorkbenchView | null
  schemaKeys: string[]
  sduiSections?: Array<{ id: string; title?: LocalizedText; sdui: SduiViewSpec }>
}): { isSourcesNative: boolean; defaultPageId: string; pages: ResolvedWorkbenchSubPage[] } {
  const { pluginId, trustTier, workbench, schemaKeys, sduiSections = [] } = opts

  // Official `anywhere.sources` owns a dedicated rich channel-list sidebar integrated directly via SourcesPage.
  if (pluginId === 'anywhere.sources') {
    return { isSourcesNative: true, defaultPageId: 'channels', pages: [] }
  }

  const pages: ResolvedWorkbenchSubPage[] = []
  const seenLower = new Set<string>()
  const push = (p: ResolvedWorkbenchSubPage) => {
    const lower = p.id.toLowerCase()
    if (seenLower.has(lower)) return
    seenLower.add(lower)
    pages.push(p)
  }

  if (workbench && Array.isArray(workbench.pages) && workbench.pages.length > 0) {
    const sorted = [...workbench.pages].sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
    const coveredSchemaKeys = new Set<string>()
    for (const raw of sorted) {
      if (!raw?.id || typeof raw.id !== 'string') continue
      // P1-1 Defense-in-depth: plugins may NEVER shadow reserved kernel IDs (`manage`, `more-preferences`)
      if (isReservedWorkbenchPageId(raw.id) || (raw.mode as string) === 'manage') continue
      // Defense-in-depth on frontend too: non-official plugins can never invoke builtin-view
      if (raw.mode === 'builtin-view' && trustTier !== 'official') continue
      if (raw.mode === 'schema-subset' && Array.isArray(raw.schemaKeys)) {
        for (const k of raw.schemaKeys) coveredSchemaKeys.add(k)
      }
      push({
        id: raw.id,
        ...(raw.group ? { group: raw.group } : {}),
        title: raw.title,
        subtitle: raw.subtitle,
        icon: raw.icon || 'sliders',
        groupLabel: raw.groupLabel,
        mode: raw.mode,
        schemaKeys: raw.schemaKeys,
        sdui: raw.sdui,
        builtinViewKey: raw.builtinViewKey,
      })
    }
    const uncovered = schemaKeys.filter((k) => !coveredSchemaKeys.has(k))
    if (uncovered.length > 0) {
      push({
        id: 'more-preferences',
        title: { zh: '其他偏好设置', en: 'More Preferences' },
        icon: 'sliders',
        mode: 'schema-subset',
        schemaKeys: uncovered,
      })
    }
    // If every declared page was filtered out (e.g. only reserved/invalid pages), fall back to general settings
    if (pages.length === 0) {
      push({
        id: 'general',
        title: { zh: '常规配置', en: 'General Settings' },
        icon: 'sliders',
        mode: 'general',
        schemaKeys,
      })
    }
  } else if (pluginId === 'anywhere.reports') {
    push({
      id: 'schedule',
      title: { zh: '日报排程与执行器', en: 'Daily Schedule & Bot' },
      subtitle: { zh: '设置每日生成时间、时区与简报助手规则', en: 'Configure daily schedule, timezone, and Reporter Bot rules' },
      icon: 'calendar-clock',
      mode: 'builtin-view',
      builtinViewKey: 'reports-schedule',
    })
    push({
      id: 'history',
      title: { zh: '历史简报与轨迹', en: 'Report History & Traces' },
      subtitle: { zh: '查看近期早报、日报、周复盘与交接状态', en: 'Inspect recent morning briefs, daily digests, and handoffs' },
      icon: 'sparkles',
      mode: 'builtin-view',
      builtinViewKey: 'reports-history',
    })
  } else if (pluginId === 'anywhere.docs') {
    push({
      id: 'vault',
      title: { zh: '文档库与保护区', en: 'Vault & Privacy Zones' },
      subtitle: { zh: '管理本地文档副本位置、三区权限与 Obsidian 导入', en: 'Manage Vault mirror location, document zones, and Obsidian import' },
      icon: 'file-text',
      mode: 'builtin-view',
      builtinViewKey: 'docs-vault',
    })
    push({
      id: 'home-layout',
      title: { zh: '首页布局与模板包', en: 'Home Layout & Packs' },
      subtitle: { zh: '定制首页卡片排布、切换启动包与指南恢复', en: 'Customize home cards, starter packs, and guide documents' },
      icon: 'layout-grid',
      mode: 'builtin-view',
      builtinViewKey: 'docs-home',
    })
  } else {
    push({
      id: 'general',
      title: { zh: '常规配置', en: 'General Settings' },
      icon: 'sliders',
      mode: 'general',
      schemaKeys,
    })
  }

  for (const sec of sduiSections) {
    if (!sec?.id || !sec.sdui || isReservedWorkbenchPageId(sec.id) || seenLower.has(sec.id.toLowerCase())) continue
    push({
      id: sec.id,
      title: sec.title ?? sec.id,
      icon: 'sliders',
      mode: 'sdui',
      sdui: sec.sdui,
    })
  }

  push({
    id: 'manage',
    title: { zh: '数据与插件管理', en: 'Data & Plugin' },
    subtitle: { zh: '可移植数据导出、运行态隔离与插件卸载', en: 'Portable data export, runtime status, and uninstall' },
    icon: 'database',
    mode: 'manage',
  })

  const matchedDefaultId = workbench?.defaultPageId
    ? pages.find((p) => p.mode !== 'manage' && p.id.toLowerCase() === workbench.defaultPageId!.toLowerCase())?.id
    : undefined

  const defaultPageId = matchedDefaultId ?? pages[0]?.id ?? 'manage'

  return { isSourcesNative: false, defaultPageId, pages }
}

/** Parse `#/settings/plugin:<pluginId>` or `#/settings/plugin:<pluginId>/<subKey>`. */
export function parsePluginSettingsParam(param?: string): { pluginId: string; subKey?: string } | null {
  if (!param || !param.startsWith('plugin:')) return null
  const rest = param.slice('plugin:'.length)
  if (!rest) return null
  const slashIdx = rest.indexOf('/')
  if (slashIdx < 0) return { pluginId: rest }
  const pluginId = rest.slice(0, slashIdx)
  const subKey = rest.slice(slashIdx + 1)
  if (!pluginId) return null
  return subKey ? { pluginId, subKey } : { pluginId }
}

export interface PluginSettingsWorkbenchProps {
  pluginId: string
  subKey?: string
  go: PageProps['go']
  context: 'settings' | 'store'
  origin?: 'settings' | 'quick' | 'store'
  onBack: () => void
  onSelectSubKey?: (subKey?: string) => void
  onAfterUninstall?: () => void
  onMutated?: () => void
  /** Optional pre-seeded catalog / dynamic list items / SDUI specs (for offline previews & deterministic SSR unit tests). */
  initialCatalog?: MarketplaceDiscoverItemView[]
  initialDynamicListItems?: Record<string, WorkbenchDynamicListItem[]>
  initialDynamicSduiSpecs?: Record<string, { sdui: SduiViewSpec; data?: unknown } | SduiViewSpec>
}

export function PluginSettingsWorkbench({
  pluginId,
  subKey,
  go,
  context,
  origin,
  onBack,
  onSelectSubKey,
  onAfterUninstall,
  onMutated,
  initialCatalog,
  initialDynamicListItems,
  initialDynamicSduiSpecs,
}: PluginSettingsWorkbenchProps) {
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const uiContribs = useUiContributions()

  const [loading, setLoading] = useState(liveOn)
  const [record, setRecord] = useState<InstalledPluginView | null>(null)
  const [catalog, setCatalog] = useState<MarketplaceDiscoverItemView[]>(() =>
    initialCatalog ?? (liveOn ? [] : buildOfflineDiscoverItems(uiContribs.enabledPluginIds)),
  )
  const [placement, setPlacement] = useState<PluginSidecarPlacementView | null>(null)
  const [formValues, setFormValues] = useState<Record<string, unknown>>({})
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [localSubKey, setLocalSubKey] = useState<string | undefined>(subKey)
  const [sourcesManageOpen, setSourcesManageOpen] = useState(subKey === 'manage')
  const [depConflict, setDepConflict] = useState<DependencyConflictState | null>(null)
  const [uninstallOpen, setUninstallOpen] = useState(false)
  const [uninstallMode, setUninstallMode] = useState<'keep_data' | 'purge'>('keep_data')
  const [uninstallPurgeAck, setUninstallPurgeAck] = useState(false)
  const [dynamicListsMap, setDynamicListsMap] = useState<Record<string, WorkbenchDynamicListItem[]>>(
    () => initialDynamicListItems ?? {},
  )
  const [dynamicDetailState, setDynamicDetailState] = useState<{
    endpoint: string
    loading: boolean
    error: string | null
    spec: SduiViewSpec | null
    data?: unknown
  } | null>(null)
  const dynListSeqRef = useRef(0)
  const dynDetailSeqRef = useRef(0)

  useEffect(() => {
    setLocalSubKey(subKey)
    if (pluginId === 'anywhere.sources') {
      setSourcesManageOpen(subKey === 'manage')
    }
  }, [pluginId, subKey])

  const formatErr = useCallback(
    (e: unknown) => (isApiError(e) ? errText(t, e.code, e.details, e.message) : e instanceof Error ? e.message : t('live.err.E_NETWORK')),
    [t],
  )

  const reload = useCallback(async () => {
    if (!liveOn) {
      const offlineItems = initialCatalog ?? buildOfflineDiscoverItems(uiContribs.enabledPluginIds)
      setCatalog(offlineItems)
      setRecord(null)
      setPlacement(null)
      setLoading(false)
      return
    }
    try {
      const [pluginsRes, discRes] = await Promise.all([
        fetchPlugins(),
        fetchMarketplaceDiscover().catch(() => null),
      ])
      const found = pluginsRes?.plugins.find((p) => p.pluginId === pluginId) ?? null
      setRecord(found)
      if (discRes?.items) setCatalog(discRes.items)
      if (found) {
        const schemaProps = found.manifest.settingsSchema?.properties ?? {}
        const init: Record<string, unknown> = {}
        for (const [k, def] of Object.entries(schemaProps)) {
          init[k] = found.config[k] !== undefined ? found.config[k] : (def.default ?? (def.type === 'boolean' ? false : ''))
        }
        setFormValues(init)
        setDirty(false)
        if (found.runtimeKind === 'out-of-proc-sidecar' && found.installed) {
          const pl = await fetchPluginPlacement(pluginId).catch(() => null)
          setPlacement(pl?.placement ?? null)
        } else {
          setPlacement(null)
        }
      }
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setLoading(false)
    }
  }, [liveOn, pluginId, initialCatalog, uiContribs.enabledPluginIds, toast, formatErr])

  useEffect(() => {
    setLoading(liveOn)
    setUninstallOpen(false)
    setUninstallPurgeAck(false)
    setDepConflict(null)
    void reload()
  }, [liveOn, pluginId, reload])

  useEffect(() => {
    if (!liveOn) return
    return clientStream().subscribePlugins(() => {
      void reload()
    })
  }, [liveOn, reload])

  const catalogItem = useMemo<MarketplaceDiscoverItemView | null>(() => {
    const fromCat = catalog.find((c) => c.id === pluginId)
    if (fromCat) return fromCat
    if (!record) return null
    return {
      id: record.pluginId,
      slug: record.slug,
      displayName: record.manifest.displayName,
      description: record.manifest.description,
      version: record.version,
      latestVersion: record.version,
      trustTier: record.trustTier,
      capabilityTier: 'low_risk_auto_index',
      category: 'agent',
      tags: [],
      origin: record.builtin ? 'builtin' : 'sideloaded',
      sourceId: null,
      repo: null,
      homepage: null,
      installed: record.installed,
      enabled: record.enabled,
      dataState: record.dataState,
      installedVersion: record.version,
      updateAvailable: false,
      sideloaded: false,
      reviewed: record.trustTier === 'official',
      compatibleWithHost: true,
      revocation: null,
      provenance: null,
      manifest: record.manifest as unknown as Record<string, unknown>,
    }
  }, [catalog, pluginId, record])

  const topContributes = useMemo(() => {
    const raw = (record?.manifest.contributes ?? catalogItem?.manifest?.['contributes'] ?? {}) as Record<string, unknown>
    return raw && typeof raw === 'object' ? raw : {}
  }, [record, catalogItem])

  const topDeclaredWorkbench = useMemo(() => {
    const uiObj = (topContributes['ui'] && typeof topContributes['ui'] === 'object' ? topContributes['ui'] : {}) as Record<string, unknown>
    return uiObj['settingsWorkbench'] && typeof uiObj['settingsWorkbench'] === 'object'
      ? (uiObj['settingsWorkbench'] as PluginSettingsWorkbenchView)
      : null
  }, [topContributes])

  const validDynamicLists = useMemo(
    () => sanitizeWorkbenchDynamicLists(topDeclaredWorkbench?.dynamicLists),
    [topDeclaredWorkbench],
  )

  const isInstalledTop = record ? record.installed : Boolean(catalogItem?.installed)
  const isEnabledTop = record ? record.enabled : Boolean(catalogItem?.enabled)

  const loadDynamicLists = useCallback(async () => {
    if (initialDynamicListItems) {
      setDynamicListsMap(initialDynamicListItems)
      if (!liveOn) return
    }
    if (!liveOn || !isInstalledTop || !isEnabledTop || validDynamicLists.length === 0) {
      if (!initialDynamicListItems) setDynamicListsMap({})
      return
    }
    const seq = ++dynListSeqRef.current
    const entries = await Promise.all(
      validDynamicLists.map(async (dl) => {
        const ep = dl.listEndpoint.replace(/^\/+/, '')
        if (!isSafeSduiApiPath(ep)) return [dl.id, [] as WorkbenchDynamicListItem[]] as const
        try {
          const raw = await hubClient.get<unknown>(`/api/v1/plugins/${encodeURIComponent(pluginId)}/api/${ep}`)
          return [dl.id, normalizeDynamicListItems(raw)] as const
        } catch {
          return [dl.id, initialDynamicListItems?.[dl.id] ?? ([] as WorkbenchDynamicListItem[])] as const
        }
      }),
    )
    if (seq !== dynListSeqRef.current) return
    setDynamicListsMap(Object.fromEntries(entries))
  }, [initialDynamicListItems, liveOn, isInstalledTop, isEnabledTop, validDynamicLists, pluginId])

  useEffect(() => {
    void loadDynamicLists()
  }, [loadDynamicLists])

  const activeDynamicSelection = useMemo(
    () => parseDynamicWorkbenchSubKey(localSubKey, validDynamicLists),
    [localSubKey, validDynamicLists],
  )

  const activeDynamicEndpoint = useMemo<string | null>(() => {
    if (!activeDynamicSelection) return null
    const rawEp = activeDynamicSelection.kind === 'create'
      ? (activeDynamicSelection.list.createAction?.sduiEndpoint ?? '')
      : interpolateSduiString(activeDynamicSelection.list.detailSduiEndpoint, {}, { id: activeDynamicSelection.itemId })
    const clean = rawEp.trim().replace(/^\/+/, '')
    return isSafeSduiApiPath(clean) ? clean : null
  }, [activeDynamicSelection])

  const extractDynamicSduiPayload = useCallback((raw: unknown): { spec: SduiViewSpec | null; data?: unknown } => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { spec: null }
    const obj = raw as Record<string, unknown>
    if (obj['schemaVersion'] === 'sdui/1' && obj['root'] && typeof obj['root'] === 'object') {
      return { spec: obj as unknown as SduiViewSpec }
    }
    if (obj['sdui'] && typeof obj['sdui'] === 'object') {
      const inner = obj['sdui'] as Record<string, unknown>
      if (inner['schemaVersion'] === 'sdui/1' && inner['root'] && typeof inner['root'] === 'object') {
        return { spec: inner as unknown as SduiViewSpec, data: obj['data'] }
      }
    }
    return { spec: null }
  }, [])

  const seededDynamicDetail = useMemo(() => {
    if (!activeDynamicEndpoint || !initialDynamicSduiSpecs) return null
    const seeded = initialDynamicSduiSpecs[activeDynamicEndpoint]
    if (!seeded) return null
    const parsed = extractDynamicSduiPayload(seeded)
    return parsed.spec ? { endpoint: activeDynamicEndpoint, loading: false, error: null, spec: parsed.spec, data: parsed.data } : null
  }, [activeDynamicEndpoint, initialDynamicSduiSpecs, extractDynamicSduiPayload])

  useEffect(() => {
    if (!activeDynamicEndpoint || seededDynamicDetail || !liveOn || !isEnabledTop) {
      setDynamicDetailState(null)
      return
    }
    const seq = ++dynDetailSeqRef.current
    setDynamicDetailState({ endpoint: activeDynamicEndpoint, loading: true, error: null, spec: null })
    void hubClient
      .get<unknown>(`/api/v1/plugins/${encodeURIComponent(pluginId)}/api/${activeDynamicEndpoint}`)
      .then((raw) => {
        if (seq !== dynDetailSeqRef.current) return
        const parsed = extractDynamicSduiPayload(raw)
        if (!parsed.spec) {
          setDynamicDetailState({
            endpoint: activeDynamicEndpoint,
            loading: false,
            error: lang === 'zh' ? '插件未返回有效的 SDUI 视图' : 'Plugin returned invalid SDUI view',
            spec: null,
          })
          return
        }
        setDynamicDetailState({
          endpoint: activeDynamicEndpoint,
          loading: false,
          error: null,
          spec: parsed.spec,
          data: parsed.data,
        })
      })
      .catch((err) => {
        if (seq !== dynDetailSeqRef.current) return
        setDynamicDetailState({
          endpoint: activeDynamicEndpoint,
          loading: false,
          error: formatErr(err),
          spec: null,
        })
      })
  }, [activeDynamicEndpoint, seededDynamicDetail, liveOn, isEnabledTop, pluginId, extractDynamicSduiPayload, lang, formatErr])

  const backLabel = context === 'store'
    ? t('plugins.workbench.backToDetail')
    : t('plugins.workbench.backToSettings')
  const originTag = context === 'store'
    ? t('plugins.workbench.originStore')
    : origin === 'quick'
      ? t('plugins.workbench.originQuick')
      : t('plugins.workbench.originWorkbench')

  const renderBackBar = () => (
    <div className="psw-back-bar">
      <button
        type="button"
        className="psw-back-btn"
        data-testid="psw-back-btn"
        onClick={onBack}
      >
        <ArrowLeft size={15} strokeWidth={1.9} aria-hidden />
        <span>{backLabel}</span>
      </button>
      <span className="psw-origin-tag">{originTag}</span>
    </div>
  )

  if (loading && !catalogItem) {
    return (
      <div className="psw-shell" data-testid="ipc-loading">
        <aside className="psw-sidebar">{renderBackBar()}</aside>
        <section className="psw-pane">
          <div className="psw-pane-inner">
            <div className="pm-section-card">
              <p className="pm-muted">{t('common.loading')}</p>
            </div>
          </div>
        </section>
      </div>
    )
  }

  if (!catalogItem) {
    return (
      <div className="psw-shell" data-testid="ipc-not-found">
        <aside className="psw-sidebar">{renderBackBar()}</aside>
        <section className="psw-pane">
          <div className="psw-pane-inner">
            <div className="pm-section-card">
              <h4>{t('plugins.config.notFoundTitle')}</h4>
              <p className="pm-muted">{t('plugins.config.notFoundBody', { pluginId })}</p>
              <div>
                <Button size="sm" variant="primary" onClick={() => go('plugins')}>
                  {t('plugins.config.openStore')}
                </Button>
              </div>
            </div>
          </div>
        </section>
      </div>
    )
  }

  const pres = resolvePluginPresentation(catalogItem)
  const displayName = resolvePluginText(catalogItem.displayName, lang) || pluginId
  const isInstalled = record ? record.installed : catalogItem.installed
  const isEnabled = record ? record.enabled : catalogItem.enabled
  const phoneTitleBar = bp === 'phone' && context === 'settings' ? (
    <WindowBarContent slot="title">
      <h2 className="strip-title clamp-1" data-testid="psw-phone-title">{displayName}</h2>
    </WindowBarContent>
  ) : null

  if (!isInstalled) {
    return (
      <div className="psw-shell" data-testid="ipc-not-installed">
        {phoneTitleBar}
        <aside className="psw-sidebar">{renderBackBar()}</aside>
        <section className="psw-pane">
          <div className="psw-pane-inner">
            <div className="pm-section-card">
              <div className="ipc-header-main">
                <PluginIconTile name={pres.icon} accent={pres.accentColor} size="md" />
                <div className="ipc-header-copy">
                  <strong>{displayName}</strong>
                  <p className="pm-muted">{t('plugins.config.notInstalledBody', { name: displayName })}</p>
                </div>
              </div>
              {context !== 'store' && (
                <div>
                  <Button size="sm" variant="primary" onClick={() => go('plugins', pluginId)}>
                    {t('plugins.config.viewInStore')}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    )
  }

  const schemaProps = (record?.manifest.settingsSchema?.properties ?? (catalogItem.manifest?.['settingsSchema'] as { properties?: Record<string, SduiFormField> } | undefined)?.properties ?? {}) as Record<string, SduiFormField>
  const allSchemaKeys = Object.keys(schemaProps).sort((a, b) => a.localeCompare(b))
  const contributes = (record?.manifest.contributes ?? catalogItem.manifest?.['contributes'] ?? {}) as Record<string, unknown>
  const ui = (contributes['ui'] && typeof contributes['ui'] === 'object' ? contributes['ui'] : {}) as Record<string, unknown>
  const quickSettings = Array.isArray(ui['quickSettings'])
    ? (ui['quickSettings'] as Array<{ id?: string; title?: unknown }>)
    : []
  const declaredWorkbench = (ui['settingsWorkbench'] && typeof ui['settingsWorkbench'] === 'object'
    ? (ui['settingsWorkbench'] as PluginSettingsWorkbenchView)
    : null)

  const sduiSettingsSections: Array<{ id: string; title?: LocalizedText; sdui: SduiViewSpec }> = (() => {
    const out: Array<{ id: string; title?: LocalizedText; sdui: SduiViewSpec }> = []
    const seen = new Set<string>()
    const manifestSecs = Array.isArray(ui['settingsSections'])
      ? (ui['settingsSections'] as Array<{ id?: string; title?: LocalizedText; sdui?: SduiViewSpec }>)
      : []
    for (const sec of manifestSecs) {
      if (sec?.id && sec.sdui && !seen.has(sec.id)) {
        seen.add(sec.id)
        out.push({ id: sec.id, title: sec.title, sdui: sec.sdui })
      }
    }
    for (const sec of uiContribs.serverManifest?.settingsSections ?? []) {
      if (sec.pluginId === pluginId && sec.id && sec.sdui && !seen.has(sec.id)) {
        seen.add(sec.id)
        out.push({ id: sec.id, title: sec.title, sdui: sec.sdui })
      }
    }
    return out
  })()

  const resolvedWb = resolvePluginWorkbenchSubPages({
    pluginId,
    trustTier: catalogItem.trustTier,
    workbench: declaredWorkbench,
    schemaKeys: allSchemaKeys,
    sduiSections: sduiSettingsSections,
  })

  const activeSubId = resolvedWb.pages.some((p) => p.id === localSubKey)
    ? localSubKey!
    : resolvedWb.defaultPageId
  const activePage = resolvedWb.pages.find((p) => p.id === activeSubId) ?? resolvedWb.pages[0]

  const selectSub = (nextSub: string) => {
    setLocalSubKey(nextSub)
    onSelectSubKey?.(nextSub)
  }

  const handleToggle = async (
    next: boolean,
    opts?: { cascade?: boolean; enableDependencies?: boolean },
  ) => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      if (next) {
        await enablePlugin(pluginId, opts?.enableDependencies ? { enableDependencies: true } : undefined)
        toast(t('plugins.market.toast.enabled', { pluginId }), { tone: 'ok' })
      } else {
        await disablePlugin(pluginId, { cascade: opts?.cascade })
        toast(t('plugins.market.toast.disabled', { pluginId }), { tone: 'ok' })
      }
      setDepConflict(null)
      await reload()
      onMutated?.()
    } catch (e) {
      if (isApiError(e) && e.code === 'E_CONFLICT') {
        const det = e.details as {
          reason?: string
          dependents?: unknown
          missingDependencies?: unknown
          uninstalledDependencies?: unknown
        } | undefined
        if (!next && !opts?.cascade && Array.isArray(det?.dependents) && det.dependents.length > 0) {
          setDepConflict({
            action: 'disable',
            target: catalogItem,
            dependentIds: det.dependents.filter((x): x is string => typeof x === 'string'),
          })
          return
        }
        if (next && !opts?.enableDependencies && det?.reason === 'missing_required_dependencies' && Array.isArray(det.missingDependencies) && det.missingDependencies.length > 0) {
          setDepConflict({
            action: 'enable',
            target: catalogItem,
            dependentIds: det.missingDependencies.filter((x): x is string => typeof x === 'string'),
            hasUninstalled: Array.isArray(det.uninstalledDependencies) && det.uninstalledDependencies.length > 0,
          })
          return
        }
      }
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const handleSaveConfig = async (nextValues?: Record<string, unknown>) => {
    if (!liveOn || busy) return
    const candidate = nextValues ?? formValues
    const coerced = coercePluginSettingsPayload(candidate, schemaProps)
    if (!coerced.ok) {
      const f = schemaProps[coerced.field]
      const fieldLabel = f ? (resolvePluginText(f.title, lang) || coerced.field) : coerced.field
      toast(t('plugins.config.invalidField', { field: fieldLabel }), { tone: 'danger' })
      return
    }
    setBusy(true)
    try {
      await updatePluginConfig(pluginId, coerced.payload)
      setDirty(false)
      toast(t('plugins.config.savedToast'), { tone: 'ok' })
      await reload()
      onMutated?.()
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const handleConfirmLocalExec = async () => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      await confirmPluginLocalExec(pluginId)
      toast(t('plugins.config.localExecConfirmed'), { tone: 'ok' })
      await reload()
      onMutated?.()
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const handleExport = async () => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      const res = await exportPluginMigration(pluginId, { includeSensitive: false })
      const blob = new Blob([JSON.stringify(res.bundle, null, 2) + '\n'], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${pluginId.replace(/[^A-Za-z0-9._-]/g, '_')}-migration.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast(t('plugins.market.toast.migrationExported', { pluginId }), { tone: 'ok' })
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const executeUninstall = async (mode: 'keep_data' | 'purge', cascade = false) => {
    if (!liveOn || busy) return
    setBusy(true)
    try {
      await uninstallPlugin(pluginId, mode, undefined, { slug: catalogItem.slug, cascade })
      toast(
        t(mode === 'purge' ? 'plugins.market.toast.uninstalledPurge' : 'plugins.market.toast.uninstalledKeep', {
          pluginId,
        }),
        { tone: 'ok' },
      )
      setUninstallOpen(false)
      setUninstallPurgeAck(false)
      setDepConflict(null)
      onMutated?.()
      if (onAfterUninstall) {
        onAfterUninstall()
      } else if (context === 'settings') {
        go('settings', 'plugins-overview')
      }
    } catch (e) {
      if (!cascade && isApiError(e) && e.code === 'E_CONFLICT') {
        const det = e.details as { dependents?: unknown } | undefined
        if (Array.isArray(det?.dependents) && det.dependents.length > 0) {
          setUninstallOpen(false)
          setUninstallPurgeAck(false)
          setDepConflict({
            action: 'uninstall',
            mode,
            target: catalogItem,
            dependentIds: det.dependents.filter((x): x is string => typeof x === 'string'),
          })
          return
        }
      }
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const awaitingLocalExec = Boolean(
    placement && (placement.meta?.['awaitingLocalExecConfirmation'] === true || !placement.localExecConfirmedAt),
  )

  const sidebarHeaderCard = (
    <div className="psw-plugin-card" data-testid="psw-plugin-header">
      <PluginIconTile name={pres.icon} accent={pres.accentColor} size="sm" />
      <div className="psw-plugin-copy">
        <strong className="clamp-1" title={displayName}>{displayName}</strong>
        <small className="clamp-1">
          v{catalogItem.installedVersion ?? catalogItem.version} · {t(`plugins.tier.${catalogItem.trustTier}`)}
        </small>
      </div>
      <Switch
        checked={isEnabled}
        disabled={!liveOn || busy}
        onChange={(next) => void handleToggle(next)}
        label={t(isEnabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
      />
    </div>
  )

  const renderSchemaFields = (keys: string[]) => {
    const entries = keys
      .filter((k) => Object.prototype.hasOwnProperty.call(schemaProps, k))
      .map((k) => [k, schemaProps[k]!] as const)
    if (entries.length === 0) return null
    return (
      <section className="ipc-schema-card" data-testid="ipc-schema-form">
        <h3>{t('plugins.config.preferencesTitle')}</h3>
        <div>
          {entries.map(([key, field]) => {
            const val = formValues[key]
            const label = resolvePluginText(field.title, lang) || key
            const desc = field.description ? resolvePluginText(field.description, lang) : ''
            const isToggle = field.type === 'boolean' || field.uiWidget === 'toggle'
            const isSelect = field.uiWidget === 'select' || (Array.isArray(field.enum) && field.enum.length > 0)
            const isNumber = field.type === 'number' || field.type === 'integer'

            return (
              <div key={key} className="ipc-field-row" data-testid={`ipc-field-${key}`}>
                <div className="ipc-field-copy">
                  <strong>{label}</strong>
                  {desc && <span className="pm-muted">{desc}</span>}
                </div>
                <div className="ipc-field-control">
                  {isToggle ? (
                    <Switch
                      checked={Boolean(val)}
                      disabled={!liveOn || busy}
                      onChange={(checked) => {
                        const next = { ...formValues, [key]: checked }
                        setFormValues(next)
                        void handleSaveConfig(next)
                      }}
                      label={label}
                    />
                  ) : isSelect ? (
                    <select
                      className="pm-select"
                      disabled={!liveOn || busy}
                      value={String(val ?? field.default ?? '')}
                      onChange={(e) => {
                        const matched = (field.enum ?? []).find((opt) => String(opt) === e.target.value)
                        const next = { ...formValues, [key]: matched !== undefined ? matched : e.target.value }
                        setFormValues(next)
                        void handleSaveConfig(next)
                      }}
                    >
                      {(field.enum ?? []).map((opt) => (
                        <option key={String(opt)} value={String(opt)}>
                          {String(opt)}
                        </option>
                      ))}
                    </select>
                  ) : isNumber ? (
                    <input
                      type="number"
                      className="pm-search"
                      step={field.type === 'integer' ? 1 : 'any'}
                      min={field.min ?? field.minimum}
                      max={field.max ?? field.maximum}
                      disabled={!liveOn || busy}
                      value={val === undefined || val === null ? '' : String(val)}
                      onChange={(e) => {
                        setFormValues((prev) => ({ ...prev, [key]: e.target.value }))
                        setDirty(true)
                      }}
                    />
                  ) : (
                    <input
                      type={field.secret || field.uiWidget === 'password' ? 'password' : 'text'}
                      className="pm-search"
                      disabled={!liveOn || busy}
                      value={String(val ?? '')}
                      onChange={(e) => {
                        setFormValues((prev) => ({ ...prev, [key]: e.target.value }))
                        setDirty(true)
                      }}
                    />
                  )}
                </div>
              </div>
            )
          })}
        </div>
        {dirty && (
          <div>
            <Button size="sm" variant="primary" disabled={!liveOn || busy} onClick={() => void handleSaveConfig()}>
              {t('plugins.config.saveBtn')}
            </Button>
          </div>
        )}
      </section>
    )
  }

  const renderSidecarCard = () => {
    if (record?.runtimeKind !== 'out-of-proc-sidecar') return null
    return (
      <section className="ipc-schema-card" data-testid="ipc-sidecar-card">
        <div className="pm-card-head">
          <div className="ps-card-block-head">
            <Server size={15} aria-hidden />
            <h3>{t('plugins.config.sidecarTitle')}</h3>
          </div>
          <span className={`pm-badge ${awaitingLocalExec ? 'pm-badge--warn' : 'pm-badge--ok'}`}>
            {awaitingLocalExec ? t('plugins.config.sidecarPending') : t('plugins.config.sidecarReady')}
          </span>
        </div>
        {awaitingLocalExec ? (
          <div className="pm-alert pm-alert--warn">
            <AlertTriangle size={15} aria-hidden />
            <div className="grow">
              <strong>{t('plugins.config.localExecTitle')}</strong>
              <p className="pm-muted">{t('plugins.config.localExecDesc')}</p>
            </div>
            <Button size="sm" variant="primary" disabled={!liveOn || busy} onClick={() => void handleConfirmLocalExec()}>
              {t('plugins.config.confirmLocalExec')}
            </Button>
          </div>
        ) : (
          <p className="pm-muted">
            <ShieldCheck size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 5 }} aria-hidden />
            {t('plugins.config.sidecarSummary', {
              mode: placement?.placementMode ?? 'server-unit',
            })}
          </p>
        )}
      </section>
    )
  }

  const renderDisabledNotice = () => (
    <div className="pm-section-card" data-testid="ipc-disabled-notice">
      <h4>{t('plugins.disabled.sectionTitle')}</h4>
      <p className="pm-muted">{t('plugins.disabled.sectionBody', { plugin: displayName })}</p>
      <div>
        <Button size="sm" variant="primary" disabled={!liveOn || busy} onClick={() => void handleToggle(true)}>
          {t('plugins.market.action.enable')}
        </Button>
      </div>
    </div>
  )

  const renderManagePane = () => (
    <div className="ipc-root" data-testid="psw-manage-pane">
      <header className="psw-pane-head">
        <h2>{t('plugins.config.dataManageTitle')}</h2>
        <p className="muted">{t('plugins.config.dataManageSub')}</p>
      </header>
      {quickSettings.length > 0 && isEnabled && (
        <div className="ipc-qs-banner">
          <SlidersHorizontal size={15} style={{ color: pres.accentColor }} aria-hidden />
          <span>
            {t('plugins.config.quickSettingActive', {
              title: resolvePluginText(quickSettings[0]?.title, lang),
            })}
          </span>
        </div>
      )}
      {renderSidecarCard()}
      <section className="ipc-danger-bar">
        <div>
          <strong style={{ fontSize: 13 }}>{displayName}</strong>
          <p className="pm-muted"><code>{pluginId}</code> · v{catalogItem.installedVersion ?? catalogItem.version}</p>
        </div>
        <div className="pm-toolbar">
          {context === 'settings' && (
            <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => go('plugins', pluginId)}>
              {t('plugins.config.viewInStore')}
            </Button>
          )}
          <Button size="sm" variant="secondary" icon={Download} disabled={!liveOn || busy} onClick={() => void handleExport()}>
            {t('plugins.market.action.exportMigration')}
          </Button>
          <Button
            size="sm"
            variant="danger"
            icon={Trash2}
            data-testid={`ipc-uninstall-btn-${pluginId}`}
            disabled={!liveOn || busy}
            onClick={() => {
              setUninstallMode(catalogItem.revocation?.severity === 'critical_malware' ? 'purge' : 'keep_data')
              setUninstallPurgeAck(false)
              setUninstallOpen(true)
            }}
          >
            {t('plugins.market.action.uninstall')}
          </Button>
        </div>
      </section>
    </div>
  )

  const renderModals = () => (
    <>
      <Overlay
        open={uninstallOpen}
        onClose={busy ? () => {} : () => { setUninstallOpen(false); setUninstallPurgeAck(false) }}
        title={t('plugins.market.uninstallTitle', { name: displayName })}
        ariaLabel={t('plugins.market.uninstallTitle', { name: displayName })}
      >
        <div className="pm-modal-sheet" data-testid="ipc-uninstall-modal">
          <div className="pm-modal-head">
            <code>{pluginId}</code>
          </div>
          <div className="pm-modal-body">
            <label className={`pm-radio-card ${uninstallMode === 'keep_data' ? 'is-selected' : ''}`}>
              <input
                type="radio"
                name={`ipc-uninstall-mode-${pluginId}`}
                disabled={busy}
                checked={uninstallMode === 'keep_data'}
                onChange={() => {
                  setUninstallMode('keep_data')
                  setUninstallPurgeAck(false)
                }}
              />
              <div>
                <strong>{t('plugins.market.uninstallKeepTitle')}</strong>
                <p className="pm-muted">{t('plugins.market.uninstallKeepDesc')}</p>
              </div>
            </label>
            <label className={`pm-radio-card is-danger ${uninstallMode === 'purge' ? 'is-selected' : ''}`}>
              <input
                type="radio"
                name={`ipc-uninstall-mode-${pluginId}`}
                disabled={busy}
                checked={uninstallMode === 'purge'}
                onChange={() => setUninstallMode('purge')}
              />
              <div>
                <strong>{t('plugins.market.uninstallPurgeTitle')}</strong>
                <p className="pm-muted">{t('plugins.market.uninstallPurgeDesc')}</p>
              </div>
            </label>
            {uninstallMode === 'purge' && (
              <label className="pm-risk-check">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={uninstallPurgeAck}
                  onChange={(e) => setUninstallPurgeAck(e.target.checked)}
                />
                <span>{t('plugins.market.uninstallPurgeAck', { pluginId })}</span>
              </label>
            )}
          </div>
          <footer className="pm-modal-foot">
            <Button variant="ghost" disabled={busy} onClick={() => { setUninstallOpen(false); setUninstallPurgeAck(false) }}>
              {t('plugins.market.cancel')}
            </Button>
            <Button
              variant={uninstallMode === 'purge' ? 'danger' : 'primary'}
              data-testid="ipc-uninstall-confirm-btn"
              disabled={busy || (uninstallMode === 'purge' && !uninstallPurgeAck)}
              onClick={() => void executeUninstall(uninstallMode, false)}
            >
              {t('plugins.market.uninstallConfirm')}
            </Button>
          </footer>
        </div>
      </Overlay>

      <PluginDependencyDialog
        conflict={depConflict}
        catalog={catalog}
        busy={busy}
        onCancel={() => setDepConflict(null)}
        onConfirmCascade={(c) => {
          if (c.action === 'disable') {
            void handleToggle(false, { cascade: true })
          } else if (c.action === 'enable') {
            if (c.hasUninstalled) {
              setDepConflict(null)
              void installMarketplacePlugin({
                pluginId,
                installDependencies: true,
                confirmRisk: false,
              }).then(async () => {
                await reload()
                onMutated?.()
              }).catch((e) => toast(formatErr(e), { tone: 'danger' }))
            } else {
              void handleToggle(true, { enableDependencies: true })
            }
          } else {
            void executeUninstall(c.mode ?? 'keep_data', true)
          }
        }}
      />
    </>
  )

  // ── Tier 3 Native Sources Workbench (Zero Double-Sidebar: 1:1 Rich Sources.tsx!) ───────────
  if (resolvedWb.isSourcesNative) {
    const sourcesSidebarTop = (
      <div className="psw-sources-top">
        {renderBackBar()}
        {sidebarHeaderCard}
      </div>
    )
    const sourcesSidebarFooter = (
      <div className="psw-sources-footer">
        <button
          type="button"
          className={cx('psw-sub-item', sourcesManageOpen && 'is-active')}
          data-testid="psw-subnav-manage"
          onClick={() => {
            setSourcesManageOpen(true)
            onSelectSubKey?.('manage')
          }}
        >
          <Database size={15} strokeWidth={1.85} aria-hidden />
          <span className="grow clamp-1">{t('plugins.workbench.manageData')}</span>
        </button>
      </div>
    )
    const overridePane = !isEnabled
      ? renderDisabledNotice()
      : sourcesManageOpen
        ? renderManagePane()
        : undefined
    const sourceChannelParam = subKey && subKey !== 'manage' && subKey !== 'channels' ? subKey : undefined

    return (
      <div className="psw-sources-host" data-testid={`ipc-panel-${pluginId}`}>
        {phoneTitleBar}
        <SourcesPage
          param={sourceChannelParam}
          go={go}
          workbench={{
            sidebarTop: sourcesSidebarTop,
            sidebarFooter: sourcesSidebarFooter,
            overridePane,
            onClearOverride: () => setSourcesManageOpen(false),
            onSelectSource: (sourceId) => {
              setSourcesManageOpen(false)
              onSelectSubKey?.(sourceId)
            },
            onBack,
          }}
        />
        {renderModals()}
      </div>
    )
  }

  // ── Standard Level-2 Plugin Drill-Down Workbench (Reports / Docs / Literature / Orca Git / Schema) ──
  const renderSubPageBody = (page: ResolvedWorkbenchSubPage): ReactNode => {
    if (page.mode === 'manage') return renderManagePane()
    if (!isEnabled) return renderDisabledNotice()

    const title = resolvePluginText(page.title, lang) || page.id
    const subtitle = page.subtitle ? resolvePluginText(page.subtitle, lang) : resolvePluginText(pres.tagline, lang)

    const head = (
      <header className="psw-pane-head">
        <h2>{title}</h2>
        {subtitle && <p className="muted">{subtitle}</p>}
      </header>
    )

    if (page.mode === 'builtin-view') {
      if (page.builtinViewKey === 'reports-schedule') {
        return (
          <div className="ipc-root">
            {head}
            {quickSettings.length > 0 && (
              <div className="ipc-qs-banner">
                <SlidersHorizontal size={15} style={{ color: pres.accentColor }} aria-hidden />
                <span>{t('plugins.config.quickSettingActive', { title: resolvePluginText(quickSettings[0]?.title, lang) })}</span>
              </div>
            )}
            <DailyDigestSettings go={go} section="schedule" />
          </div>
        )
      }
      if (page.builtinViewKey === 'reports-history') {
        return (
          <div className="ipc-root">
            {head}
            <DailyDigestSettings go={go} section="history" />
          </div>
        )
      }
      if (page.builtinViewKey === 'docs-vault') {
        return (
          <div className="ipc-root">
            {head}
            <DataPrivacy scope="vault" />
          </div>
        )
      }
      if (page.builtinViewKey === 'docs-home') {
        return (
          <div className="ipc-root">
            {head}
            <Home go={go} />
          </div>
        )
      }
    }

    if (page.mode === 'sdui' && page.sdui) {
      return (
        <div className="ipc-root" data-testid={`ipc-sdui-section-${page.id}`}>
          {head}
          <section className="ipc-schema-card">
            <SduiPanel pluginId={pluginId} spec={page.sdui} trustTier={catalogItem.trustTier} />
          </section>
        </div>
      )
    }

    if (page.mode === 'schema-subset') {
      return (
        <div className="ipc-root">
          {head}
          {awaitingLocalExec && renderSidecarCard()}
          {renderSchemaFields(page.schemaKeys ?? [])}
        </div>
      )
    }

    // `general` fallback for lightweight plugins (anywhere.daily, anywhere.inbox, simple schema plugins)
    return (
      <div className="ipc-root">
        {head}
        {awaitingLocalExec && renderSidecarCard()}
        {quickSettings.length > 0 && (
          <div className="ipc-qs-banner">
            <SlidersHorizontal size={15} style={{ color: pres.accentColor }} aria-hidden />
            <span>{t('plugins.config.quickSettingActive', { title: resolvePluginText(quickSettings[0]?.title, lang) })}</span>
          </div>
        )}
        {pluginId === 'anywhere.daily' && (
          <section className="ipc-schema-card">
            <h3>{t('plugins.config.shortcutsTitle')}</h3>
            <p className="pm-muted">{t('plugins.config.dailyHint')}</p>
            <div className="pm-toolbar">
              <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('today')}>
                {t('nav.today')}
              </Button>
              <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('calendar')}>
                {t('nav.calendar')}
              </Button>
              {context === 'settings' && (
                <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('settings', 'notifications')}>
                  {t('settings.sec.notifications')}
                </Button>
              )}
            </div>
          </section>
        )}
        {pluginId === 'anywhere.inbox' && (
          <section className="ipc-schema-card">
            <h3>{t('plugins.config.shortcutsTitle')}</h3>
            <p className="pm-muted">{t('plugins.config.inboxHint')}</p>
            <div className="pm-toolbar">
              <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('inbox')}>
                {t('nav.inbox')}
              </Button>
              {context === 'settings' && (
                <Button size="sm" variant="secondary" icon={ArrowUpRight} onClick={() => go('settings', 'autonomy')}>
                  {t('settings.sec.autonomy')}
                </Button>
              )}
            </div>
          </section>
        )}
        {renderSchemaFields(allSchemaKeys)}
      </div>
    )
  }

  const renderDynamicSelectionBody = (sel: ActiveDynamicListSelection): ReactNode => {
    if (!isEnabled) return renderDisabledNotice()
    const items = dynamicListsMap[sel.list.id] ?? []
    const matchedItem = sel.kind === 'item' ? items.find((it) => it.id === sel.itemId) : undefined
    const title = sel.kind === 'create'
      ? (resolvePluginText(sel.list.createAction?.label, lang) || resolvePluginText(sel.list.sectionLabel, lang))
      : (resolvePluginText(matchedItem?.title, lang) || sel.itemId)
    const subtitle = sel.kind === 'item' && matchedItem?.subtitle
      ? resolvePluginText(matchedItem.subtitle, lang)
      : resolvePluginText(sel.list.sectionLabel, lang)
    const effDetail = seededDynamicDetail ?? (dynamicDetailState?.endpoint === activeDynamicEndpoint ? dynamicDetailState : null)

    return (
      <div className="ipc-root" data-testid={`psw-dynlist-pane-${sel.list.id}`}>
        <header className="psw-pane-head">
          <h2>{title}</h2>
          {subtitle && <p className="muted">{subtitle}</p>}
        </header>
        <section className="ipc-schema-card">
          {!activeDynamicEndpoint ? (
            <div className="sdui-error" role="alert">
              {lang === 'zh' ? '已拦截不安全的动态列表视图路径' : 'Blocked unsafe dynamic list endpoint'}
            </div>
          ) : effDetail?.loading ? (
            <p className="pm-muted">{t('common.loading')}</p>
          ) : effDetail?.error ? (
            <div className="sdui-error" role="alert">{effDetail.error}</div>
          ) : effDetail?.spec ? (
            <SduiPanel
              pluginId={pluginId}
              spec={effDetail.spec}
              initialData={effDetail.data}
              routeParams={sel.kind === 'item' ? { id: sel.itemId } : undefined}
              trustTier={catalogItem.trustTier}
              onHostAction={() => { void loadDynamicLists() }}
            />
          ) : (
            <p className="pm-muted">{t('common.loading')}</p>
          )}
        </section>
      </div>
    )
  }

  const mainNavPages = resolvedWb.pages.filter((p) => p.mode !== 'manage')
  const manageNavPage = resolvedWb.pages.find((p) => p.mode === 'manage')

  return (
    <div
      className={cx('psw-shell', context === 'store' && 'is-in-store')}
      data-testid={`ipc-panel-${pluginId}`}
    >
      {phoneTitleBar}
      <aside className="psw-sidebar" aria-label={displayName} data-testid="psw-sidebar">
        {renderBackBar()}
        {sidebarHeaderCard}

        {declaredWorkbench?.sidebarHeaderCard && isEnabled && (
          <div className="psw-sidebar-sdui">
            <SduiPanel
              pluginId={pluginId}
              spec={declaredWorkbench.sidebarHeaderCard}
              trustTier={catalogItem.trustTier}
            />
          </div>
        )}

        <nav className="psw-subnav" aria-label={displayName}>
          {mainNavPages.map((pg, idx) => {
            const active = !activeDynamicSelection && activePage?.id === pg.id
            const resolvedGroupText = pg.groupLabel ? resolvePluginText(pg.groupLabel, lang).trim() : ''
            const curGroupKey = pg.group ?? resolvedGroupText
            const prevPg = idx > 0 ? mainNavPages[idx - 1] : undefined
            const prevGroupKey = prevPg
              ? (prevPg.group ?? (prevPg.groupLabel ? resolvePluginText(prevPg.groupLabel, lang).trim() : ''))
              : ''
            const showGroupHeader = Boolean(resolvedGroupText && curGroupKey !== prevGroupKey)
            return (
              <Fragment key={pg.id}>
                {showGroupHeader && (
                  <div className="psw-sub-group-label" data-testid={`psw-group-${pg.group ?? pg.id}`}>
                    {resolvedGroupText}
                  </div>
                )}
                <button
                  type="button"
                  className={cx('psw-sub-item', active && 'is-active')}
                  aria-current={active ? 'page' : undefined}
                  data-testid={`psw-subnav-${pg.id}`}
                  onClick={() => selectSub(pg.id)}
                >
                  <PluginIcon name={pg.icon} size={15} strokeWidth={1.85} />
                  <span className="grow clamp-1">{resolvePluginText(pg.title, lang) || pg.id}</span>
                </button>
              </Fragment>
            )
          })}
          {isEnabled && validDynamicLists.map((dl) => {
            const dlItems = dynamicListsMap[dl.id] ?? []
            const createSubKey = `dyn-new:${dl.id}`
            const createActive = activeDynamicSelection?.kind === 'create' && activeDynamicSelection.list.id === dl.id
            return (
              <Fragment key={`dynlist:${dl.id}`}>
                <div className="psw-sub-group-row" data-testid={`psw-dynlist-section-${dl.id}`}>
                  <span className="psw-sub-group-label">{resolvePluginText(dl.sectionLabel, lang) || dl.id}</span>
                  {dl.createAction && (
                    <button
                      type="button"
                      className={cx('psw-dynlist-add-btn', createActive && 'is-active')}
                      data-testid={`psw-dynlist-create-${dl.id}`}
                      title={resolvePluginText(dl.createAction.label, lang)}
                      aria-label={resolvePluginText(dl.createAction.label, lang)}
                      aria-current={createActive ? 'page' : undefined}
                      onClick={() => selectSub(createSubKey)}
                    >
                      <PluginIcon name={dl.createAction.icon || 'plus'} size={13} strokeWidth={2} />
                      <span>{resolvePluginText(dl.createAction.label, lang)}</span>
                    </button>
                  )}
                </div>
                {dlItems.map((item) => {
                  const itemSubKey = `dyn:${dl.id}:${item.id}`
                  const itemActive =
                    activeDynamicSelection?.kind === 'item'
                    && activeDynamicSelection.list.id === dl.id
                    && activeDynamicSelection.itemId === item.id
                  return (
                    <button
                      key={itemSubKey}
                      type="button"
                      className={cx('psw-sub-item', itemActive && 'is-active')}
                      aria-current={itemActive ? 'page' : undefined}
                      data-testid={`psw-dynlist-item-${dl.id}-${item.id}`}
                      onClick={() => selectSub(itemSubKey)}
                    >
                      <PluginIcon name={item.icon || 'sliders'} size={15} strokeWidth={1.85} />
                      <span className="grow clamp-1">{resolvePluginText(item.title, lang) || item.id}</span>
                    </button>
                  )
                })}
              </Fragment>
            )
          })}
          {manageNavPage && (
            <>
              <div className="psw-sub-sep" aria-hidden />
              <button
                type="button"
                className={cx('psw-sub-item', !activeDynamicSelection && activePage?.id === manageNavPage.id && 'is-active')}
                aria-current={!activeDynamicSelection && activePage?.id === manageNavPage.id ? 'page' : undefined}
                data-testid="psw-subnav-manage"
                onClick={() => selectSub(manageNavPage.id)}
              >
                <Database size={15} strokeWidth={1.85} aria-hidden />
                <span className="grow clamp-1">{resolvePluginText(manageNavPage.title, lang)}</span>
              </button>
            </>
          )}
        </nav>
      </aside>

      <section className="psw-pane" aria-label={displayName}>
        <div className="psw-pane-inner">
          {activeDynamicSelection
            ? renderDynamicSelectionBody(activeDynamicSelection)
            : activePage
              ? renderSubPageBody(activePage)
              : renderManagePane()}
        </div>
      </section>

      {renderModals()}
    </div>
  )
}
