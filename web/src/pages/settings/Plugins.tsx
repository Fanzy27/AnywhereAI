/**
 * In-App Plugin Marketplace (`#/settings/plugins`, `0.2.0` Phase 5).
 *
 * Four unified tabs:
 *  1. `Discover`            — 5 official built-ins, 2 flagship community plugins, & remote Registry catalog
 *  2. `Installed`           — Enable/disable toggles, update badges, kill-switch alerts, symmetric migration, & keep_data/purge uninstall
 *  3. `Archived Data`       — Visualized disk & table usage for uninstalled `keep_data` plugins + confirmed purge / restore
 *  4. `Developer & Sources` — Custom static Registry sources, `owner/repo[@tag]` preview+sideload, `.aaplug` upload, `AA_PLUGIN_DEV_DIRS` reload, & sanitized `anywhere-profile.json` export/import
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Cloud,
  Download,
  ExternalLink,
  FolderCode,
  PackageCheck,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { Button, ConfirmDialog, Overlay, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { useHub } from '../../lib/api/hub'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import {
  checkPluginRevocations,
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
  type MarketplaceDiscoverItemView,
  type MarketplaceDiscoverResponse,
  type PluginMigrationBundleView,
  type ProfileImportResultView,
} from '../../lib/api/plugins'
import { useUiContributions } from '../../kernel/uiRegistry'
import { errText } from '../../features/live/errors'
import { PluginImpactPreviewModal } from './PluginImpactPreviewModal'
import {
  buildOfflineDiscoverItems,
  encodeBytesToBase64Chunked,
  filterMarketplaceItems,
  MARKETPLACE_CATEGORIES,
  MARKETPLACE_TIERS,
  MAX_AAPLUG_CLIENT_BYTES,
  MAX_MIGRATION_CLIENT_BYTES,
  MAX_PROFILE_CLIENT_BYTES,
  REGISTRY_SUBMIT_URL,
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

export function PluginsMarketplace({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const hub = useHub()
  const uiContribs = useUiContributions()

  const activeHubKey = liveOn && hub ? `${hub.url}\0${hub.token}` : 'offline'

  const [tab, setTab] = useState<MarketplaceTabId>('discover')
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

  const filteredDiscover = useMemo(
    () => filterMarketplaceItems(allItems, { query, category, tier }),
    [allItems, query, category, tier],
  )

  const installedItems = useMemo(
    () => allItems.filter((it) => it.installed),
    [allItems],
  )

  const archivedItems = useMemo(
    () => archived?.items ?? [],
    [archived],
  )

  const activeRevocations = useMemo(
    () => discover?.revocations ?? [],
    [discover],
  )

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

  const handleConfirmPreviewInstall = async ({ confirmRisk }: { confirmRisk: boolean }) => {
    if (!pendingInstall || !liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = 'confirm-install'
    setBusyKey(myKey)
    try {
      if (pendingInstall.kind === 'catalog') {
        const it = pendingInstall.item
        const res = await installMarketplacePlugin({
          pluginId: it.id,
          ...(it.sourceId ? { sourceId: it.sourceId } : {}),
          version: it.latestVersion,
          confirmRisk,
        })
        if (!isSameHub(capturedKey)) return
        toast(t('plugins.market.toast.installed', { pluginId: res.plugin.pluginId, version: res.plugin.version }), { tone: 'ok' })
      } else if (pendingInstall.kind === 'repo') {
        const res = await sideloadPluginFromRepo({
          repoSpec: pendingInstall.repoSpec,
          confirmUntrusted: confirmRisk,
        })
        if (!isSameHub(capturedKey)) return
        setRepoSpec('')
        toast(t('plugins.market.toast.installed', { pluginId: res.plugin.pluginId, version: res.plugin.version }), { tone: 'ok' })
      } else {
        const res = await sideloadPluginFromArchive({
          archiveBase64: pendingInstall.archiveBase64,
          confirmUntrusted: confirmRisk,
        })
        if (!isSameHub(capturedKey)) return
        toast(t('plugins.market.toast.installed', { pluginId: res.plugin.pluginId, version: res.plugin.version }), { tone: 'ok' })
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

  const handleToggleEnabled = async (item: MarketplaceDiscoverItemView, nextEnabled: boolean) => {
    if (!liveOn || busyKey) return
    const capturedKey = activeHubKeyRef.current
    const myKey = `toggle:${item.id}`
    setBusyKey(myKey)
    try {
      if (nextEnabled) {
        await enablePlugin(item.id)
        if (!isSameHub(capturedKey)) return
        toast(t('plugins.market.toast.enabled', { pluginId: item.id }), { tone: 'ok' })
      } else {
        await disablePlugin(item.id)
        if (!isSameHub(capturedKey)) return
        toast(t('plugins.market.toast.disabled', { pluginId: item.id }), { tone: 'ok' })
      }
      await loadAll()
    } catch (e) {
      if (isSameHub(capturedKey)) toast(formatErr(e), { tone: 'danger' })
    } finally {
      if (isSameHub(capturedKey)) setBusyKey((cur) => (cur === myKey ? null : cur))
    }
  }

  const handleConfirmUninstall = async () => {
    if (!uninstallTarget || !liveOn || busyKey) return
    if (uninstallMode === 'purge' && !uninstallPurgeAck) return
    const capturedKey = activeHubKeyRef.current
    const target = uninstallTarget
    const mode = uninstallMode
    const myKey = `uninstall:${target.id}`
    setBusyKey(myKey)
    try {
      await uninstallPlugin(target.id, mode, undefined, { slug: target.slug })
      if (!isSameHub(capturedKey)) return
      toast(
        t(mode === 'purge' ? 'plugins.market.toast.uninstalledPurge' : 'plugins.market.toast.uninstalledKeep', {
          pluginId: target.id,
        }),
        { tone: 'ok' },
      )
      setUninstallTarget(null)
      setUninstallPurgeAck(false)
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

  // Always route GitHub owner/repo[@tag] sideloading through the AI-Native Impact Preview modal first!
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

  return (
    <div className="pm-root" data-testid="plugin-marketplace">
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

      {/* ── Tab 1: Discover ─────────────────────────────────────────────────────────────────── */}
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

          {filteredDiscover.length === 0 ? (
            <p className="pm-muted" data-testid="pm-discover-empty">{t('plugins.market.emptyDiscover')}</p>
          ) : (
            <div className="pm-grid">
              {filteredDiscover.map((item) => {
                const blockedRev = isRevokedBlocked(item)
                const incompatible = item.compatibleWithHost === false
                return (
                  <article
                    key={item.id}
                    className={`pm-card ${item.revocation ? 'is-revoked' : ''}`}
                    data-testid={`pm-card-${item.id}`}
                  >
                    <div className="pm-card-head">
                      <div className="pm-card-title">
                        <strong>{resolvePluginText(item.displayName, lang) || item.id}</strong>
                        <code>{item.id} · v{item.latestVersion}</code>
                      </div>
                      <div className="pm-badges">
                        <span className={`pm-badge pm-badge--${item.trustTier}`}>
                          {t(`plugins.tier.${item.trustTier}`)}
                        </span>
                        {item.origin === 'builtin' && (
                          <span className="pm-badge pm-badge--official">{t('plugins.market.badge.builtin')}</span>
                        )}
                        {item.origin === 'featured' && (
                          <span className="pm-badge pm-badge--verified">{t('plugins.market.badge.featured')}</span>
                        )}
                        {item.origin === 'registry' && (
                          <span className="pm-badge pm-badge--official">{t('plugins.market.badge.registry')}</span>
                        )}
                        {item.sideloaded && (
                          <span className="pm-badge pm-badge--warn">{t('plugins.market.badge.sideloaded')}</span>
                        )}
                      </div>
                    </div>
                    <p className="pm-desc">{resolvePluginText(item.description, lang)}</p>
                    <div className="pm-badges">
                      <span className="pm-pill">{categoryLabel(item.category)}</span>
                      <span className={`pm-pill ${item.capabilityTier === 'high_risk_human_gate' ? 'pm-pill--warn' : 'pm-pill--info'}`}>
                        {t(item.capabilityTier === 'high_risk_human_gate' ? 'plugins.market.badge.highRisk' : 'plugins.market.badge.lowRisk')}
                      </span>
                      {item.origin !== 'builtin' && (
                        <span className={`pm-badge ${item.reviewed ? 'pm-badge--verified' : ''}`}>
                          {t(item.reviewed ? 'plugins.market.badge.reviewed' : 'plugins.market.badge.unreviewed')}
                        </span>
                      )}
                      {incompatible && (
                        <span className="pm-badge pm-badge--danger">{t('plugins.market.badge.incompatible')}</span>
                      )}
                      {item.installed && (
                        <span className={`pm-badge ${item.enabled ? 'pm-badge--ok' : ''}`}>
                          {t(item.enabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                        </span>
                      )}
                      {item.updateAvailable && (
                        <span className="pm-badge pm-badge--warn">
                          {t('plugins.market.badge.updateAvailable', { version: item.latestVersion })}
                        </span>
                      )}
                      {item.revocation && (
                        <span className="pm-badge pm-badge--danger">
                          {t('plugins.market.badge.revoked')}: {severityLabel(item.revocation.severity)}
                        </span>
                      )}
                    </div>
                    <div className="pm-card-actions">
                      {!item.installed ? (
                        <Button
                          size="sm"
                          variant="primary"
                          data-testid={`pm-install-btn-${item.id}`}
                          disabled={!liveOn || busyKey !== null || incompatible || blockedRev}
                          onClick={() => void openInstallPreview(item)}
                        >
                          {t(item.origin === 'builtin' ? 'plugins.market.action.reinstall' : 'plugins.market.action.install')}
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
                          label={t(item.enabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                        />
                      )}
                      {item.installed && (
                        <Button
                          size="sm"
                          variant={item.revocation?.severity === 'critical_malware' ? 'danger' : 'ghost'}
                          disabled={!liveOn || busyKey !== null}
                          onClick={() => {
                            setUninstallMode(item.revocation?.severity === 'critical_malware' ? 'purge' : 'keep_data')
                            setUninstallPurgeAck(false)
                            setUninstallTarget(item)
                          }}
                        >
                          {t(item.revocation?.severity === 'critical_malware' ? 'plugins.market.action.purgeArchived' : 'plugins.market.action.uninstall')}
                        </Button>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* ── Tab 2: Installed ────────────────────────────────────────────────────────────────── */}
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
            <div className="pm-grid">
              {installedItems.map((item) => {
                const blockedRev = isRevokedBlocked(item)
                const incompatible = item.compatibleWithHost === false
                return (
                  <article
                    key={item.id}
                    className={`pm-card ${item.revocation ? 'is-revoked' : ''}`}
                    data-testid={`pm-installed-card-${item.id}`}
                  >
                    <div className="pm-card-head">
                      <div className="pm-card-title">
                        <strong>{resolvePluginText(item.displayName, lang) || item.id}</strong>
                        <code>{item.id} · v{item.installedVersion ?? item.version}</code>
                      </div>
                      <Switch
                        checked={item.enabled}
                        disabled={!liveOn || busyKey !== null || (!item.enabled && blockedRev)}
                        onChange={(next) => void handleToggleEnabled(item, next)}
                        label={t(item.enabled ? 'plugins.market.badge.enabled' : 'plugins.market.badge.disabled')}
                      />
                    </div>
                    <div className="pm-badges">
                      <span className={`pm-badge pm-badge--${item.trustTier}`}>{t(`plugins.tier.${item.trustTier}`)}</span>
                      {item.sideloaded && <span className="pm-badge pm-badge--warn">{t('plugins.market.badge.sideloaded')}</span>}
                      {incompatible && <span className="pm-badge pm-badge--danger">{t('plugins.market.badge.incompatible')}</span>}
                      {item.updateAvailable && (
                        <span className="pm-badge pm-badge--warn">
                          {t('plugins.market.badge.updateAvailable', { version: item.latestVersion })}
                        </span>
                      )}
                      {item.revocation && (
                        <span className="pm-badge pm-badge--danger">
                          {t('plugins.market.badge.revoked')}: {severityLabel(item.revocation.severity)}
                        </span>
                      )}
                    </div>
                    {item.revocation && (
                      <p className="pm-desc">{resolvePluginText(item.revocation.reason, lang)}</p>
                    )}
                    <div className="pm-card-actions">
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
                        variant="secondary"
                        icon={Download}
                        disabled={!liveOn || busyKey !== null}
                        onClick={() => void handleExportMigration(item)}
                      >
                        {t('plugins.market.action.exportMigration')}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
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

      {/* ── Tab 3: Archived Data (`keep_data`) ──────────────────────────────────────────────── */}
      {tab === 'archived' && (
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
      )}

      {/* ── Tab 4: Developer & Sources ──────────────────────────────────────────────────────── */}
      {tab === 'developer' && (
        <div className="pm-dev-stack" data-testid="pm-panel-developer">
          {/* 4.1 Custom Registry Sources */}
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

          {/* 4.2 GitHub owner/repo[@tag] Sideload (Preview-first!) */}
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

          {/* 4.3 Local .aaplug Package Install */}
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

          {/* 4.4 AA_PLUGIN_DEV_DIRS Hot Reload */}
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

          {/* 4.5 Sanitized anywhere-profile.json Export / Import */}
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
      )}

      {/* ── AI-Native Pre-Install Impact Preview Modal (keyed per target so riskChecked never leaks) ── */}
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
