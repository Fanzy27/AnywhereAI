/**
 * Consumer-First Plugin Store (`#/plugins`, `mode="store"`) & Full Marketplace (`#/settings/plugins`, `mode="settings"`).
 *
 * Implements the approved A+C UI/UX architecture:
 *  - Consumer-facing cards (tinted icon tile, plain-language tagline, subtle gain pills, zero technical jargon)
 *  - Curated Scenario Bundles (`场景插件包`) with interactive preview/apply modal
 *  - Click-in Plugin Detail Page (`#/plugins/:pluginId`) with dependencies, synergies, and collapsed technical accordion
 *  - Dependency conflict protection dialog (`cascade: true`) on disable / uninstall
 *  - Power-user tools (`Archived Data`, `Developer & Sources`) neatly tucked into a secondary drawer on `#/plugins`
 *    while preserving all 4 `pm-tab-*` tabs when rendered on `#/settings/plugins`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ChevronRight,
  Cloud,
  Download,
  ExternalLink,
  FolderCode,
  Layers,
  Link2,
  PackageCheck,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, ConfirmDialog, Overlay, Switch } from '../../ui'
import { parseRouteQuery } from '../../lib/router'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { useHub } from '../../lib/api/hub'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import {
  applyMarketplaceBundle,
  checkPluginRevocations,
  confirmPluginLocalExec,
  deleteRegistrySource,
  disablePlugin,
  enablePlugin,
  exportAnywhereProfile,
  exportPluginMigration,
  fetchArchivedPluginData,
  fetchMarketplaceDiscover,
  formatStorageBytes,
  importAnywhereProfile,
  importPluginMigration,
  installMarketplacePlugin,
  previewMarketplaceInstall,
  reloadDevPlugins,
  resolvePluginText,
  sideloadPluginFromArchive,
  sideloadPluginFromRepo,
  syncRegistrySource,
  uninstallPlugin,
  upsertRegistrySource,
  type ArchivedPluginDataItemView,
  type ArchivedPluginDataResponse,
  type InstallImpactPreviewView,
  type MarketplaceBundleView,
  type MarketplaceDiscoverItemView,
  type MarketplaceDiscoverResponse,
  type PluginMigrationBundleView,
  type ProfileImportResultView,
} from '../../lib/api/plugins'
import { useUiContributions } from '../../kernel/uiRegistry'
import { errText } from '../../features/live/errors'
import { PluginIconTile } from '../../features/plugins/PluginIcon'
import { PluginDetailView } from '../plugins/PluginDetailView'
import { PluginBundleModal } from '../plugins/PluginBundleModal'
import { PluginDependencyDialog, type DependencyConflictState } from '../plugins/PluginDependencyDialog'
import { PluginImpactPreviewModal } from './PluginImpactPreviewModal'
import {
  BUILTIN_OFFLINE_BUNDLES,
  buildOfflineDiscoverItems,
  encodeBytesToBase64Chunked,
  filterMarketplaceItems,
  MARKETPLACE_CATEGORIES,
  MARKETPLACE_TIERS,
  MAX_AAPLUG_CLIENT_BYTES,
  MAX_MIGRATION_CLIENT_BYTES,
  MAX_PROFILE_CLIENT_BYTES,
  REGISTRY_SUBMIT_URL,
  resolvePluginPresentation,
  validateRepoSpecInput,
  validateSourceUrlInput,
  type MarketplaceTabId,
} from './pluginMarketplaceModel'
import './plugins-marketplace.css'

type PendingInstallAction =
  | { kind: 'catalog'; item: MarketplaceDiscoverItemView }
  | { kind: 'archive'; archiveBase64: string }
  | { kind: 'repo'; repoSpec: string; repo?: string }

function downloadJsonFile(filename: string, obj: unknown): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_')
  const blob = new Blob([JSON.stringify(obj, null, 2) + '\n'], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = safeName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

function extractDependentsFromError(e: unknown): string[] | null {
  if (!isApiError(e) || e.code !== 'E_CONFLICT') return null
  const det = e.details as { dependents?: unknown; reason?: unknown } | undefined
  if (det && Array.isArray(det.dependents) && det.dependents.length > 0) {
    return det.dependents.filter((x): x is string => typeof x === 'string')
  }
  return null
}

function extractMissingDepsFromError(e: unknown): { missing: string[]; hasUninstalled: boolean } | null {
  if (!isApiError(e) || e.code !== 'E_CONFLICT') return null
  const det = e.details as {
    reason?: unknown
    missingDependencies?: unknown
    uninstalledDependencies?: unknown
  } | undefined
  if (det?.reason === 'missing_required_dependencies' && Array.isArray(det.missingDependencies) && det.missingDependencies.length > 0) {
    return {
      missing: det.missingDependencies.filter((x): x is string => typeof x === 'string'),
      hasUninstalled: Array.isArray(det.uninstalledDependencies) && det.uninstalledDependencies.length > 0,
    }
  }
  return null
}

const STORE_CATEGORY_PILLS = ['all', 'productivity', 'knowledge', 'devtools', 'research', 'integration'] as const

export function PluginsMarketplace({
  go,
  mode = 'settings',
  selectedPluginId,
  query: routeQuery,
}: {
  go?: PageProps['go']
  mode?: 'store' | 'settings'
  selectedPluginId?: string
  query?: string
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const hub = useHub()
  const uiContribs = useUiContributions()

  const activeHubKey = liveOn && hub ? `${hub.url}\0${hub.token}` : 'offline'

  const [tab, setTab] = useState<MarketplaceTabId>('discover')
  const [storeScope, setStoreScope] = useState<'all' | 'installed'>('all')
  const [localDetailId, setLocalDetailId] = useState<string | null>(null)
  const [localDetailTab, setLocalDetailTab] = useState<'overview' | 'config'>('overview')
  const rootRef = useRef<HTMLDivElement>(null)
  const [manageDrawerOpen, setManageDrawerOpen] = useState(false)
  const [manageDrawerTab, setManageDrawerTab] = useState<'archived' | 'developer'>('developer')
  const [activeBundle, setActiveBundle] = useState<MarketplaceBundleView | null>(null)
  const [depConflict, setDepConflict] = useState<DependencyConflictState | null>(null)

  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string>('all')
  const [tier, setTier] = useState<string>('all')
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [discover, setDiscover] = useState<MarketplaceDiscoverResponse | null>(null)
  const [archived, setArchived] = useState<ArchivedPluginDataResponse | null>(null)

  // Impact preview modal state
  const [previewData, setPreviewData] = useState<InstallImpactPreviewView | null>(null)
  const [pendingInstall, setPendingInstall] = useState<PendingInstallAction | null>(null)

  // Uninstall modal state (keep_data vs purge + explicit secondary purge confirmation)
  const [uninstallTarget, setUninstallTarget] = useState<MarketplaceDiscoverItemView | null>(null)
  const [uninstallMode, setUninstallMode] = useState<'keep_data' | 'purge'>('keep_data')
  const [uninstallPurgeAck, setUninstallPurgeAck] = useState(false)

  // Confirmed archived-data permanent purge dialog
  const [purgeConfirmTarget, setPurgeConfirmTarget] = useState<ArchivedPluginDataItemView | null>(null)

  // Symmetric migration import modal
  const [migrationTarget, setMigrationTarget] = useState<MarketplaceDiscoverItemView | null>(null)
  const [migrationJson, setMigrationJson] = useState('')

  // Developer & Sources tab form states
  const [sourceId, setSourceId] = useState('')
  const [sourceName, setSourceName] = useState('')
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceMirrors, setSourceMirrors] = useState('')
  const [sourceKeyId, setSourceKeyId] = useState('')
  const [sourcePubKey, setSourcePubKey] = useState('')
  const [repoSpec, setRepoSpec] = useState('')
  const [profileText, setProfileText] = useState('')
  const [profilePreview, setProfilePreview] = useState<ProfileImportResultView | null>(null)
  const [devDirsInput, setDevDirsInput] = useState('')

  const reqSeqRef = useRef(0)
  const activeHubKeyRef = useRef(activeHubKey)
  const loadAbortRef = useRef<AbortController | null>(null)

  const formatErr = useCallback(
    (e: unknown) => (isApiError(e) ? errText(t, e.code, e.details, e.message) : e instanceof Error ? e.message : t('live.err.E_NETWORK')),
    [t],
  )

  const isSameHub = useCallback((capturedKey: string) => activeHubKeyRef.current === capturedKey, [])

  const loadAll = useCallback(async (opts: { refreshRemote?: boolean } = {}) => {
    const capturedKey = activeHubKeyRef.current
    if (!liveOn || capturedKey === 'offline') {
      reqSeqRef.current += 1
      loadAbortRef.current?.abort()
      loadAbortRef.current = null
      setDiscover(null)
      setArchived(null)
      setLoading(false)
      return
    }
    const seq = ++reqSeqRef.current
    loadAbortRef.current?.abort()
    const ctrl = new AbortController()
    loadAbortRef.current = ctrl
    setLoading(true)
    try {
      const [discRes, archRes] = await Promise.all([
        fetchMarketplaceDiscover({ refresh: opts.refreshRemote, signal: ctrl.signal }),
        fetchArchivedPluginData({ signal: ctrl.signal }),
      ])
      if (seq !== reqSeqRef.current || activeHubKeyRef.current !== capturedKey) return
      setDiscover(discRes)
      setArchived(archRes)
    } catch (e) {
      if (ctrl.signal.aborted || seq !== reqSeqRef.current || activeHubKeyRef.current !== capturedKey) return
      toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (seq === reqSeqRef.current && activeHubKeyRef.current === capturedKey) {
        setLoading(false)
      }
    }
  }, [liveOn, formatErr, toast])

  // Reset all Hub-scoped state, cancel in-flight requests, and close open modals on Hub/token change or disconnect
  useEffect(() => {
    activeHubKeyRef.current = activeHubKey
    reqSeqRef.current += 1
    loadAbortRef.current?.abort()
    loadAbortRef.current = null
    setDiscover(null)
    setArchived(null)
    setLoading(false)
    setBusyKey(null)
    setPreviewData(null)
    setPendingInstall(null)
    setActiveBundle(null)
    setDepConflict(null)
    setUninstallTarget(null)
    setUninstallPurgeAck(false)
    setPurgeConfirmTarget(null)
    setMigrationTarget(null)
    setMigrationJson('')
    setProfilePreview(null)
    void loadAll()
    return () => {
      reqSeqRef.current += 1
      loadAbortRef.current?.abort()
      loadAbortRef.current = null
    }
  }, [activeHubKey, loadAll])

  // Keep Marketplace in sync with external plugin mutations & background kill-switch auto-disables via SSE
  useEffect(() => {
    if (!liveOn) return
    return clientStream().subscribePlugins(() => {
      void loadAll()
    })
  }, [liveOn, activeHubKey, loadAll])

  const allItems = useMemo<MarketplaceDiscoverItemView[]>(() => {
    if (liveOn && discover) return discover.items
    return buildOfflineDiscoverItems(uiContribs.enabledPluginIds)
  }, [liveOn, discover, uiContribs.enabledPluginIds])

  const bundles = useMemo<readonly MarketplaceBundleView[]>(() => {
    if (liveOn && discover?.bundles && discover.bundles.length > 0) return discover.bundles
    return BUILTIN_OFFLINE_BUNDLES
  }, [liveOn, discover])

  const itemById = useMemo(() => new Map(allItems.map((it) => [it.id, it])), [allItems])

  const filteredDiscover = useMemo(() => {
    const base = mode === 'store' && storeScope === 'installed'
      ? allItems.filter((it) => it.installed)
      : allItems
    return filterMarketplaceItems(base, { query, category, tier })
  }, [allItems, mode, storeScope, query, category, tier])

  const installedItems = useMemo(() => allItems.filter((it) => it.installed), [allItems])
  const enabledCount = useMemo(() => installedItems.filter((it) => it.enabled).length, [installedItems])
  const archivedItems = useMemo(() => archived?.items ?? [], [archived])
  const activeRevocations = useMemo(() => discover?.revocations ?? [], [discover])

  const activeDetailId = mode === 'store' ? (selectedPluginId || null) : localDetailId
  const activeDetailTab: 'overview' | 'config' = useMemo(() => {
    if (mode === 'store') {
      return parseRouteQuery(routeQuery).get('tab') === 'config' ? 'config' : 'overview'
    }
    return localDetailTab
  }, [mode, routeQuery, localDetailTab])
  const activeDetailItem = activeDetailId ? (itemById.get(activeDetailId) ?? null) : null

  // P1-4: Reset host `.page-slot` scroll position whenever switching between Store <-> Detail or switching plugins.
  useLayoutEffect(() => {
    const slot = rootRef.current?.closest('.page-slot') as HTMLElement | null
    if (slot) {
      slot.scrollTop = 0
    } else if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo(0, 0)
    }
  }, [activeDetailId, activeDetailTab])

  const openPluginDetail = useCallback((pluginId: string, initialTab: 'overview' | 'config' = 'overview') => {
    if (mode === 'store' && go) {
      go('plugins', pluginId, initialTab === 'config' ? { query: { tab: 'config' } } : undefined)
    } else {
      setLocalDetailId(pluginId)
      setLocalDetailTab(initialTab)
    }
  }, [mode, go])

  const setDetailTab = useCallback((nextTab: 'overview' | 'config') => {
    if (mode === 'store' && go && activeDetailId) {
      go('plugins', activeDetailId, {
        replace: true,
        ...(nextTab === 'config' ? { query: { tab: 'config' } } : {}),
      })
    } else {
      setLocalDetailTab(nextTab)
    }
  }, [mode, go, activeDetailId])

  const closePluginDetail = useCallback(() => {
    if (mode === 'store' && go) {
      go('plugins')
    } else {
      setLocalDetailId(null)
      setLocalDetailTab('overview')
    }
  }, [mode, go])

  const categoryLabel = useCallback(
    (cat: string) => {
      const known = new Set<string>(MARKETPLACE_CATEGORIES)
      return known.has(cat) ? t(`plugins.market.category.${cat}`) : cat
    },
    [t],
  )

  const severityLabel = useCallback(
    (sev: 'advisory' | 'disable' | 'critical_malware') => t(`plugins.market.severity.${sev}`),
    [t],
  )

  const profileActionLabel = useCallback(
    (kind: ProfileImportResultView['actions'][number]['kind']) => t(`plugins.market.profileAction.${kind}`),
    [t],
  )

  const isRevokedBlocked = (item: MarketplaceDiscoverItemView): boolean =>
    Boolean(item.revocation && item.revocation.severity !== 'advisory' && item.origin !== 'builtin')

  const openInstallPreview = async (item: MarketplaceDiscoverItemView) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `preview:${item.id}`
    setBusyKey(myKey)
    try {
      const res = await previewMarketplaceInstall({
        pluginId: item.id,
        ...(item.sourceId && item.sourceId !== 'featured-local' ? { sourceId: item.sourceId } : {}),
        version: item.latestVersion,
      })
      if (!isSameHub(capturedKey)) return
      setPendingInstall({ kind: 'catalog', item })
      setPreviewData(res.preview)
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleConfirmPreviewInstall = async ({ confirmRisk, confirmLocalExec }: { confirmRisk: boolean; confirmLocalExec?: boolean }) => {
    if (!pendingInstall || !liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = 'confirm-install'
    setBusyKey(myKey)
    try {
      let installedPluginId: string | null = null
      if (pendingInstall.kind === 'catalog') {
        const it = pendingInstall.item
        const res = await installMarketplacePlugin({
          pluginId: it.id,
          ...(it.sourceId ? { sourceId: it.sourceId } : {}),
          version: it.latestVersion,
          confirmRisk,
          installDependencies: true,
        })
        if (!isSameHub(capturedKey)) return
        installedPluginId = res.plugin.pluginId
        toast(t('plugins.market.toast.installed', { pluginId: res.plugin.pluginId, version: res.plugin.version }), { tone: 'ok' })
      } else if (pendingInstall.kind === 'repo') {
        const res = await sideloadPluginFromRepo({
          repoSpec: pendingInstall.repoSpec,
          confirmUntrusted: confirmRisk,
        })
        if (!isSameHub(capturedKey)) return
        installedPluginId = res.plugin.pluginId
        setRepoSpec('')
        toast(t('plugins.market.toast.installed', { pluginId: res.plugin.pluginId, version: res.plugin.version }), { tone: 'ok' })
      } else {
        const res = await sideloadPluginFromArchive({
          archiveBase64: pendingInstall.archiveBase64,
          confirmUntrusted: confirmRisk,
        })
        if (!isSameHub(capturedKey)) return
        installedPluginId = res.plugin.pluginId
        toast(t('plugins.market.toast.installed', { pluginId: res.plugin.pluginId, version: res.plugin.version }), { tone: 'ok' })
      }
      if (confirmLocalExec === true && installedPluginId) {
        try {
          await confirmPluginLocalExec(installedPluginId)
        } catch (localExecErr) {
          if (isSameHub(capturedKey)) toast(formatErr(localExecErr), { tone: 'danger' })
        }
        if (!isSameHub(capturedKey)) return
      }
      setPreviewData(null)
      setPendingInstall(null)
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleToggleEnabled = async (
    item: MarketplaceDiscoverItemView,
    nextEnabled: boolean,
    opts?: { cascade?: boolean; enableDependencies?: boolean },
  ) => {
    if (!liveOn || busyKey) return
    if (!nextEnabled && !opts?.cascade && item.dependencies && item.dependencies.activeDependents.length > 0) {
      setDepConflict({
        action: 'disable',
        target: item,
        dependentIds: item.dependencies.activeDependents,
      })
      return
    }
    const capturedKey = activeHubKeyRef.current
    const myKey = `toggle:${item.id}`
    setBusyKey(myKey)
    try {
      if (nextEnabled) {
        await enablePlugin(item.id, opts?.enableDependencies ? { enableDependencies: true } : undefined)
        if (!isSameHub(capturedKey)) return
        toast(t('plugins.market.toast.enabled', { pluginId: item.id }), { tone: 'ok' })
      } else {
        await disablePlugin(item.id, { cascade: opts?.cascade })
        if (!isSameHub(capturedKey)) return
        toast(t('plugins.market.toast.disabled', { pluginId: item.id }), { tone: 'ok' })
      }
      setDepConflict(null)
      await loadAll()
    } catch (e) {
      if (!isSameHub(capturedKey)) return
      const deps = !nextEnabled ? extractDependentsFromError(e) : null
      const missingReq = nextEnabled && !opts?.enableDependencies ? extractMissingDepsFromError(e) : null
      if (deps && !opts?.cascade) {
        setDepConflict({ action: 'disable', target: item, dependentIds: deps })
      } else if (missingReq) {
        setDepConflict({
          action: 'enable',
          target: item,
          dependentIds: missingReq.missing,
          hasUninstalled: missingReq.hasUninstalled,
        })
      } else {
        toast(formatErr(e), { tone: 'danger' })
      }
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const executeUninstall = async (target: MarketplaceDiscoverItemView, umode: 'keep_data' | 'purge', cascade = false) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `uninstall:${target.id}`
    setBusyKey(myKey)
    try {
      await uninstallPlugin(target.id, umode, undefined, { slug: target.slug, cascade })
      if (!isSameHub(capturedKey)) return
      toast(
        t(umode === 'purge' ? 'plugins.market.toast.uninstalledPurge' : 'plugins.market.toast.uninstalledKeep', {
          pluginId: target.id,
        }),
        { tone: 'ok' },
      )
      setUninstallTarget(null)
      setUninstallPurgeAck(false)
      setDepConflict(null)
      await loadAll()
    } catch (e) {
      if (!isSameHub(capturedKey)) return
      const deps = extractDependentsFromError(e)
      if (deps && !cascade) {
        setUninstallTarget(null)
        setDepConflict({ action: 'uninstall', mode: umode, target, dependentIds: deps })
      } else {
        toast(formatErr(e), { tone: 'danger' })
      }
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleConfirmUninstall = async () => {
    if (!uninstallTarget || !liveOn || busyKey) return
    if (uninstallMode === 'purge' && !uninstallPurgeAck) return
    if (uninstallTarget.dependencies && uninstallTarget.dependencies.activeDependents.length > 0) {
      const tItem = uninstallTarget
      const m = uninstallMode
      const activeDeps = [...uninstallTarget.dependencies.activeDependents]
      setUninstallTarget(null)
      setUninstallPurgeAck(false)
      setDepConflict({
        action: 'uninstall',
        mode: m,
        target: tItem,
        dependentIds: activeDeps,
      })
      return
    }
    await executeUninstall(uninstallTarget, uninstallMode, false)
  }

  const handleApplyBundle = async (
    bundle: MarketplaceBundleView,
    selectedIds: string[],
    opts: { confirmRisk: boolean },
  ) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `bundle:${bundle.id}`
    setBusyKey(myKey)
    try {
      const res = await applyMarketplaceBundle(bundle.id, {
        ...(bundle.mode === 'minimal' ? {} : { pluginIds: selectedIds }),
        confirmRisk: opts.confirmRisk,
      })
      if (!isSameHub(capturedKey)) return
      setActiveBundle(null)
      toast(
        bundle.mode === 'minimal'
          ? t('plugins.store.bundle.toastMinimal', { count: res.disabled.length })
          : t('plugins.store.bundle.toastApplied', {
              name: resolvePluginText(bundle.name, lang),
              count: res.installed.length + res.enabled.length,
            }),
        { tone: 'ok' },
      )
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const executePurgeArchived = async (target: ArchivedPluginDataItemView) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `purge:${target.pluginId}`
    setBusyKey(myKey)
    try {
      await uninstallPlugin(target.pluginId, 'purge', undefined, { slug: target.slug })
      if (!isSameHub(capturedKey)) return
      setPurgeConfirmTarget(null)
      toast(t('plugins.market.toast.uninstalledPurge', { pluginId: target.pluginId }), { tone: 'ok' })
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleRestoreArchived = async (pluginId: string) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `restore:${pluginId}`
    setBusyKey(myKey)
    try {
      await enablePlugin(pluginId)
      if (!isSameHub(capturedKey)) return
      toast(t('plugins.market.toast.enabled', { pluginId }), { tone: 'ok' })
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleExportMigration = async (item: MarketplaceDiscoverItemView) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `export-mig:${item.id}`
    setBusyKey(myKey)
    try {
      const res = await exportPluginMigration(item.id, { includeSensitive: false })
      if (!isSameHub(capturedKey)) return
      downloadJsonFile(`${item.id}-migration-${Date.now()}.json`, res.bundle)
      toast(t('plugins.market.toast.migrationExported', { pluginId: item.id }), { tone: 'ok' })
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleApplyMigrationImport = async () => {
    if (!migrationTarget || !liveOn || busyKey) return
    if (new Blob([migrationJson]).size > MAX_MIGRATION_CLIENT_BYTES) {
      toast(t('plugins.market.toast.fileTooLarge', { max: formatStorageBytes(MAX_MIGRATION_CLIENT_BYTES) }), { tone: 'danger' })
      return
    }
    let bundle: PluginMigrationBundleView
    try {
      const parsed = JSON.parse(migrationJson) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        toast(t('plugins.market.toast.invalidJson'), { tone: 'danger' })
        return
      }
      bundle = parsed as PluginMigrationBundleView
    } catch {
      toast(t('plugins.market.toast.invalidJson'), { tone: 'danger' })
      return
    }
    const capturedKey = activeHubKeyRef.current
    const target = migrationTarget
    const myKey = `import-mig:${target.id}`
    setBusyKey(myKey)
    try {
      await importPluginMigration(target.id, { bundle, mode: 'merge', dryRun: false })
      if (!isSameHub(capturedKey)) return
      toast(t('plugins.market.toast.migrationImported', { pluginId: target.id }), { tone: 'ok' })
      setMigrationTarget(null)
      setMigrationJson('')
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleCheckRevocations = async () => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = 'check-revocations'
    setBusyKey(myKey)
    try {
      await checkPluginRevocations({ force: true })
      if (!isSameHub(capturedKey)) return
      toast(t('plugins.market.revocationsChecked'), { tone: 'ok' })
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const parsedMirrorUrls = useMemo(
    () => sourceMirrors.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean),
    [sourceMirrors],
  )
  const sourceFormValid = Boolean(
    sourceId.trim()
      && validateSourceUrlInput(sourceUrl)
      && parsedMirrorUrls.every(validateSourceUrlInput)
      && sourceKeyId.trim()
      && sourcePubKey.trim(),
  )

  const handleAddSource = async () => {
    if (!liveOn || busyKey || !sourceFormValid) return
    const capturedKey = activeHubKeyRef.current
    const myKey = 'add-source'
    setBusyKey(myKey)
    try {
      await upsertRegistrySource({
        sourceId: sourceId.trim(),
        name: sourceName.trim() || sourceId.trim(),
        baseUrl: sourceUrl.trim(),
        ...(parsedMirrorUrls.length > 0 ? { mirrorUrls: parsedMirrorUrls } : {}),
        publicKeys: { [sourceKeyId.trim()]: sourcePubKey.trim() },
      })
      if (!isSameHub(capturedKey)) return
      toast(t('plugins.market.toast.sourceSaved', { sourceId: sourceId.trim() }), { tone: 'ok' })
      setSourceId('')
      setSourceName('')
      setSourceUrl('')
      setSourceMirrors('')
      setSourceKeyId('')
      setSourcePubKey('')
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleSyncSource = async (sid: string) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `sync:${sid}`
    setBusyKey(myKey)
    try {
      await syncRegistrySource(sid)
      if (!isSameHub(capturedKey)) return
      toast(t('plugins.market.toast.sourceSynced', { sourceId: sid }), { tone: 'ok' })
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleDeleteSource = async (sid: string) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `del:${sid}`
    setBusyKey(myKey)
    try {
      await deleteRegistrySource(sid)
      if (!isSameHub(capturedKey)) return
      toast(t('plugins.market.toast.sourceDeleted', { sourceId: sid }), { tone: 'ok' })
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handlePreviewSideloadRepo = async () => {
    if (!liveOn || busyKey || !validateRepoSpecInput(repoSpec)) return
    const capturedKey = activeHubKeyRef.current
    const spec = repoSpec.trim()
    const myKey = 'preview-sideload-repo'
    setBusyKey(myKey)
    try {
      const res = await previewMarketplaceInstall({ repoSpec: spec })
      if (!isSameHub(capturedKey)) return
      setPendingInstall({ kind: 'repo', repoSpec: spec, ...(res.repo ? { repo: res.repo } : {}) })
      setPreviewData(res.preview)
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleArchiveFileSelected = async (file: File | null) => {
    if (!file || !liveOn || busyKey) return
    if (file.size === 0 || file.size > MAX_AAPLUG_CLIENT_BYTES) {
      toast(t('plugins.market.toast.fileTooLarge', { max: formatStorageBytes(MAX_AAPLUG_CLIENT_BYTES) }), { tone: 'danger' })
      return
    }
    const capturedKey = activeHubKeyRef.current
    const myKey = 'preview-archive'
    setBusyKey(myKey)
    try {
      const buf = await file.arrayBuffer()
      if (!isSameHub(capturedKey)) return
      const archiveBase64 = encodeBytesToBase64Chunked(new Uint8Array(buf))
      const res = await previewMarketplaceInstall({ archiveBase64 })
      if (!isSameHub(capturedKey)) return
      setPendingInstall({ kind: 'archive', archiveBase64 })
      setPreviewData(res.preview)
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleReloadDevDirs = async () => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = 'reload-dev'
    setBusyKey(myKey)
    try {
      const res = await reloadDevPlugins(devDirsInput.trim() ? { dirs: devDirsInput.trim() } : {})
      if (!isSameHub(capturedKey)) return
      if (Array.isArray(res.errors) && res.errors.length > 0) {
        const firstErr = res.errors[0]?.error ?? res.errors[0]?.dir ?? ''
        toast(
          t('plugins.market.toast.devReloadedWithErrors', {
            count: res.loaded.length,
            errors: res.errors.length,
            firstError: firstErr,
          }),
          { tone: 'danger' },
        )
      } else {
        toast(t('plugins.market.toast.devReloaded', { count: res.loaded.length }), { tone: 'ok' })
      }
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleExportProfile = async () => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = 'export-profile'
    setBusyKey(myKey)
    try {
      const res = await exportAnywhereProfile()
      if (!isSameHub(capturedKey)) return
      setProfileText(JSON.stringify(res.profile, null, 2))
      setProfilePreview(null)
      downloadJsonFile('anywhere-profile.json', res.profile)
      toast(t('plugins.market.toast.profileExported', { scrubbed: res.scrubbedKeysCount }), { tone: 'ok' })
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleImportProfile = async (dryRun: boolean) => {
    if (!liveOn || busyKey || !profileText.trim()) return
    if (new Blob([profileText]).size > MAX_PROFILE_CLIENT_BYTES) {
      toast(t('plugins.market.toast.fileTooLarge', { max: formatStorageBytes(MAX_PROFILE_CLIENT_BYTES) }), { tone: 'danger' })
      return
    }
    let parsed: Record<string, unknown>
    try {
      const obj = JSON.parse(profileText) as unknown
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        toast(t('plugins.market.toast.invalidJson'), { tone: 'danger' })
        return
      }
      parsed = obj as Record<string, unknown>
    } catch {
      toast(t('plugins.market.toast.invalidJson'), { tone: 'danger' })
      return
    }
    const capturedKey = activeHubKeyRef.current
    const myKey = dryRun ? 'preview-profile' : 'apply-profile'
    setBusyKey(myKey)
    try {
      const res = await importAnywhereProfile({ profile: parsed, dryRun })
      if (!isSameHub(capturedKey)) return
      setProfilePreview(res)
      if (!dryRun) {
        toast(t('plugins.market.toast.profileImported', { applied: res.appliedCount, skipped: res.skippedCount }), { tone: 'ok' })
        await loadAll()
      }
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleJsonFileUpload = async (
    file: File | null,
    maxBytes: number,
    onLoaded: (text: string) => void,
  ) => {
    if (!file) return
    if (file.size === 0 || file.size > maxBytes) {
      toast(t('plugins.market.toast.fileTooLarge', { max: formatStorageBytes(maxBytes) }), { tone: 'danger' })
      return
    }
    try {
      const text = await file.text()
      onLoaded(text)
    } catch (e) {
      toast(formatErr(e), { tone: 'danger' })
    }
  }

  // ── Shared Consumer Card Renderer ───────────────────────────────────────────────────────────
  const renderConsumerCard = (item: MarketplaceDiscoverItemView) => {
    const pres = resolvePluginPresentation(item)
    const blockedRev = isRevokedBlocked(item)
    const incompatible = item.compatibleWithHost === false
    const reqCount = item.dependencies?.required?.length ?? 0
    const title = resolvePluginText(item.displayName, lang) || item.id
    const tagline = resolvePluginText(pres.tagline, lang)

    return (
      <article
        key={item.id}
        className={`ps-card ${item.revocation ? 'is-revoked' : ''}`}
        data-testid={`pm-card-${item.id}`}
        role="button"
        tabIndex={0}
        onClick={() => openPluginDetail(item.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            openPluginDetail(item.id)
          }
        }}
      >
        <div className="ps-card-top">
          <PluginIconTile name={pres.icon} accent={pres.accentColor} size="md" />
          <div className="ps-card-head-copy">
            <div className="ps-card-title-row">
              <strong className="clamp-1">{title}</strong>
              <span className={`pm-badge pm-badge--${item.trustTier}`}>
                {t(`plugins.tier.${item.trustTier}`)}
              </span>
            </div>
            <div className="ps-card-sub-meta">
              <span>{categoryLabel(item.category)}</span>
              {item.installed && (
                <>
                  <span aria-hidden>·</span>
                  <span className={`ps-status-inline ${item.enabled ? 'is-on' : ''}`}>
                    <span className="ps-status-dot" aria-hidden />
                    {t(item.enabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                  </span>
                </>
              )}
              {item.updateAvailable && (
                <span className="pm-badge pm-badge--warn">
                  {t('plugins.market.badge.updateAvailable', { version: item.latestVersion })}
                </span>
              )}
              {incompatible && (
                <span className="pm-badge pm-badge--danger">{t('plugins.market.badge.incompatible')}</span>
              )}
              {item.revocation && (
                <span className="pm-badge pm-badge--danger">
                  {t('plugins.market.badge.revoked')}
                </span>
              )}
            </div>
          </div>
        </div>

        <p className="ps-card-tagline">{tagline}</p>

        {(pres.gains.length > 0 || reqCount > 0) && (
          <div className="ps-card-gains">
            {pres.gains.slice(0, 2).map((g, idx) => (
              <span key={`${g.kind}-${idx}`} className="ps-card-gain-pill">
                {resolvePluginText(g.label, lang)}
              </span>
            ))}
            {reqCount > 0 && (
              <span className="ps-card-gain-pill is-dep">
                <Link2 size={11} aria-hidden />
                {t('plugins.store.dep.count', { count: reqCount })}
              </span>
            )}
          </div>
        )}

        <div className="ps-card-foot" onClick={(e) => e.stopPropagation()}>
          <span className="ps-card-more-hint" onClick={() => openPluginDetail(item.id)}>
            {t('plugins.store.viewDetail')}
            <ChevronRight size={13} aria-hidden />
          </span>

          <div className="ps-card-cta-group">
            {item.installed && (
              <button
                type="button"
                className="ps-icon-btn"
                data-testid={`pm-configure-btn-${item.id}`}
                title={t('plugins.store.action.configure')}
                aria-label={t('plugins.store.action.configure')}
                onClick={() => openPluginDetail(item.id, 'config')}
              >
                <Settings size={14} aria-hidden />
              </button>
            )}
            {!item.installed ? (
              <Button
                size="sm"
                variant="primary"
                data-testid={`pm-install-btn-${item.id}`}
                disabled={!liveOn || busyKey !== null || incompatible || blockedRev}
                onClick={() => void openInstallPreview(item)}
              >
                {t(item.origin === 'builtin' ? 'plugins.store.action.restore' : 'plugins.store.action.get')}
              </Button>
            ) : item.updateAvailable ? (
              <Button
                size="sm"
                variant="primary"
                disabled={!liveOn || busyKey !== null || incompatible}
                onClick={() => void openInstallPreview(item)}
              >
                {t('plugins.market.action.upgrade')}
              </Button>
            ) : (
              <Switch
                checked={item.enabled}
                disabled={!liveOn || busyKey !== null || (!item.enabled && blockedRev)}
                onChange={(next) => void handleToggleEnabled(item, next)}
                label={title}
              />
            )}
          </div>
        </div>
      </article>
    )
  }

  // ── Shared Curated Scenario Bundles Strip ───────────────────────────────────────────────────
  const renderBundlesSection = () => (
    <section className="ps-bundles-sec" data-testid="ps-bundles-section">
      <div className="ps-sec-head">
        <div>
          <h2 className="ps-sec-title">
            <Layers size={16} aria-hidden />
            {t('plugins.store.bundlesTitle')}
          </h2>
          <p className="pm-muted">{t('plugins.store.bundlesSub')}</p>
        </div>
      </div>
      <div className="ps-bundles-grid">
        {bundles.map((b) => {
          const bItems = b.pluginIds.map((id) => itemById.get(id)).filter((x): x is MarketplaceDiscoverItemView => Boolean(x))
          const allActive = b.mode !== 'minimal' && bItems.length > 0 && bItems.every((i) => i.enabled)
          return (
            <button
              key={b.id}
              type="button"
              className="ps-bundle-card"
              data-testid={`ps-bundle-card-${b.id}`}
              onClick={() => setActiveBundle(b)}
            >
              <div className="ps-bundle-banner" style={{ background: b.gradient }}>
                <span className="ps-bundle-tag">{resolvePluginText(b.tag, lang)}</span>
                {allActive && <span className="ps-bundle-active-pill">{t('plugins.store.bundle.activeBadge')}</span>}
                <strong>{resolvePluginText(b.name, lang)}</strong>
              </div>
              <div className="ps-bundle-body">
                <p className="ps-bundle-tagline">{resolvePluginText(b.tagline, lang)}</p>
                <div className="ps-bundle-foot">
                  <div className="ps-bundle-icons">
                    {b.mode === 'minimal' ? (
                      <span className="pm-muted">{t('plugins.store.bundle.minimalChip')}</span>
                    ) : (
                      bItems.slice(0, 4).map((bi) => {
                        const bp = resolvePluginPresentation(bi)
                        return <PluginIconTile key={bi.id} name={bp.icon} accent={bp.accentColor} size="xs" />
                      })
                    )}
                    {bItems.length > 4 && <span className="ps-bundle-more">+{bItems.length - 4}</span>}
                  </div>
                  <span className="ps-bundle-cta">
                    {t('plugins.store.bundle.inspect')}
                    <ChevronRight size={13} aria-hidden />
                  </span>
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )

  // ── Shared Archived Data Panel ──────────────────────────────────────────────────────────────
  const renderArchivedPanel = () => (
    <div className="pm-dev-stack" data-testid="pm-panel-archived">
      {archived && archived.items.length > 0 && (
        <p className="pm-muted" data-testid="pm-archived-summary">
          {t('plugins.market.archivedSummary', {
            count: archived.items.length,
            bytes: formatStorageBytes(archived.totalDiskBytes),
            rows: archived.totalTableRows,
          })}
        </p>
      )}
      {archivedItems.length === 0 ? (
        <p className="pm-muted" data-testid="pm-archived-empty">{t('plugins.market.emptyArchived')}</p>
      ) : (
        <div className="pm-grid">
          {archivedItems.map((arch) => (
            <article key={arch.pluginId} className="pm-card" data-testid={`pm-archived-card-${arch.pluginId}`}>
              <div className="pm-card-head">
                <div className="pm-card-title">
                  <strong>{resolvePluginText(arch.displayName, lang) || arch.pluginId}</strong>
                  <code>{arch.pluginId} · v{arch.version}</code>
                </div>
                <span className={`pm-badge pm-badge--${arch.trustTier}`}>{t(`plugins.tier.${arch.trustTier}`)}</span>
              </div>
              <div className="pm-badges">
                <span className="pm-pill">{t('plugins.market.archivedDisk', { bytes: formatStorageBytes(arch.storage.totalDiskBytes) })}</span>
                <span className="pm-pill">{t('plugins.market.archivedRows', { rows: arch.totalTableRows })}</span>
              </div>
              <p className="pm-muted">
                {t('plugins.market.archivedKvBlobs', {
                  kv: arch.storage.kvEntries,
                  cols: arch.storage.collectionDocs,
                  blobs: arch.storage.blobCount,
                })}
              </p>
              {Object.keys(arch.tableRowCounts).length > 0 && (
                <div className="pm-kv-list">
                  {Object.entries(arch.tableRowCounts).map(([tbl, cnt]) => (
                    <span key={tbl} className="pm-muted"><code>{tbl}</code>: {cnt}</span>
                  ))}
                </div>
              )}
              <div className="pm-card-actions">
                <Button
                  size="sm"
                  variant="primary"
                  data-testid={`pm-restore-btn-${arch.pluginId}`}
                  disabled={!liveOn || busyKey !== null}
                  onClick={() => void handleRestoreArchived(arch.pluginId)}
                >
                  {t('plugins.market.action.restoreArchived')}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  icon={Trash2}
                  data-testid={`pm-purge-btn-${arch.pluginId}`}
                  disabled={!liveOn || busyKey !== null}
                  onClick={() => setPurgeConfirmTarget(arch)}
                >
                  {t('plugins.market.action.purgeArchived')}
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  )

  // ── Shared Developer & Sources Panel ────────────────────────────────────────────────────────
  const renderDeveloperPanel = () => (
    <div className="pm-dev-stack" data-testid="pm-panel-developer">
      <div className="pm-toolbar">
        {liveOn && (
          <>
            <Button
              size="sm"
              variant="secondary"
              icon={RefreshCw}
              disabled={loading || busyKey !== null}
              onClick={() => void loadAll({ refreshRemote: true })}
            >
              {t('plugins.market.refresh')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={ShieldCheck}
              disabled={busyKey !== null}
              onClick={() => void handleCheckRevocations()}
            >
              {t('plugins.market.checkRevocations')}
            </Button>
          </>
        )}
      </div>

      {/* 1. Custom Registry Sources */}
      <section className="pm-section-card" data-testid="pm-dev-sources">
        <div className="pm-card-head">
          <div className="pm-card-title">
            <h4>{t('plugins.market.dev.sourcesTitle')}</h4>
            <p className="pm-muted">{t('plugins.market.dev.sourcesDesc')}</p>
          </div>
          <a
            className="pm-pill pm-pill--info"
            href={REGISTRY_SUBMIT_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <ExternalLink size={12} aria-hidden /> {t('plugins.market.action.submitPlugin')}
          </a>
        </div>
        {(discover?.sources ?? []).map((src) => (
          <div key={src.sourceId} className="pm-source-row" data-testid={`pm-source-${src.sourceId}`}>
            <div className="pm-source-info">
              <strong>{src.name}</strong> <code>({src.sourceId})</code>
              <div className="pm-muted">
                {t('plugins.market.dev.sourceMeta', { url: src.baseUrl, serial: src.lastIndexSerial })}
              </div>
              {src.lastError && (
                <div className="pm-err-text">
                  {t('plugins.market.dev.sourceError', { error: src.lastError })}
                </div>
              )}
            </div>
            <div className="pm-badges">
              <Button size="sm" variant="secondary" disabled={!liveOn || busyKey !== null} onClick={() => void handleSyncSource(src.sourceId)}>
                {t('plugins.market.dev.syncSource')}
              </Button>
              {!src.isDefault && (
                <Button size="sm" variant="danger" disabled={!liveOn || busyKey !== null} onClick={() => void handleDeleteSource(src.sourceId)}>
                  {t('plugins.market.dev.removeSource')}
                </Button>
              )}
            </div>
          </div>
        ))}
        <div className="pm-form-grid">
          <input className="pm-search" value={sourceId} onChange={(e) => setSourceId(e.target.value)} placeholder={t('plugins.market.dev.sourceIdPh')} />
          <input className="pm-search" value={sourceName} onChange={(e) => setSourceName(e.target.value)} placeholder={t('plugins.market.dev.sourceNamePh')} />
          <input className="pm-search" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder={t('plugins.market.dev.sourceUrlPh')} />
          <input className="pm-search" value={sourceKeyId} onChange={(e) => setSourceKeyId(e.target.value)} placeholder={t('plugins.market.dev.sourceKeyIdPh')} />
        </div>
        <input
          className="pm-search"
          value={sourceMirrors}
          onChange={(e) => setSourceMirrors(e.target.value)}
          placeholder={t('plugins.market.dev.sourceMirrorsPh')}
        />
        <textarea
          className="pm-textarea"
          value={sourcePubKey}
          onChange={(e) => setSourcePubKey(e.target.value)}
          placeholder={t('plugins.market.dev.sourcePubKeyPh')}
        />
        <div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!liveOn || busyKey !== null || !sourceFormValid}
            onClick={() => void handleAddSource()}
          >
            {t('plugins.market.dev.addSource')}
          </Button>
        </div>
      </section>

      {/* 2. GitHub owner/repo[@tag] Sideload */}
      <section className="pm-section-card" data-testid="pm-dev-sideload-repo">
        <h4>{t('plugins.market.dev.sideloadRepoTitle')}</h4>
        <p className="pm-muted">{t('plugins.market.dev.sideloadRepoDesc')}</p>
        <div className="pm-toolbar">
          <input
            className="pm-search"
            data-testid="pm-sideload-repo-input"
            value={repoSpec}
            onChange={(e) => setRepoSpec(e.target.value)}
            placeholder={t('plugins.market.dev.sideloadRepoPh')}
          />
          <Button
            size="sm"
            variant="primary"
            data-testid="pm-sideload-repo-btn"
            disabled={!liveOn || busyKey !== null || !validateRepoSpecInput(repoSpec)}
            onClick={() => void handlePreviewSideloadRepo()}
          >
            {t('plugins.market.dev.sideloadRepoBtn')}
          </Button>
        </div>
      </section>

      {/* 3. Local .aaplug Package Install */}
      <section className="pm-section-card" data-testid="pm-dev-archive">
        <h4>{t('plugins.market.dev.archiveTitle')}</h4>
        <p className="pm-muted">{t('plugins.market.dev.archiveDesc')}</p>
        <input
          type="file"
          accept=".aaplug,.tar.gz,.tgz"
          disabled={!liveOn || busyKey !== null}
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null
            e.currentTarget.value = ''
            void handleArchiveFileSelected(file)
          }}
        />
      </section>

      {/* 4. AA_PLUGIN_DEV_DIRS Hot Reload */}
      <section className="pm-section-card" data-testid="pm-dev-dirs">
        <h4>{t('plugins.market.dev.devDirsTitle')}</h4>
        <p className="pm-muted">{t('plugins.market.dev.devDirsDesc')}</p>
        <div className="pm-toolbar">
          <input
            className="pm-search"
            value={devDirsInput}
            onChange={(e) => setDevDirsInput(e.target.value)}
            placeholder={t('plugins.market.dev.devDirsPh')}
          />
          <Button size="sm" variant="secondary" icon={RefreshCw} disabled={!liveOn || busyKey !== null} onClick={() => void handleReloadDevDirs()}>
            {t('plugins.market.dev.reloadDevDirs')}
          </Button>
        </div>
      </section>

      {/* 5. Sanitized anywhere-profile.json Export / Import */}
      <section className="pm-section-card" data-testid="pm-dev-profile">
        <h4>{t('plugins.market.dev.profileTitle')}</h4>
        <p className="pm-muted">{t('plugins.market.dev.profileDesc')}</p>
        <div className="pm-toolbar">
          <Button size="sm" variant="secondary" icon={Download} data-testid="pm-profile-export-btn" disabled={!liveOn || busyKey !== null} onClick={() => void handleExportProfile()}>
            {t('plugins.market.dev.exportProfile')}
          </Button>
          <label className="pm-file-btn">
            <input
              type="file"
              accept=".json,application/json"
              disabled={!liveOn || busyKey !== null}
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null
                e.currentTarget.value = ''
                void handleJsonFileUpload(file, MAX_PROFILE_CLIENT_BYTES, (txt) => {
                  setProfileText(txt)
                  setProfilePreview(null)
                })
              }}
            />
            <span>{t('plugins.market.dev.loadJsonFile')}</span>
          </label>
          <Button size="sm" variant="secondary" data-testid="pm-profile-preview-btn" disabled={!liveOn || busyKey !== null || !profileText.trim()} onClick={() => void handleImportProfile(true)}>
            {t('plugins.market.dev.previewImportProfile')}
          </Button>
          <Button size="sm" variant="primary" data-testid="pm-profile-apply-btn" disabled={!liveOn || busyKey !== null || !profileText.trim()} onClick={() => void handleImportProfile(false)}>
            {t('plugins.market.dev.applyImportProfile')}
          </Button>
        </div>
        <textarea
          className="pm-textarea"
          data-testid="pm-profile-textarea"
          value={profileText}
          onChange={(e) => {
            setProfileText(e.target.value)
            setProfilePreview(null)
          }}
          placeholder={t('plugins.market.dev.profileJsonPh')}
        />
        {profilePreview && (
          <div className="pm-preview-sec" data-testid="pm-profile-diff">
            <p className="pm-muted">
              {t(profilePreview.dryRun ? 'plugins.market.dev.profileDiffDryRun' : 'plugins.market.dev.profileDiffApplied', {
                actions: profilePreview.actions.length,
                scrubbed: profilePreview.scrubbedKeysCount,
              })}
            </p>
            <ul className="pm-compact-list">
              {profilePreview.actions.map((a, idx) => (
                <li key={`${a.kind}-${a.targetId}-${idx}`}>
                  <span className="pm-pill">{profileActionLabel(a.kind)}</span>
                  <code>{a.targetId}</code>
                  <span className="pm-muted">{a.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  )

  const showBundles = !query.trim() && category === 'all' && tier === 'all' && (mode === 'settings' ? tab === 'discover' : storeScope === 'all')

  return (
    <div ref={rootRef} className={`pm-root ${mode === 'store' ? 'is-store' : ''}`} data-testid="plugin-marketplace">
      {/* Alerts */}
      {!liveOn && (
        <div className="pm-alert pm-alert--warn" data-testid="pm-offline-banner">
          <Cloud size={16} aria-hidden />
          <div className="grow">
            <strong>{t('plugins.market.offlineTitle')}</strong>
            <p className="pm-muted">{t('plugins.market.offlineBody')}</p>
          </div>
          {go && (
            <Button size="sm" variant="secondary" onClick={() => go('settings', 'server')}>
              {t('plugins.market.connectHub')}
            </Button>
          )}
        </div>
      )}

      {discover?.clockSkewWarning && (
        <div className="pm-alert pm-alert--warn" data-testid="pm-clock-skew-banner">
          <AlertTriangle size={16} aria-hidden />
          <span className="grow">{t('plugins.market.clockSkewWarn')}</span>
        </div>
      )}

      {activeRevocations.length > 0 && (
        <div className="pm-alert pm-alert--danger" data-testid="pm-revocation-alerts">
          <ShieldAlert size={16} aria-hidden />
          <div className="grow">
            {activeRevocations.map((rev) => (
              <div key={`${rev.sourceId}:${rev.pluginId}:${rev.affectedVersions}`}>
                <strong>
                  {t('plugins.market.revocationBannerTitle', {
                    severity: severityLabel(rev.severity),
                    pluginId: rev.pluginId,
                  })}
                </strong>
                {' — '}
                <span>{resolvePluginText(rev.reason, lang)}</span>
                {rev.fixedIn && <span> ({t('plugins.market.revocationFixedIn', { version: rev.fixedIn })})</span>}
                {rev.autoDisabledAt && <span> · {t('plugins.market.revocationAutoDisabled')}</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Click-In Plugin Detail & In-Place Config Page (with honest Loading / Not Found states) ── */}
      {activeDetailId ? (
        liveOn && loading && !discover && !activeDetailItem ? (
          <div className="ps-detail" data-testid="ps-detail-loading">
            <div className="pm-section-card">
              <p className="pm-muted">{t('common.loading')}</p>
            </div>
          </div>
        ) : !activeDetailItem ? (
          <div className="ps-detail" data-testid="ps-detail-not-found">
            <div className="pm-section-card">
              <h4>{t('plugins.config.notFoundTitle')}</h4>
              <p className="pm-muted">{t('plugins.config.notFoundBody', { pluginId: activeDetailId })}</p>
              <div>
                <Button size="sm" variant="primary" onClick={closePluginDetail}>
                  {t('plugins.store.backToStore')}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <PluginDetailView
            item={activeDetailItem}
            catalog={allItems}
            liveOn={liveOn}
            busyKey={busyKey}
            activeTab={activeDetailTab}
            onTabChange={setDetailTab}
            onBack={closePluginDetail}
            onOpenPlugin={(pid) => openPluginDetail(pid, 'overview')}
            onInstallOrUpgrade={(it) => void openInstallPreview(it)}
            onToggleEnabled={(it, next) => void handleToggleEnabled(it, next)}
            onRequestUninstall={(it) => {
              setUninstallMode(it.revocation?.severity === 'critical_malware' ? 'purge' : 'keep_data')
              setUninstallPurgeAck(false)
              setUninstallTarget(it)
            }}
            onExportMigration={(it) => void handleExportMigration(it)}
            onOpenImportMigration={(it) => {
              setMigrationJson('')
              setMigrationTarget(it)
            }}
            onAfterUninstall={() => {
              void loadAll()
            }}
            onMutated={() => {
              void loadAll()
            }}
            go={go}
          />
        )
      ) : mode === 'store' ? (
        /* ── First-Class Consumer Store View (`#/plugins`) ───────────────────────────────── */
        <div className="ps-store-wrap">
          <header className="ps-store-hero">
            <div className="ps-store-hero-copy">
              <h1>{t('plugins.store.title')}</h1>
              <p className="ps-store-hero-sub">{t('plugins.store.subtitle')}</p>
            </div>
            <div className="ps-store-hero-actions">
              <span className="ps-enabled-pill">
                <span className="ps-status-dot is-on" aria-hidden />
                {t('plugins.store.activeCount', { enabled: enabledCount, total: installedItems.length })}
              </span>
              {installedItems.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={Settings}
                  data-testid="ps-store-configure-btn"
                  onClick={() => openPluginDetail(installedItems[0]!.id, 'config')}
                >
                  {t('plugins.store.configureInstalled')}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                icon={SlidersHorizontal}
                data-testid="ps-manage-drawer-btn"
                onClick={() => {
                  setManageDrawerTab(archivedItems.length > 0 ? 'archived' : 'developer')
                  setManageDrawerOpen(true)
                }}
              >
                {t('plugins.store.manageAndDev')}
                {archivedItems.length > 0 && <span className="pm-tab-count">{archivedItems.length}</span>}
              </Button>
            </div>
          </header>

          {/* Search + Category Pills */}
          <div className="ps-filter-bar">
            <div className="ps-search-box">
              <Search size={15} className="ps-search-ic" aria-hidden />
              <input
                type="search"
                className="ps-search-input"
                data-testid="pm-discover-search"
                value={query}
                placeholder={t('plugins.store.searchPh')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="ps-cat-pills" role="group" aria-label={t('plugins.market.filterCategoryAll')}>
              <button
                type="button"
                className={`ps-cat-pill ${storeScope === 'all' && category === 'all' ? 'is-active' : ''}`}
                onClick={() => { setStoreScope('all'); setCategory('all') }}
              >
                {t('plugins.store.filter.all')}
              </button>
              <button
                type="button"
                className={`ps-cat-pill ${storeScope === 'installed' ? 'is-active' : ''}`}
                data-testid="ps-filter-installed"
                onClick={() => { setStoreScope('installed'); setCategory('all') }}
              >
                {t('plugins.market.tab.installed')}
                <span className="ps-cat-count">{installedItems.length}</span>
              </button>
              {STORE_CATEGORY_PILLS.filter((c) => c !== 'all').map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`ps-cat-pill ${storeScope === 'all' && category === c ? 'is-active' : ''}`}
                  onClick={() => { setStoreScope('all'); setCategory(c) }}
                >
                  {categoryLabel(c)}
                </button>
              ))}
            </div>
          </div>

          {/* Curated Scenario Bundles */}
          {showBundles && renderBundlesSection()}

          {/* Catalog Grid */}
          <section className="ps-catalog-sec" data-testid="pm-panel-discover">
            <div className="ps-sec-head">
              <div>
                <h2 className="ps-sec-title">
                  {storeScope === 'installed'
                    ? t('plugins.store.installedHeading')
                    : t('plugins.store.exploreHeading')}
                </h2>
              </div>
              {liveOn && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={RefreshCw}
                  disabled={loading || busyKey !== null}
                  onClick={() => void loadAll({ refreshRemote: true })}
                >
                  {t('plugins.market.refresh')}
                </Button>
              )}
            </div>
            {filteredDiscover.length === 0 ? (
              <div className="ps-empty-box" data-testid="pm-discover-empty">
                <p className="pm-muted">{t('plugins.market.emptyDiscover')}</p>
              </div>
            ) : (
              <div className="ps-grid">{filteredDiscover.map(renderConsumerCard)}</div>
            )}
          </section>
        </div>
      ) : (
        /* ── Settings Embedded Marketplace (`#/settings/plugins`, preserves all 4 `pm-tab-*`) ── */
        <>
          <div className="pm-tabs" role="tablist" aria-label={t('settings.sec.plugins')}>
            <button
              type="button"
              role="tab"
              className="pm-tab"
              data-testid="pm-tab-discover"
              aria-selected={tab === 'discover'}
              onClick={() => setTab('discover')}
            >
              <Sparkles size={14} aria-hidden />
              <span>{t('plugins.market.tab.discover')}</span>
              <span className="pm-tab-count">{allItems.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              className="pm-tab"
              data-testid="pm-tab-installed"
              aria-selected={tab === 'installed'}
              onClick={() => setTab('installed')}
            >
              <PackageCheck size={14} aria-hidden />
              <span>{t('plugins.market.tab.installed')}</span>
              <span className="pm-tab-count">{installedItems.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              className="pm-tab"
              data-testid="pm-tab-archived"
              aria-selected={tab === 'archived'}
              onClick={() => setTab('archived')}
            >
              <Archive size={14} aria-hidden />
              <span>{t('plugins.market.tab.archived')}</span>
              <span className="pm-tab-count">{archivedItems.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              className="pm-tab"
              data-testid="pm-tab-developer"
              aria-selected={tab === 'developer'}
              onClick={() => setTab('developer')}
            >
              <FolderCode size={14} aria-hidden />
              <span>{t('plugins.market.tab.developer')}</span>
            </button>
          </div>

          {tab === 'discover' && (
            <div className="pm-dev-stack" data-testid="pm-panel-discover">
              <div className="pm-toolbar">
                <input
                  type="search"
                  className="pm-search"
                  data-testid="pm-discover-search"
                  value={query}
                  placeholder={t('plugins.market.searchPh')}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <select
                  className="pm-select"
                  data-testid="pm-discover-category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  {MARKETPLACE_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c === 'all' ? t('plugins.market.filterCategoryAll') : categoryLabel(c)}
                    </option>
                  ))}
                </select>
                <select
                  className="pm-select"
                  data-testid="pm-discover-tier"
                  value={tier}
                  onChange={(e) => setTier(e.target.value)}
                >
                  {MARKETPLACE_TIERS.map((tr) => (
                    <option key={tr} value={tr}>
                      {tr === 'all' ? t('plugins.market.filterTierAll') : t(`plugins.tier.${tr}`)}
                    </option>
                  ))}
                </select>
                {liveOn && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={RefreshCw}
                    disabled={loading || busyKey !== null}
                    onClick={() => void loadAll({ refreshRemote: true })}
                  >
                    {t('plugins.market.refresh')}
                  </Button>
                )}
              </div>

              {showBundles && renderBundlesSection()}

              {filteredDiscover.length === 0 ? (
                <p className="pm-muted" data-testid="pm-discover-empty">{t('plugins.market.emptyDiscover')}</p>
              ) : (
                <div className="ps-grid">{filteredDiscover.map(renderConsumerCard)}</div>
              )}
            </div>
          )}

          {tab === 'installed' && (
            <div className="pm-dev-stack" data-testid="pm-panel-installed">
              <div className="pm-toolbar">
                {liveOn && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={ShieldCheck}
                    disabled={busyKey !== null}
                    onClick={() => void handleCheckRevocations()}
                  >
                    {t('plugins.market.checkRevocations')}
                  </Button>
                )}
              </div>
              {installedItems.length === 0 ? (
                <p className="pm-muted">{t('plugins.market.emptyInstalled')}</p>
              ) : (
                <div className="ps-grid">
                  {installedItems.map((item) => {
                    const pres = resolvePluginPresentation(item)
                    const blockedRev = isRevokedBlocked(item)
                    const incompatible = item.compatibleWithHost === false
                    return (
                      <article
                        key={item.id}
                        className={`ps-card ${item.revocation ? 'is-revoked' : ''}`}
                        data-testid={`pm-installed-card-${item.id}`}
                        onClick={() => openPluginDetail(item.id)}
                      >
                        <div className="ps-card-top">
                          <PluginIconTile name={pres.icon} accent={pres.accentColor} size="md" />
                          <div className="ps-card-head-copy">
                            <div className="ps-card-title-row">
                              <strong className="clamp-1">{resolvePluginText(item.displayName, lang) || item.id}</strong>
                              <span className={`pm-badge pm-badge--${item.trustTier}`}>{t(`plugins.tier.${item.trustTier}`)}</span>
                            </div>
                            <div className="ps-card-sub-meta">
                              <span>{categoryLabel(item.category)}</span>
                              {item.updateAvailable && (
                                <span className="pm-badge pm-badge--warn">
                                  {t('plugins.market.badge.updateAvailable', { version: item.latestVersion })}
                                </span>
                              )}
                              {incompatible && <span className="pm-badge pm-badge--danger">{t('plugins.market.badge.incompatible')}</span>}
                            </div>
                          </div>
                          <div onClick={(e) => e.stopPropagation()}>
                            <Switch
                              checked={item.enabled}
                              disabled={!liveOn || busyKey !== null || (!item.enabled && blockedRev)}
                              onChange={(next) => void handleToggleEnabled(item, next)}
                              label={resolvePluginText(item.displayName, lang) || item.id}
                            />
                          </div>
                        </div>
                        <p className="ps-card-tagline">{resolvePluginText(pres.tagline, lang)}</p>
                        {item.revocation && <p className="pm-err-text">{resolvePluginText(item.revocation.reason, lang)}</p>}
                        <div className="pm-card-actions" onClick={(e) => e.stopPropagation()}>
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={Settings}
                            onClick={() => openPluginDetail(item.id, 'config')}
                          >
                            {t('plugins.store.action.configure')}
                          </Button>
                          {item.updateAvailable && (
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={!liveOn || busyKey !== null || incompatible}
                              onClick={() => void openInstallPreview(item)}
                            >
                              {t('plugins.market.action.upgrade')}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Download}
                            disabled={!liveOn || busyKey !== null}
                            onClick={() => void handleExportMigration(item)}
                          >
                            {t('plugins.market.action.exportMigration')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Upload}
                            disabled={!liveOn || busyKey !== null}
                            onClick={() => {
                              setMigrationJson('')
                              setMigrationTarget(item)
                            }}
                          >
                            {t('plugins.market.action.importMigration')}
                          </Button>
                          <Button
                            size="sm"
                            variant={item.revocation?.severity === 'critical_malware' ? 'danger' : 'ghost'}
                            icon={Trash2}
                            data-testid={`pm-uninstall-btn-${item.id}`}
                            disabled={!liveOn || busyKey !== null}
                            onClick={() => {
                              setUninstallMode(item.revocation?.severity === 'critical_malware' ? 'purge' : 'keep_data')
                              setUninstallPurgeAck(false)
                              setUninstallTarget(item)
                            }}
                          >
                            {t(item.revocation?.severity === 'critical_malware' ? 'plugins.market.action.purgeArchived' : 'plugins.market.action.uninstall')}
                          </Button>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'archived' && renderArchivedPanel()}
          {tab === 'developer' && renderDeveloperPanel()}
        </>
      )}

      {/* ── Secondary Manage & Developer Drawer (for Store Mode `#/plugins`) ───────────────── */}
      <Overlay
        open={manageDrawerOpen}
        wide
        onClose={() => setManageDrawerOpen(false)}
        title={t('plugins.store.manageAndDev')}
        ariaLabel={t('plugins.store.manageAndDev')}
      >
        <div className="pm-modal-sheet" data-testid="ps-manage-drawer">
          <div className="pm-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              className="pm-tab"
              aria-selected={manageDrawerTab === 'archived'}
              onClick={() => setManageDrawerTab('archived')}
            >
              <Archive size={14} aria-hidden />
              <span>{t('plugins.market.tab.archived')}</span>
              <span className="pm-tab-count">{archivedItems.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              className="pm-tab"
              aria-selected={manageDrawerTab === 'developer'}
              onClick={() => setManageDrawerTab('developer')}
            >
              <FolderCode size={14} aria-hidden />
              <span>{t('plugins.market.tab.developer')}</span>
            </button>
          </div>
          {manageDrawerTab === 'archived' ? renderArchivedPanel() : renderDeveloperPanel()}
        </div>
      </Overlay>

      {/* ── Curated Scenario Bundle Modal ──────────────────────────────────────────────────── */}
      <PluginBundleModal
        bundle={activeBundle}
        catalog={allItems}
        liveOn={liveOn}
        busy={Boolean(busyKey && busyKey.startsWith('bundle:'))}
        onClose={() => setActiveBundle(null)}
        onApply={(b, ids, opts) => void handleApplyBundle(b, ids, opts)}
      />

      {/* ── Dependency Conflict Cascade Guard Dialog ───────────────────────────────────────── */}
      <PluginDependencyDialog
        conflict={depConflict}
        catalog={allItems}
        busy={busyKey !== null}
        onCancel={() => setDepConflict(null)}
        onConfirmCascade={(c) => {
          if (c.action === 'disable') {
            void handleToggleEnabled(c.target, false, { cascade: true })
          } else if (c.action === 'enable') {
            if (c.hasUninstalled) {
              setDepConflict(null)
              void openInstallPreview(c.target)
            } else {
              void handleToggleEnabled(c.target, true, { enableDependencies: true })
            }
          } else {
            void executeUninstall(c.target, c.mode ?? 'keep_data', true)
          }
        }}
      />

      {/* ── AI-Native Pre-Install Impact Preview Modal ─────────────────────────────────────── */}
      {previewData && (
        <PluginImpactPreviewModal
          key={`${previewData.pluginId}@${previewData.version}:${previewData.origin}`}
          preview={previewData}
          busy={busyKey === 'confirm-install'}
          repo={pendingInstall?.kind === 'catalog' ? pendingInstall.item.repo : pendingInstall?.kind === 'repo' ? pendingInstall.repo : null}
          homepage={pendingInstall?.kind === 'catalog' ? pendingInstall.item.homepage : null}
          onCancel={() => {
            if (busyKey === 'confirm-install') return
            setPreviewData(null)
            setPendingInstall(null)
          }}
          onConfirm={(opts) => void handleConfirmPreviewInstall(opts)}
        />
      )}

      {/* ── Confirmed Permanent Purge Dialog (Archived Data) ────────────────────────────────── */}
      <ConfirmDialog
        open={Boolean(purgeConfirmTarget)}
        danger
        title={t('plugins.market.purgeConfirmTitle', {
          name: purgeConfirmTarget ? (resolvePluginText(purgeConfirmTarget.displayName, lang) || purgeConfirmTarget.pluginId) : '',
        })}
        body={t('plugins.market.purgeConfirmBody', {
          pluginId: purgeConfirmTarget?.pluginId ?? '',
          bytes: purgeConfirmTarget ? formatStorageBytes(purgeConfirmTarget.storage.totalDiskBytes) : '0 B',
          rows: purgeConfirmTarget?.totalTableRows ?? 0,
        })}
        confirmLabel={t('plugins.market.action.purgeArchived')}
        cancelLabel={t('plugins.market.cancel')}
        onClose={() => {
          if (busyKey !== null) return
          setPurgeConfirmTarget(null)
        }}
        onConfirm={() => {
          if (purgeConfirmTarget) void executePurgeArchived(purgeConfirmTarget)
        }}
      />

      {/* ── Uninstall Modal (`keep_data` vs `purge`) ────────────────────────────────────────── */}
      <Overlay
        open={Boolean(uninstallTarget)}
        onClose={busyKey !== null ? () => {} : () => { setUninstallTarget(null); setUninstallPurgeAck(false) }}
        title={uninstallTarget ? t('plugins.market.uninstallTitle', { name: resolvePluginText(uninstallTarget.displayName, lang) || uninstallTarget.id }) : ''}
        ariaLabel={uninstallTarget ? t('plugins.market.uninstallTitle', { name: resolvePluginText(uninstallTarget.displayName, lang) || uninstallTarget.id }) : ''}
      >
        {uninstallTarget && (
          <div className="pm-modal-sheet" data-testid="pm-uninstall-modal">
            <div className="pm-modal-head">
              <code>{uninstallTarget.id}</code>
            </div>
            <div className="pm-modal-body">
              <label className={`pm-radio-card ${uninstallMode === 'keep_data' ? 'is-selected' : ''}`}>
                <input
                  type="radio"
                  name="uninstall-mode"
                  disabled={busyKey !== null}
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
                  name="uninstall-mode"
                  disabled={busyKey !== null}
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
                    disabled={busyKey !== null}
                    checked={uninstallPurgeAck}
                    onChange={(e) => setUninstallPurgeAck(e.target.checked)}
                  />
                  <span>{t('plugins.market.uninstallPurgeAck', { pluginId: uninstallTarget.id })}</span>
                </label>
              )}
            </div>
            <footer className="pm-modal-foot">
              <Button variant="ghost" disabled={busyKey !== null} onClick={() => { setUninstallTarget(null); setUninstallPurgeAck(false) }}>
                {t('plugins.market.cancel')}
              </Button>
              <Button
                variant={uninstallMode === 'purge' ? 'danger' : 'primary'}
                data-testid="pm-uninstall-confirm-btn"
                disabled={busyKey !== null || (uninstallMode === 'purge' && !uninstallPurgeAck)}
                onClick={() => void handleConfirmUninstall()}
              >
                {t('plugins.market.uninstallConfirm')}
              </Button>
            </footer>
          </div>
        )}
      </Overlay>

      {/* ── Symmetric Migration Import Modal ────────────────────────────────────────────────── */}
      <Overlay
        open={Boolean(migrationTarget)}
        onClose={busyKey !== null ? () => {} : () => setMigrationTarget(null)}
        title={migrationTarget ? t('plugins.market.migrationImportTitle', { pluginId: migrationTarget.id }) : ''}
        ariaLabel={migrationTarget ? t('plugins.market.migrationImportTitle', { pluginId: migrationTarget.id }) : ''}
      >
        {migrationTarget && (
          <div className="pm-modal-sheet" data-testid="pm-migration-import-modal">
            <div className="pm-modal-body">
              <label className="pm-file-btn">
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={busyKey !== null}
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null
                    e.currentTarget.value = ''
                    void handleJsonFileUpload(file, MAX_MIGRATION_CLIENT_BYTES, setMigrationJson)
                  }}
                />
                <span>{t('plugins.market.dev.loadJsonFile')}</span>
              </label>
              <textarea
                className="pm-textarea"
                disabled={busyKey !== null}
                value={migrationJson}
                onChange={(e) => setMigrationJson(e.target.value)}
                placeholder={t('plugins.market.migrationImportPh')}
              />
            </div>
            <footer className="pm-modal-foot">
              <Button variant="ghost" disabled={busyKey !== null} onClick={() => setMigrationTarget(null)}>
                {t('plugins.market.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={busyKey !== null || !migrationJson.trim()}
                onClick={() => void handleApplyMigrationImport()}
              >
                {t('plugins.market.migrationImportApply')}
              </Button>
            </footer>
          </div>
        )}
      </Overlay>
    </div>
  )
}
