import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Settings } from 'lucide-react'
import { Check, Plus, Search, X } from '../../ui/icons'
import { AutoGrowTextarea, Button, IconButton, Overlay, SelectField, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import type { McpParsedCandidate, McpServerCreate, McpServerSummary, McpServerView } from '../../data/types'
import {
  MCP_CATALOG,
  MCP_CATALOG_CATEGORIES,
  findCatalogServer,
  mcpApi,
  mcpCatalogArgs,
  mcpCatalogUrl,
  slugifyMcpName,
  type McpCatalogCategory,
  type McpCatalogPreset,
} from '../../lib/api/mcp'
import { getMcpStore } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import { McpAppIcon } from './McpAppIcon'
import {
  McpServerForm,
  buildPayloadFromDraft,
  emptyMcpFormDraft,
  formatArgsText,
  validateMcpDraft,
  type McpServerFormDraft,
} from './McpServerForm'
import './mcp.css'

type ModalView = 'catalog' | 'custom'

const SECTION_PREVIEW_COUNT = 6

export function presetRequiresConfig(preset: McpCatalogPreset): boolean {
  return Boolean(
    preset.variable ||
      preset.authType === 'bearer' ||
      preset.authType === 'api_key' ||
      preset.authType === 'headers' ||
      (preset.envKeys && preset.envKeys.length > 0),
  )
}

export function draftFromCatalogPreset(
  preset: McpCatalogPreset,
  takenSlugs: ReadonlySet<string>,
): McpServerFormDraft {
  const slug = takenSlugs.has(preset.slug.toLowerCase()) ? slugifyMcpName(preset.slug, takenSlugs) : preset.slug
  return emptyMcpFormDraft({
    name: preset.name,
    slug,
    slugTouched: true,
    transport: preset.transport,
    url: preset.url ?? '',
    command: preset.command ?? '',
    argsText: formatArgsText(preset.args ?? []),
    authType: preset.transport === 'stdio' ? 'none' : preset.authType,
    apiKeyHeader: preset.authConfig?.apiKeyHeader ?? 'X-API-Key',
    apiKeyPrefix: preset.authConfig?.apiKeyPrefix ?? '',
    headers: (preset.headers ?? []).map((h, idx) => ({
      id: `preset_hdr_${idx}`,
      key: h.key,
      value: h.prefix ?? '',
      configured: false,
      dirty: true,
    })),
    env: (preset.envKeys ?? []).map((key, idx) => ({
      id: `preset_env_${idx}`,
      key,
      value: '',
      configured: false,
      dirty: true,
    })),
  })
}

export type InitialPresetState =
  | { view: 'catalog'; varPreset: McpCatalogPreset; varValue: string; draft: McpServerFormDraft }
  | { view: 'custom'; varPreset: null; varValue: ''; draft: McpServerFormDraft }
  | { view: 'catalog'; varPreset: null; varValue: ''; draft: McpServerFormDraft }

export function resolveInitialPresetState(
  preset: McpCatalogPreset | null | undefined,
  takenSlugs: ReadonlySet<string>,
): InitialPresetState {
  if (preset?.variable) {
    return {
      view: 'catalog',
      varPreset: preset,
      varValue: preset.variable.defaultValue,
      draft: emptyMcpFormDraft(),
    }
  }
  if (preset && presetRequiresConfig(preset)) {
    return {
      view: 'custom',
      varPreset: null,
      varValue: '',
      draft: draftFromCatalogPreset(preset, takenSlugs),
    }
  }
  return {
    view: 'catalog',
    varPreset: null,
    varValue: '',
    draft: emptyMcpFormDraft(),
  }
}

function draftFromCandidate(c: McpParsedCandidate, takenSlugs: ReadonlySet<string>): McpServerFormDraft {
  const slug = takenSlugs.has(c.slug.toLowerCase()) ? slugifyMcpName(c.slug, takenSlugs) : c.slug
  return emptyMcpFormDraft({
    name: c.name,
    slug,
    slugTouched: true,
    enabled: c.disabled !== true,
    transport: c.transport,
    url: c.url ?? '',
    command: c.command ?? '',
    argsText: formatArgsText(c.args),
    cwd: c.cwd ?? '',
    authType: c.transport === 'stdio' ? 'none' : (c.authType ?? 'none'),
    apiKeyHeader: c.authConfig?.apiKeyHeader ?? 'X-API-Key',
    apiKeyPrefix: c.authConfig?.apiKeyPrefix ?? '',
    bearerValue: c.bearerToken ?? '',
    headers: (c.headers ?? []).map((h, i) => ({
      id: `p_hdr_${i}`,
      key: h.key,
      value: h.value,
      configured: false,
      dirty: true,
    })),
    env: (c.env ?? []).map((e, i) => ({
      id: `p_env_${i}`,
      key: e.key,
      value: e.value,
      configured: false,
      dirty: true,
    })),
    oauthMode: c.authConfig?.oauthMode ?? 'auto',
    clientId: c.authConfig?.clientId ?? '',
    scopesText: (c.authConfig?.scopes ?? []).join(' '),
    authorizationServer: c.authConfig?.authorizationServer ?? '',
    resource: c.authConfig?.resource ?? '',
  })
}

export function McpAddModal({
  open,
  servers,
  onClose,
  onCreated,
  onOpenServer,
  initialPreset,
  targetAgentId,
  targetAgentName,
  boundServerIds,
  onToggleAgentBinding,
  onOpenSettings,
}: {
  open: boolean
  servers: readonly McpServerSummary[]
  onClose: () => void
  onCreated: (server: McpServerView, opts?: { startOAuth?: boolean }) => void
  onOpenServer?: (serverId: string) => void
  /** Optional catalog preset to pre-select on open (e.g. from Settings quick-connect). */
  initialPreset?: McpCatalogPreset | null
  /** Agent to auto-bind newly added servers to (defaults to `chief` / Anywhere). */
  targetAgentId?: string
  targetAgentName?: string
  /** When opened in per-Bot context (e.g. Chat), reflects which servers are currently bound to that Bot. */
  boundServerIds?: ReadonlySet<string>
  /** Optional handler to bind/unbind an already-configured server for `targetAgentId` in 1 click. */
  onToggleAgentBinding?: (server: McpServerSummary, nextEnabled: boolean) => Promise<void> | void
  /** Optional shortcut to Settings > MCP Servers (used when launched from Chat). */
  onOpenSettings?: () => void
}) {
  const t = useT()
  const { toast } = useStore()

  const takenSlugs = useMemo(
    () => new Set(servers.map((s) => s.slug.toLowerCase())),
    [servers],
  )
  const takenSlugsRef = useRef(takenSlugs)
  takenSlugsRef.current = takenSlugs
  const initialPresetRef = useRef(initialPreset)
  initialPresetRef.current = initialPreset
  const initialPresetId = initialPreset?.id ?? null

  const [initialState] = useState<InitialPresetState>(() =>
    resolveInitialPresetState(open ? initialPreset : null, takenSlugs),
  )

  const [view, setView] = useState<ModalView>(initialState.view)
  const [catQuery, setCatQuery] = useState('')
  const [expandedCats, setExpandedCats] = useState<Record<string, boolean>>({})
  const [varPreset, setVarPreset] = useState<McpCatalogPreset | null>(initialState.varPreset)
  const [varValue, setVarValue] = useState(initialState.varValue)
  const [busyId, setBusyId] = useState<string | null>(null)

  const [pasteInput, setPasteInput] = useState('')
  const [parsing, setParsing] = useState(false)
  const [parseErr, setParseErr] = useState('')
  const [parsedList, setParsedList] = useState<McpParsedCandidate[] | null>(null)
  const [parsedSelected, setParsedSelected] = useState<string[]>([])
  const [pendingCandidate, setPendingCandidate] = useState<McpParsedCandidate | null>(null)

  const [draft, setDraft] = useState<McpServerFormDraft>(initialState.draft)
  const [formDirty, setFormDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState('')

  const effectiveAgentId = targetAgentId ?? 'chief'
  const effectiveAgentName = targetAgentName ?? 'Anywhere'
  const isAgentScoped = Boolean(targetAgentId && boundServerIds)

  const applyModalState = (preset: McpCatalogPreset | null | undefined, currentTakenSlugs: ReadonlySet<string>) => {
    const next = resolveInitialPresetState(preset, currentTakenSlugs)
    setView(next.view)
    setCatQuery('')
    setVarPreset(next.varPreset)
    setVarValue(next.varValue)
    setBusyId(null)
    setPasteInput('')
    setParseErr('')
    setParsedList(null)
    setParsedSelected([])
    setPendingCandidate(null)
    setDraft(next.draft)
    setFormDirty(false)
    setSaveErr('')
  }

  const lastSyncedRef = useRef<{ open: boolean; presetId: string | null }>({
    open,
    presetId: open ? initialPresetId : null,
  })

  useEffect(() => {
    const targetPresetId = open ? initialPresetId : null
    if (lastSyncedRef.current.open === open && lastSyncedRef.current.presetId === targetPresetId) {
      return
    }
    lastSyncedRef.current = { open, presetId: targetPresetId }
    if (open) {
      applyModalState(initialPresetRef.current, takenSlugsRef.current)
    } else {
      applyModalState(null, takenSlugsRef.current)
    }
  }, [open, initialPresetId])

  const customServers = useMemo(() => {
    const q = catQuery.trim().toLowerCase()
    const matchedIds = new Set(
      MCP_CATALOG.map((p) => findCatalogServer(p, servers)?.id).filter((id): id is string => Boolean(id)),
    )
    return servers.filter((srv) => {
      if (matchedIds.has(srv.id)) return false
      if (!q) return true
      return (
        srv.name.toLowerCase().includes(q) ||
        srv.slug.toLowerCase().includes(q) ||
        (srv.url ?? '').toLowerCase().includes(q)
      )
    })
  }, [catQuery, servers])

  const sections = useMemo(() => {
    const q = catQuery.trim().toLowerCase()
    const out: { category: McpCatalogCategory; items: McpCatalogPreset[] }[] = []
    for (const category of MCP_CATALOG_CATEGORIES) {
      const items = MCP_CATALOG.filter((p) => {
        if (p.category !== category) return false
        if (!q) return true
        const desc = t(p.descKey).toLowerCase()
        const kw = (p.keywords ?? []).some((k) => k.toLowerCase().includes(q))
        return p.name.toLowerCase().includes(q) || p.slug.includes(q) || desc.includes(q) || kw
      })
      if (items.length > 0) out.push({ category, items })
    }
    return out
  }, [catQuery, t])

  const resetAndClose = () => {
    applyModalState(null, takenSlugs)
    onClose()
  }

  const autoBindAndProbe = async (created: McpServerView, startOAuth: boolean) => {
    const st = getMcpStore().getState()
    if (effectiveAgentId) {
      await st.upsertBinding(created.id, effectiveAgentId, { enabled: true }).catch(() => undefined)
    }
    if (!startOAuth && created.authType === 'none' && created.transport !== 'stdio') {
      void st.testServer(created.id).catch(() => undefined)
    }
  }

  const createFromInput = async (input: McpServerCreate, startOAuth = false, presetKey?: string) => {
    setSaving(true)
    if (presetKey) setBusyId(presetKey)
    setSaveErr('')
    try {
      const created = await getMcpStore().getState().createServer(input)
      await autoBindAndProbe(created, startOAuth)
      if (!startOAuth) {
        toast(t('mcp.addModal.connectedToast', { name: created.name, agent: effectiveAgentName }), { tone: 'ok' })
      }
      onCreated(created, { startOAuth })
      resetAndClose()
    } catch (e) {
      setSaveErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'))
    } finally {
      setSaving(false)
      setBusyId(null)
    }
  }

  const handlePresetClick = async (preset: McpCatalogPreset) => {
    if (saving || busyId) return
    const existing = findCatalogServer(preset, servers)

    if (existing) {
      if (isAgentScoped && onToggleAgentBinding && boundServerIds) {
        const currentlyBound = boundServerIds.has(existing.id)
        if (!currentlyBound) {
          setBusyId(preset.id)
          setSaveErr('')
          try {
            await onToggleAgentBinding(existing, true)
            toast(t('mcp.addModal.boundToast', { name: existing.name, agent: effectiveAgentName }), { tone: 'ok' })
          } catch (e) {
            setSaveErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'))
          } finally {
            setBusyId(null)
          }
          return
        }
        // Already bound for this bot: allow quick toggle off or open settings
        setBusyId(preset.id)
        try {
          await onToggleAgentBinding(existing, false)
        } catch (e) {
          setSaveErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'))
        } finally {
          setBusyId(null)
        }
        return
      }
      resetAndClose()
      onOpenServer?.(existing.id)
      return
    }

    if (preset.variable) {
      setVarPreset(preset)
      setVarValue(preset.variable.defaultValue)
      setSaveErr('')
      return
    }

    if (presetRequiresConfig(preset)) {
      setDraft(draftFromCatalogPreset(preset, takenSlugs))
      setFormDirty(false)
      setSaveErr('')
      setView('custom')
      return
    }

    const slug = takenSlugs.has(preset.slug) ? slugifyMcpName(preset.slug, takenSlugs) : preset.slug
    await createFromInput(
      {
        slug,
        name: preset.name,
        enabled: true,
        transport: preset.transport,
        ...(preset.url ? { url: preset.url } : {}),
        ...(preset.command ? { command: preset.command } : {}),
        args: [...(preset.args ?? [])],
        authType: preset.authType,
        authConfig: preset.authConfig ?? {},
      },
      preset.authType === 'oauth2',
      preset.id,
    )
  }

  const confirmVariablePreset = () => {
    if (!varPreset) return
    const slug = takenSlugs.has(varPreset.slug) ? slugifyMcpName(varPreset.slug, takenSlugs) : varPreset.slug
    const isStdio = varPreset.transport === 'stdio'
    const url = isStdio ? undefined : mcpCatalogUrl(varPreset, varValue)
    const args = isStdio ? mcpCatalogArgs(varPreset, varValue) : []
    void createFromInput(
      {
        slug,
        name: varPreset.name,
        enabled: true,
        transport: varPreset.transport,
        ...(url ? { url } : {}),
        ...(isStdio && varPreset.command ? { command: varPreset.command } : {}),
        args,
        authType: varPreset.authType,
        authConfig: varPreset.authConfig ?? {},
      },
      varPreset.authType === 'oauth2',
      varPreset.id,
    )
  }

  const runParse = async (raw: string) => {
    const text = raw.trim()
    if (!text) return
    setParsing(true)
    setParseErr('')
    setParsedList(null)
    setPendingCandidate(null)
    try {
      const res = await mcpApi.parse(text)
      if (res.servers.length === 0) {
        setParseErr(t('mcp.addModal.parseFail', { error: res.warnings[0] ?? 'empty' }))
        return
      }
      if (res.servers.length === 1) {
        const cand = res.servers[0]!
        if (formDirty) {
          setPendingCandidate(cand)
        } else {
          setDraft(draftFromCandidate(cand, takenSlugs))
          setFormDirty(false)
        }
      } else {
        setParsedList(res.servers)
        setParsedSelected(
          res.servers
            .filter((s) => !takenSlugs.has(s.slug.toLowerCase()))
            .map((s) => s.slug),
        )
      }
    } catch (e) {
      setParseErr(
        t('mcp.addModal.parseFail', {
          error: isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'),
        }),
      )
    } finally {
      setParsing(false)
    }
  }

  const addSelectedParsed = async () => {
    if (!parsedList || parsedSelected.length === 0 || saving) return
    setSaving(true)
    setSaveErr('')
    let firstCreated: McpServerView | null = null
    let oauthCandidate: McpServerView | null = null
    const used = new Set(takenSlugs)
    try {
      for (const cand of parsedList) {
        if (!parsedSelected.includes(cand.slug)) continue
        const slug = used.has(cand.slug.toLowerCase()) ? slugifyMcpName(cand.slug, used) : cand.slug
        used.add(slug.toLowerCase())
        const payload = buildPayloadFromDraft(draftFromCandidate({ ...cand, slug }, new Set()), false, false)
        const created = await getMcpStore().getState().createServer(payload as McpServerCreate)
        await autoBindAndProbe(created, created.authType === 'oauth2')
        if (!firstCreated) firstCreated = created
        if (!oauthCandidate && created.authType === 'oauth2') oauthCandidate = created
      }
      if (firstCreated) {
        if (!oauthCandidate) {
          toast(t('mcp.addModal.connectedToast', { name: firstCreated.name, agent: effectiveAgentName }), { tone: 'ok' })
        }
        onCreated(oauthCandidate ?? firstCreated, { startOAuth: Boolean(oauthCandidate) })
        resetAndClose()
      }
    } catch (e) {
      setSaveErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'))
    } finally {
      setSaving(false)
    }
  }

  const saveSingleCustom = async (startOAuth: boolean) => {
    const err = validateMcpDraft(draft, t)
    if (err) {
      setSaveErr(err)
      return
    }
    const payload = buildPayloadFromDraft(draft, false, false) as McpServerCreate
    await createFromInput(payload, startOAuth && payload.authType === 'oauth2')
  }

  const renameParsedCandidate = (oldSlug: string) => {
    if (!parsedList) return
    const nextTaken = new Set(takenSlugs)
    for (const item of parsedList) {
      if (item.slug !== oldSlug) nextTaken.add(item.slug.toLowerCase())
    }
    const newSlug = slugifyMcpName(oldSlug, nextTaken)
    setParsedList(parsedList.map((c) => (c.slug === oldSlug ? { ...c, slug: newSlug } : c)))
    setParsedSelected((sel) =>
      sel.includes(oldSlug) ? sel.map((s) => (s === oldSlug ? newSlug : s)) : [...sel, newSlug],
    )
    toast(t('mcp.addModal.multiAutoSlug', { slug: newSlug }))
  }

  const modalAriaLabel = isAgentScoped
    ? t('mcp.addModal.titleForAgent', { name: effectiveAgentName })
    : t('mcp.addModal.title')

  const searching = catQuery.trim().length > 0

  return (
    <Overlay open={open} onClose={() => !saving && resetAndClose()} ariaLabel={modalAriaLabel} wide>
      <div className="mcp-modal-wrap">
        {/* Lightweight GrokBot-style top bar: search pill + custom MCP pill + close */}
        <div className="mcp-modal-bar">
          {view === 'catalog' && !varPreset ? (
            <div className="mcp-modal-search">
              <Search size={15} className="mcp-modal-search-ic" aria-hidden />
              <input
                className="mcp-modal-search-input"
                value={catQuery}
                data-autofocus
                placeholder={t('mcp.addModal.catalogSearchPh')}
                aria-label={t('mcp.addModal.catalogSearchPh')}
                onChange={(e) => setCatQuery(e.target.value)}
              />
              {catQuery && (
                <button
                  type="button"
                  className="mcp-modal-search-clear"
                  aria-label={t('common.close')}
                  onClick={() => setCatQuery('')}
                >
                  <X size={13} aria-hidden />
                </button>
              )}
            </div>
          ) : (
            <div className="row gap-2 grow">
              <button
                type="button"
                className="mcp-modal-pill-btn"
                disabled={saving}
                onClick={() => { setVarPreset(null); setView('catalog'); setSaveErr('') }}
              >
                <ArrowLeft size={14} aria-hidden />
                <span>{t('mcp.addModal.backCatalog')}</span>
              </button>
            </div>
          )}

          {view === 'catalog' && !varPreset && (
            <button
              type="button"
              className="mcp-modal-pill-btn"
              disabled={saving}
              onClick={() => { setView('custom'); setSaveErr('') }}
            >
              <Plus size={14} aria-hidden />
              <span>{t('mcp.addModal.customPill')}</span>
            </button>
          )}

          {onOpenSettings && (
            <button
              type="button"
              className="mcp-modal-pill-btn"
              disabled={saving}
              onClick={() => { resetAndClose(); onOpenSettings() }}
            >
              <Settings size={14} aria-hidden />
              <span>{t('mcp.chat.openSettings')}</span>
            </button>
          )}

          <IconButton icon={X} label={t('common.close')} onClick={() => !saving && resetAndClose()} />
        </div>

        {isAgentScoped && view === 'catalog' && !varPreset && (
          <div className="mcp-modal-context">
            <span>{t('mcp.addModal.titleForAgent', { name: effectiveAgentName })}</span>
            <span>{t('mcp.addModal.catAdded', { n: boundServerIds?.size ?? 0 })}</span>
          </div>
        )}

        {saveErr && view === 'catalog' && !varPreset && (
          <div className="mcp-err-box" role="alert">{saveErr}</div>
        )}

        {/* ── Catalog View (Grouped borderless 2-column rows with brand icons) ── */}
        {view === 'catalog' && !varPreset && (
          <div className="mcp-catalog-scroll">
            {customServers.length > 0 && (
              <section className="mcp-cat-section" aria-label={t('mcp.addModal.customPill')}>
                <div className="mcp-cat-head">
                  <h4 className="mcp-cat-title">{t('mcp.addModal.customPill')}</h4>
                </div>
                <div className="mcp-app-grid">
                  {customServers.map((srv) => {
                    const bound = isAgentScoped ? Boolean(boundServerIds?.has(srv.id)) : true
                    return (
                      <div key={srv.id} className="mcp-app-row">
                        <McpAppIcon item={srv} size="lg" />
                        <div className="mcp-app-info">
                          <span className="mcp-app-name" title={srv.name}>{srv.name}</span>
                          <p className="mcp-app-desc" title={srv.url || srv.command || srv.slug}>
                            {srv.url || (srv.command ? `${srv.command} ${srv.args.join(' ')}` : srv.slug)}
                          </p>
                        </div>
                        <div className="mcp-app-act">
                          {bound ? (
                            <button
                              type="button"
                              className="mcp-app-connected"
                              disabled={saving || busyId === srv.id}
                              onClick={() => {
                                if (isAgentScoped && onToggleAgentBinding) {
                                  setBusyId(srv.id)
                                  Promise.resolve(onToggleAgentBinding(srv, false)).finally(() => setBusyId(null))
                                } else {
                                  resetAndClose()
                                  onOpenServer?.(srv.id)
                                }
                              }}
                            >
                              <Check size={14} strokeWidth={2.2} aria-hidden />
                              <span>{t('mcp.addModal.connected')}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="mcp-app-btn"
                              disabled={saving || busyId === srv.id}
                              onClick={() => {
                                if (onToggleAgentBinding) {
                                  setBusyId(srv.id)
                                  Promise.resolve(onToggleAgentBinding(srv, true))
                                    .then(() => toast(t('mcp.addModal.boundToast', { name: srv.name, agent: effectiveAgentName }), { tone: 'ok' }))
                                    .finally(() => setBusyId(null))
                                }
                              }}
                            >
                              {t('mcp.addModal.bind')}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {sections.length === 0 && customServers.length === 0 ? (
              <p className="settings-hint" style={{ padding: 'var(--s6) var(--s2)', textAlign: 'center' }}>
                {t('mcp.addModal.presetEmpty')}
              </p>
            ) : (
              sections.map(({ category, items }) => {
                const isExpanded = searching || Boolean(expandedCats[category])
                const hasMore = !searching && items.length > SECTION_PREVIEW_COUNT
                const visible = isExpanded ? items : items.slice(0, SECTION_PREVIEW_COUNT)

                return (
                  <section key={category} className="mcp-cat-section" aria-label={t(`mcp.addModal.category.${category}`)}>
                    <div className="mcp-cat-head">
                      <h4 className="mcp-cat-title">{t(`mcp.addModal.category.${category}`)}</h4>
                      {hasMore && (
                        <button
                          type="button"
                          className="mcp-cat-more"
                          onClick={() =>
                            setExpandedCats((cur) => ({ ...cur, [category]: !cur[category] }))
                          }
                        >
                          {isExpanded ? t('mcp.addModal.showLess') : t('mcp.addModal.viewAll')}
                        </button>
                      )}
                    </div>

                    <div className="mcp-app-grid">
                      {visible.map((preset) => {
                        const existing = findCatalogServer(preset, servers)
                        const isConnected = existing
                          ? (isAgentScoped ? Boolean(boundServerIds?.has(existing.id)) : true)
                          : false
                        const isExistingUnbound = Boolean(existing && isAgentScoped && !isConnected)
                        const isRowBusy = busyId === preset.id

                        return (
                          <div key={preset.id} className="mcp-app-row">
                            <McpAppIcon item={preset} size="lg" />
                            <div className="mcp-app-info">
                              <span className="mcp-app-name" title={preset.name}>{preset.name}</span>
                              <p className="mcp-app-desc" title={t(preset.descKey)}>{t(preset.descKey)}</p>
                            </div>
                            <div className="mcp-app-act">
                              {isConnected ? (
                                <button
                                  type="button"
                                  className="mcp-app-connected"
                                  disabled={saving || isRowBusy}
                                  onClick={() => void handlePresetClick(preset)}
                                >
                                  <Check size={14} strokeWidth={2.2} aria-hidden />
                                  <span>{t('mcp.addModal.connected')}</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="mcp-app-btn"
                                  disabled={saving || isRowBusy}
                                  onClick={() => void handlePresetClick(preset)}
                                >
                                  {isRowBusy
                                    ? '…'
                                    : isExistingUnbound
                                      ? t('mcp.addModal.bind')
                                      : t('mcp.addModal.connect')}
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )
              })
            )}
          </div>
        )}

        {/* ── Variable Preset Config Step (e.g. Obsidian vault path, Feishu/Zoom/Datadog region) ── */}
        {view === 'catalog' && varPreset && varPreset.variable && (
          <div className="stack gap-3">
            <div className="mcp-var-head">
              <McpAppIcon item={varPreset} size="lg" />
              <div className="stack">
                <h4>{t('mcp.addModal.varTitle', { name: varPreset.name })}</h4>
                <p className="mcp-catalog-desc">{t(varPreset.descKey)}</p>
              </div>
            </div>
            {varPreset.variable.choices ? (
              <div className="mcp-field">
                <label className="field-label" htmlFor="mcp-var-select">{t(varPreset.variable.labelKey)}</label>
                <SelectField
                  id="mcp-var-select"
                  value={varValue}
                  disabled={saving}
                  ariaLabel={t(varPreset.variable.labelKey)}
                  sheetTitle={t(varPreset.variable.labelKey)}
                  options={varPreset.variable.choices.map((c) => ({
                    value: c.value,
                    label: c.name,
                    hint: `${c.place} (${c.value})`,
                  }))}
                  onChange={setVarValue}
                />
              </div>
            ) : (
              <div className="mcp-field">
                <label className="field-label" htmlFor="mcp-var-input">{t(varPreset.variable.labelKey)}</label>
                <input
                  id="mcp-var-input"
                  className="input"
                  value={varValue}
                  disabled={saving}
                  placeholder={varPreset.variable.placeholder}
                  onChange={(e) => setVarValue(e.target.value)}
                />
                {varPreset.variable.hintKey && <span className="field-hint">{t(varPreset.variable.hintKey)}</span>}
              </div>
            )}
            <code className="mcp-tool-code">
              {varPreset.transport === 'stdio'
                ? `${varPreset.command ?? ''} ${mcpCatalogArgs(varPreset, varValue).join(' ')}`
                : mcpCatalogUrl(varPreset, varValue)}
            </code>
            {saveErr && <div className="mcp-err-box" role="alert">{saveErr}</div>}
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button type="button" variant="ghost" disabled={saving} onClick={() => setVarPreset(null)}>
                {t('mcp.addModal.varBack')}
              </Button>
              <Button type="button" variant="primary" disabled={saving} onClick={confirmVariablePreset}>
                {saving ? t('mcp.addModal.saving') : t('mcp.addModal.connect')}
              </Button>
            </div>
          </div>
        )}

        {/* ── Custom / Smart Paste View ── */}
        {view === 'custom' && (
          <div className={cx('stack gap-4')}>
            <div className="mcp-field">
              <label className="field-label" htmlFor="mcp-smart-paste">{t('mcp.addModal.pasteLabel')}</label>
              <AutoGrowTextarea
                id="mcp-smart-paste"
                className="textarea"
                minRows={3}
                value={pasteInput}
                disabled={parsing || saving}
                placeholder={t('mcp.addModal.pastePh')}
                onChange={(e) => setPasteInput(e.target.value)}
                onPaste={(e) => {
                  const pasted = e.clipboardData.getData('text')
                  if (pasted && !pasteInput.trim()) {
                    setTimeout(() => void runParse(pasted), 0)
                  }
                }}
              />
              <div className="row between gap-2 wrap">
                <span className="field-hint">{t('mcp.addModal.pasteHint')}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={parsing || saving || !pasteInput.trim()}
                  onClick={() => void runParse(pasteInput)}
                >
                  {parsing ? t('mcp.addModal.parsing') : t('mcp.addModal.parseBtn')}
                </Button>
              </div>
            </div>

            {parseErr && <div className="mcp-err-box" role="alert">{parseErr}</div>}

            {pendingCandidate && (
              <div className="mcp-warn-box" role="status">
                <span>{t('mcp.addModal.pasteConflict')}</span>
                <div className="row gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setDraft(draftFromCandidate(pendingCandidate, takenSlugs))
                      setFormDirty(false)
                      setPendingCandidate(null)
                    }}
                  >
                    {t('mcp.addModal.pasteUse')}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setPendingCandidate(null)}>
                    {t('mcp.addModal.pasteKeep')}
                  </Button>
                </div>
              </div>
            )}

            {parsedList && parsedList.length > 1 ? (
              <div className="stack gap-3">
                <strong>{t('mcp.addModal.multiTitle', { n: parsedList.length })}</strong>
                <div className="mcp-paste-list">
                  {parsedList.map((cand) => {
                    const conflict = takenSlugs.has(cand.slug.toLowerCase())
                    const checked = parsedSelected.includes(cand.slug)
                    return (
                      <div key={cand.slug} className="mcp-paste-item">
                        <label className="mcp-check-row grow">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={conflict || saving}
                            onChange={(e) =>
                              setParsedSelected((cur) =>
                                e.target.checked ? [...cur, cand.slug] : cur.filter((x) => x !== cand.slug),
                              )
                            }
                          />
                          <McpAppIcon item={cand} size="sm" />
                          <span className="stack">
                            <span><strong>{cand.name}</strong> <code className="mcp-server-slug">{cand.slug}</code></span>
                            <span className="settings-hint">
                              {t(`mcp.transport.${cand.transport}`)} · {cand.url || `${cand.command ?? ''} ${(cand.args ?? []).join(' ')}`}
                            </span>
                            {conflict && (
                              <span className="settings-err">{t('mcp.addModal.multiTaken', { slug: cand.slug })}</span>
                            )}
                          </span>
                        </label>
                        {conflict && (
                          <Button type="button" size="sm" variant="ghost" onClick={() => renameParsedCandidate(cand.slug)}>
                            {t('mcp.addModal.multiAutoSlug', { slug: slugifyMcpName(cand.slug, takenSlugs) })}
                          </Button>
                        )}
                      </div>
                    )
                  })}
                </div>
                {saveErr && <div className="mcp-err-box" role="alert">{saveErr}</div>}
                <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                  <Button type="button" variant="ghost" disabled={saving} onClick={resetAndClose}>{t('common.cancel')}</Button>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={saving || parsedSelected.length === 0}
                    onClick={() => void addSelectedParsed()}
                  >
                    {saving ? t('mcp.addModal.saving') : t('mcp.addModal.multiAddSelected', { n: parsedSelected.length })}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <McpServerForm
                  draft={draft}
                  takenSlugs={takenSlugs}
                  isEdit={false}
                  disabled={saving}
                  idPrefix="mcp-add"
                  onChange={(next) => { setDraft(next); setFormDirty(true) }}
                />
                {saveErr && <div className="mcp-err-box" role="alert">{saveErr}</div>}
                <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                  <Button type="button" variant="ghost" disabled={saving} onClick={resetAndClose}>{t('common.cancel')}</Button>
                  {draft.transport !== 'stdio' && draft.authType === 'oauth2' ? (
                    <>
                      <Button type="button" variant="secondary" disabled={saving} onClick={() => void saveSingleCustom(false)}>
                        {t('mcp.addModal.save')}
                      </Button>
                      <Button type="button" variant="primary" disabled={saving} onClick={() => void saveSingleCustom(true)}>
                        {saving ? t('mcp.addModal.saving') : t('mcp.addModal.saveAndSignIn')}
                      </Button>
                    </>
                  ) : (
                    <Button type="button" variant="primary" disabled={saving} onClick={() => void saveSingleCustom(false)}>
                      {saving ? t('mcp.addModal.saving') : t('mcp.addModal.save')}
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Overlay>
  )
}
