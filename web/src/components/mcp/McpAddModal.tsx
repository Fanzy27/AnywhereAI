import { useMemo, useState } from 'react'
import { Check, Plus, Search } from '../../ui/icons'
import { Button, Overlay, Pill, Segmented } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import type { McpParsedCandidate, McpServerCreate, McpServerSummary, McpServerView } from '../../data/types'
import {
  MCP_CATALOG,
  MCP_CATALOG_CATEGORIES,
  isCatalogEntryAdded,
  mcpApi,
  mcpCatalogUrl,
  slugifyMcpName,
  type McpCatalogCategory,
  type McpCatalogPreset,
} from '../../lib/api/mcp'
import { getMcpStore } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import {
  McpServerForm,
  buildPayloadFromDraft,
  emptyMcpFormDraft,
  formatArgsText,
  validateMcpDraft,
  type McpServerFormDraft,
} from './McpServerForm'
import './mcp.css'

type ModalTab = 'catalog' | 'custom'
type CatFilter = 'all' | 'added' | McpCatalogCategory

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
}: {
  open: boolean
  servers: readonly McpServerSummary[]
  onClose: () => void
  onCreated: (server: McpServerView, opts?: { startOAuth?: boolean }) => void
  onOpenServer: (serverId: string) => void
}) {
  const t = useT()
  const { toast } = useStore()

  const [tab, setTab] = useState<ModalTab>('catalog')
  const [catQuery, setCatQuery] = useState('')
  const [catFilter, setCatFilter] = useState<CatFilter>('all')
  const [varPreset, setVarPreset] = useState<McpCatalogPreset | null>(null)
  const [varValue, setVarValue] = useState('')

  const [pasteInput, setPasteInput] = useState('')
  const [parsing, setParsing] = useState(false)
  const [parseErr, setParseErr] = useState('')
  const [parsedList, setParsedList] = useState<McpParsedCandidate[] | null>(null)
  const [parsedSelected, setParsedSelected] = useState<string[]>([])
  const [pendingCandidate, setPendingCandidate] = useState<McpParsedCandidate | null>(null)

  const [draft, setDraft] = useState<McpServerFormDraft>(() => emptyMcpFormDraft())
  const [formDirty, setFormDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState('')

  const takenSlugs = useMemo(
    () => new Set(servers.map((s) => s.slug.toLowerCase())),
    [servers],
  )

  const addedPresetsCount = useMemo(
    () => MCP_CATALOG.filter((p) => isCatalogEntryAdded(p, servers)).length,
    [servers],
  )

  const filteredCatalog = useMemo(() => {
    const q = catQuery.trim().toLowerCase()
    return MCP_CATALOG.filter((p) => {
      const added = isCatalogEntryAdded(p, servers)
      if (catFilter === 'added' && !added) return false
      if (catFilter !== 'all' && catFilter !== 'added' && p.category !== catFilter) return false
      if (!q) return true
      const desc = t(p.descKey).toLowerCase()
      return p.name.toLowerCase().includes(q) || p.slug.includes(q) || desc.includes(q)
    })
  }, [catFilter, catQuery, servers, t])

  const resetAndClose = () => {
    setVarPreset(null)
    setVarValue('')
    setPasteInput('')
    setParseErr('')
    setParsedList(null)
    setParsedSelected([])
    setPendingCandidate(null)
    setDraft(emptyMcpFormDraft())
    setFormDirty(false)
    setSaveErr('')
    onClose()
  }

  const createFromInput = async (input: McpServerCreate, startOAuth = false) => {
    setSaving(true)
    setSaveErr('')
    try {
      const created = await getMcpStore().getState().createServer(input)
      onCreated(created, { startOAuth })
      resetAndClose()
    } catch (e) {
      setSaveErr(isApiError(e) ? errText(t, e.code, e.details) : t('live.err.E_NETWORK'))
    } finally {
      setSaving(false)
    }
  }

  const handlePresetClick = (preset: McpCatalogPreset) => {
    const existing = servers.find(
      (s) =>
        s.slug.toLowerCase() === preset.slug.toLowerCase() ||
        (preset.url && !preset.variable && s.url?.replace(/\/+$/, '').toLowerCase() === preset.url.replace(/\/+$/, '').toLowerCase()),
    )
    if (existing) {
      resetAndClose()
      onOpenServer(existing.id)
      return
    }
    if (preset.variable) {
      setVarPreset(preset)
      setVarValue(preset.variable.defaultValue)
      setSaveErr('')
      return
    }
    if (preset.authType === 'bearer' || preset.authType === 'api_key' || preset.authType === 'headers') {
      const slug = takenSlugs.has(preset.slug) ? slugifyMcpName(preset.slug, takenSlugs) : preset.slug
      setDraft(
        emptyMcpFormDraft({
          name: preset.name,
          slug,
          slugTouched: true,
          transport: preset.transport,
          url: preset.url ?? '',
          authType: preset.authType,
        }),
      )
      setFormDirty(false)
      setTab('custom')
      return
    }
    const slug = takenSlugs.has(preset.slug) ? slugifyMcpName(preset.slug, takenSlugs) : preset.slug
    void createFromInput(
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
    )
  }

  const confirmVariablePreset = () => {
    if (!varPreset) return
    const url = mcpCatalogUrl(varPreset, varValue)
    const slug = takenSlugs.has(varPreset.slug) ? slugifyMcpName(varPreset.slug, takenSlugs) : varPreset.slug
    void createFromInput(
      {
        slug,
        name: varPreset.name,
        enabled: true,
        transport: varPreset.transport,
        url,
        args: [],
        authType: varPreset.authType,
        authConfig: varPreset.authConfig ?? {},
      },
      varPreset.authType === 'oauth2',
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
          error: isApiError(e) ? e.message : t('live.err.E_NETWORK'),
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
        if (!firstCreated) firstCreated = created
        if (!oauthCandidate && created.authType === 'oauth2') oauthCandidate = created
      }
      if (firstCreated) {
        onCreated(oauthCandidate ?? firstCreated, { startOAuth: Boolean(oauthCandidate) })
        resetAndClose()
      }
    } catch (e) {
      setSaveErr(isApiError(e) ? errText(t, e.code, e.details) : t('live.err.E_NETWORK'))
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

  return (
    <Overlay open={open} onClose={() => !saving && resetAndClose()} title={t('mcp.addModal.title')} wide>
      <div className="stack gap-4">
        <Segmented
          value={tab}
          onChange={(v) => { setTab(v); setVarPreset(null); setSaveErr('') }}
          label={t('mcp.addModal.title')}
          options={[
            { value: 'catalog', label: t('mcp.addModal.tab.catalog') },
            { value: 'custom', label: t('mcp.addModal.tab.custom') },
          ]}
        />

        {tab === 'catalog' && !varPreset && (
          <div className="stack gap-3">
            <div className="mcp-search-wrap">
              <Search size={15} aria-hidden />
              <input
                className="input"
                value={catQuery}
                placeholder={t('mcp.addModal.catalogSearchPh')}
                aria-label={t('mcp.addModal.catalogSearchPh')}
                onChange={(e) => setCatQuery(e.target.value)}
              />
            </div>

            <div className="mcp-chips" role="group" aria-label={t('mcp.addModal.tab.catalog')}>
              <button
                type="button"
                className={`mcp-chip ${catFilter === 'all' ? 'is-on' : ''}`}
                onClick={() => setCatFilter('all')}
              >
                {t('mcp.addModal.catAll')}
              </button>
              <button
                type="button"
                className={`mcp-chip ${catFilter === 'added' ? 'is-on' : ''}`}
                onClick={() => setCatFilter('added')}
              >
                {t('mcp.addModal.catAdded', { n: addedPresetsCount })}
              </button>
              {MCP_CATALOG_CATEGORIES.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`mcp-chip ${catFilter === c ? 'is-on' : ''}`}
                  onClick={() => setCatFilter(c)}
                >
                  {t(`mcp.addModal.category.${c}`)}
                </button>
              ))}
            </div>

            {saveErr && <div className="mcp-err-box" role="alert">{saveErr}</div>}

            {filteredCatalog.length === 0 ? (
              <p className="settings-hint">{t('mcp.addModal.presetEmpty')}</p>
            ) : (
              <div className="mcp-catalog-grid">
                {filteredCatalog.map((preset) => {
                  const added = isCatalogEntryAdded(preset, servers)
                  return (
                    <div key={preset.id} className="mcp-catalog-card">
                      <div className="stack gap-1">
                        <div className="mcp-catalog-head">
                          <strong>{preset.name}</strong>
                          <Pill tone={added ? 'ok' : 'info'}>
                            {added ? t('mcp.addModal.presetAdded') : t(`mcp.transport.${preset.transport}`)}
                          </Pill>
                        </div>
                        <p className="mcp-catalog-desc">{t(preset.descKey)}</p>
                      </div>
                      <div className="row between gap-2">
                        <span className="settings-hint">{t(`mcp.auth.${preset.authType}`)}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant={added ? 'ghost' : 'secondary'}
                          icon={added ? Check : Plus}
                          disabled={saving}
                          onClick={() => handlePresetClick(preset)}
                        >
                          {added
                            ? t('mcp.manage')
                            : preset.authType === 'bearer' || preset.variable
                              ? t('mcp.addModal.presetConfigure')
                              : t('mcp.addModal.presetAdd')}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'catalog' && varPreset && varPreset.variable && (
          <div className="stack gap-3">
            <h4>{t('mcp.addModal.varTitle', { name: varPreset.name })}</h4>
            <p className="mcp-catalog-desc">{t(varPreset.descKey)}</p>
            {varPreset.variable.choices ? (
              <div className="mcp-field">
                <label className="field-label" htmlFor="mcp-var-select">{t(varPreset.variable.labelKey)}</label>
                <select
                  id="mcp-var-select"
                  className="select"
                  value={varValue}
                  disabled={saving}
                  onChange={(e) => setVarValue(e.target.value)}
                >
                  {varPreset.variable.choices.map((c) => (
                    <option key={c.value} value={c.value}>{c.name} — {c.place} ({c.value})</option>
                  ))}
                </select>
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
            <code className="mcp-tool-code">{mcpCatalogUrl(varPreset, varValue)}</code>
            {saveErr && <div className="mcp-err-box" role="alert">{saveErr}</div>}
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button type="button" variant="ghost" disabled={saving} onClick={() => setVarPreset(null)}>
                {t('mcp.addModal.varBack')}
              </Button>
              <Button type="button" variant="primary" disabled={saving} onClick={confirmVariablePreset}>
                {saving ? t('mcp.addModal.saving') : t('mcp.addModal.varContinue')}
              </Button>
            </div>
          </div>
        )}

        {tab === 'custom' && (
          <div className="stack gap-4">
            <div className="mcp-field">
              <label className="field-label" htmlFor="mcp-smart-paste">{t('mcp.addModal.pasteLabel')}</label>
              <textarea
                id="mcp-smart-paste"
                className="textarea"
                rows={3}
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
