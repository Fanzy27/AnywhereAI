/**
 * Model API configuration (shared by Settings › Agents and Desktop Onboarding):
 * - Quick gateway preset chips (DeepSeek, OpenAI, Anthropic, OpenRouter, SiliconFlow, Qwen, Kimi, GLM, Gemini, Custom)
 *   with ZERO fake preset models — selectable models always come from the gateway's real `/models` list or user input.
 * - Automatically fetches the gateway's supported model list once URL + API key are available (and on load for
 *   an already-configured gateway using the saved key), lets users multi-select enabled models + pick a default,
 *   and syncs immediately to both local DSH and remote 7×24 Chief.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CloudDownload, Loader2, Star } from 'lucide-react'
import { Check, Plus, Search, X } from '../../ui/icons'
import { Button, Card, Pill, SelectField, cx } from '../../ui'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { useT } from '../../lib/i18n'
import { setupValue, type GatewayModelEntry, type ModelInput } from '../../lib/setup'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import { errText } from '../../features/live/errors'
import { getPrefs, setPrefs } from './prefs'
import {
  GATEWAY_PRESETS,
  MAX_ENABLED_MODELS,
  detectPresetForUrl,
  isLikelyChatModel,
  isValidGatewayUrl,
  normGatewayUrl,
  parseCustomModelIds,
  pickInitialGatewaySelection,
  sameGatewayUrl,
  type GatewayPreset,
} from './modelGateways'

export interface ModelApiFormProps {
  /** HTML id prefix so Settings and Onboarding do not collide if kept alive. */
  idPrefix?: string
  /** Submit button variant (Onboarding can pass 'secondary' to honor one-primary-CTA-per-screen). */
  submitVariant?: 'primary' | 'secondary'
  /** Called after verification succeeds and credentials + enabled model list are saved. */
  onConfigured?: (info: { latencyMs: number; model: string; models: string[] }) => void | Promise<void>
  /** Called when initial status load detects an already-configured model. */
  onStatusLoaded?: (info: { configured: boolean; model: string; models: string[] }) => void
}

type ModelRow = { id: string; name?: string; source: 'gateway' | 'custom' }

export function ModelApiForm({ idPrefix = 'api', submitVariant = 'primary', onConfigured, onStatusLoaded }: ModelApiFormProps) {
  const t = useT()
  const bridge = window.aaSetup

  const [protocol, setProtocol] = useState<ModelInput['protocol']>('anthropic')
  const [savedProtocol, setSavedProtocol] = useState<ModelInput['protocol'] | ''>('')
  const [url, setUrl] = useState('')
  const [savedUrl, setSavedUrl] = useState('')
  const [key, setKey] = useState('')
  const [configured, setConfigured] = useState(false)

  const [selected, setSelected] = useState<string[]>([])
  const [primaryModel, setPrimaryModel] = useState<string>('')
  const [gatewayModels, setGatewayModels] = useState<GatewayModelEntry[]>([])
  const [customModels, setCustomModels] = useState<string[]>([])
  const [customInput, setCustomInput] = useState('')
  const [search, setSearch] = useState('')

  const [fetching, setFetching] = useState(false)
  const [fetchInfo, setFetchInfo] = useState<{ kind: 'idle' } | { kind: 'ok'; count: number } | { kind: 'fail'; reason: string }>({ kind: 'idle' })
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ latencyMs: number; count: number; model: string } | null>(null)
  const [error, setError] = useState('')

  const fetchSeqRef = useRef(0)
  const customModelImeRef = useRef(createImeGuard())
  const lastFetchSigRef = useRef('')
  const lastFetchedUrlRef = useRef('')
  const lastFetchedProtoRef = useRef<ModelInput['protocol'] | ''>('')
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const primaryRef = useRef(primaryModel)
  primaryRef.current = primaryModel

  const activePresetId = useMemo(() => detectPresetForUrl(url, protocol), [url, protocol])
  const presetRef = useRef(activePresetId)
  presetRef.current = activePresetId

  useEffect(() => {
    if (!bridge) return
    let live = true
    void setupValue(bridge.status()).then((s) => {
      if (!live) return
      if (s.model?.configured) {
        const nextProto: ModelInput['protocol'] = s.model.protocol === 'openai' ? 'openai' : 'anthropic'
        const savedModels = Array.isArray(s.model.models) && s.model.models.length ? s.model.models : [s.model.model]
        setConfigured(true)
        setProtocol(nextProto)
        setSavedProtocol(nextProto)
        setUrl(s.model.url)
        setSavedUrl(s.model.url)
        setPrimaryModel(s.model.model)
        setSelected(savedModels.slice(0, MAX_ENABLED_MODELS))
        setCustomModels(savedModels.slice(0, MAX_ENABLED_MODELS))
        onStatusLoaded?.({ configured: true, model: s.model.model, models: savedModels })
      } else {
        onStatusLoaded?.({ configured: false, model: '', models: [] })
      }
    }).catch(() => undefined)
    return () => { live = false }
  }, [bridge]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetCatalog = () => {
    fetchSeqRef.current += 1
    lastFetchSigRef.current = ''
    lastFetchedUrlRef.current = ''
    lastFetchedProtoRef.current = ''
    setFetching(false)
    setGatewayModels([])
    setSearch('')
    setFetchInfo({ kind: 'idle' })
    setResult(null)
    setError('')
  }

  const switchProtocol = (next: ModelInput['protocol']) => {
    if (next === protocol) return
    setProtocol(next)
    setCustomModels([])
    setSelected([])
    setPrimaryModel('')
    resetCatalog()
  }

  const pickPreset = (p: GatewayPreset) => {
    if (p.id === 'custom') {
      setUrl('')
      setCustomModels([])
      setSelected([])
      setPrimaryModel('')
      resetCatalog()
      return
    }
    const changed = !sameGatewayUrl(p.url, url, p.protocol) || p.protocol !== protocol
    setProtocol(p.protocol)
    setUrl(p.url)
    if (changed) {
      setCustomModels([])
      setSelected([])
      setPrimaryModel('')
      resetCatalog()
    }
  }

  const canReuseSavedKey = configured && savedUrl !== '' && sameGatewayUrl(url, savedUrl, protocol)
  const hasKey = key.trim().length >= 8 || canReuseSavedKey
  const urlValid = isValidGatewayUrl(url)

  const fetchGatewayModels = useCallback(async (force = false) => {
    if (!bridge?.listModels) {
      if (force) setFetchInfo({ kind: 'fail', reason: errText(t, 'E_MODELS_UNSUPPORTED') })
      return
    }
    const cleanUrl = normGatewayUrl(url, protocol)
    const cleanKey = key.trim()
    const reuse = configured && savedUrl !== '' && sameGatewayUrl(cleanUrl, savedUrl, protocol)
    if (!isValidGatewayUrl(cleanUrl) || (cleanKey.length < 8 && !reuse)) return
    const sig = `${protocol}|${cleanUrl}|${cleanKey ? `k:${cleanKey.length}:${cleanKey.slice(0, 6)}:${cleanKey.slice(-4)}` : 'saved'}`
    if (!force && sig === lastFetchSigRef.current) return
    lastFetchSigRef.current = sig

    const seq = ++fetchSeqRef.current
    setFetching(true)
    setFetchInfo({ kind: 'idle' })
    setError('')
    try {
      const r = await setupValue(bridge.listModels({
        protocol,
        url: cleanUrl,
        ...(cleanKey ? { key: cleanKey } : {}),
      }))
      if (seq !== fetchSeqRef.current) return
      setGatewayModels(r.models)
      setFetchInfo({ kind: 'ok', count: r.models.length })
      const fetchedIds = new Set(r.models.map((m) => m.id))
      const sameGateway =
        (sameGatewayUrl(cleanUrl, lastFetchedUrlRef.current, protocol) && lastFetchedProtoRef.current === protocol)
        || (configured && savedProtocol === protocol && sameGatewayUrl(cleanUrl, savedUrl, protocol))
      const retainedSelected = sameGateway
        ? selectedRef.current
        : selectedRef.current.filter((id) => fetchedIds.has(id))
      lastFetchedUrlRef.current = cleanUrl
      lastFetchedProtoRef.current = protocol
      const picked = pickInitialGatewaySelection(
        r.models,
        presetRef.current,
        retainedSelected,
        primaryRef.current,
      )
      setSelected(picked.selected)
      setPrimaryModel(picked.primary)
    } catch (e) {
      if (seq !== fetchSeqRef.current) return
      const code = e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODELS_UNSUPPORTED'
      setFetchInfo({ kind: 'fail', reason: errText(t, code) })
    } finally {
      if (seq === fetchSeqRef.current) setFetching(false)
    }
  }, [bridge, configured, key, protocol, savedProtocol, savedUrl, t, url])

  // Auto-fetch supported models once URL + API key are available (or immediately on load for saved gateways).
  useEffect(() => {
    if (!bridge?.listModels || !urlValid || !hasKey || busy) return
    const timer = window.setTimeout(() => {
      void fetchGatewayModels(false)
    }, canReuseSavedKey && !key.trim() ? 80 : 450)
    return () => window.clearTimeout(timer)
  }, [bridge, urlValid, hasKey, busy, canReuseSavedKey, protocol, url, key, fetchGatewayModels])

  // Only models fetched from the user's gateway or manually entered/saved by the user — never hardcoded presets.
  const catalog = useMemo<ModelRow[]>(() => {
    const seen = new Set<string>()
    const out: ModelRow[] = []
    for (const g of gatewayModels) {
      if (seen.has(g.id)) continue
      seen.add(g.id)
      out.push({ id: g.id, name: g.name, source: 'gateway' })
    }
    for (const id of customModels) {
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ id, source: 'custom' })
    }
    for (const id of selected) {
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ id, source: 'custom' })
    }
    return out
  }, [gatewayModels, customModels, selected])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter((m) => m.id.toLowerCase().includes(q) || (m.name && m.name.toLowerCase().includes(q)))
  }, [catalog, search])

  const toggleModel = (id: string) => {
    setResult(null)
    setError('')
    setSelected((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((x) => x !== id)
        if (primaryModel === id) setPrimaryModel(next[0] ?? '')
        return next
      }
      if (prev.length >= MAX_ENABLED_MODELS) return prev
      const next = [...prev, id]
      if (!primaryModel) setPrimaryModel(id)
      return next
    })
  }

  const removeCustomModel = (id: string) => {
    setResult(null)
    setError('')
    setCustomModels((prev) => prev.filter((x) => x !== id))
    setSelected((prev) => {
      const next = prev.filter((x) => x !== id)
      if (primaryModel === id) setPrimaryModel(next[0] ?? '')
      return next
    })
  }

  const makeDefault = (id: string) => {
    setResult(null)
    setPrimaryModel(id)
    setSelected((prev) => (prev.includes(id) ? prev : [id, ...prev].slice(0, MAX_ENABLED_MODELS)))
  }

  const addCustomModel = () => {
    const ids = parseCustomModelIds(customInput)
    if (ids.length === 0) return
    setCustomInput('')
    setResult(null)
    setError('')
    setCustomModels((prev) => [...new Set([...prev, ...ids])])
    setSelected((prev) => [...new Set([...prev, ...ids])].slice(0, MAX_ENABLED_MODELS))
    if (!primaryModel) setPrimaryModel(ids[0])
  }

  const selectAllVisible = () => {
    setResult(null)
    setError('')
    const pool = search.trim()
      ? filtered
      : (filtered.length > MAX_ENABLED_MODELS ? filtered.filter((m) => isLikelyChatModel(m.id)) : filtered)
    const ids = (pool.length > 0 ? pool : filtered).map((m) => m.id).slice(0, MAX_ENABLED_MODELS)
    setSelected(ids)
    if (!primaryModel || !ids.includes(primaryModel)) setPrimaryModel(ids[0] ?? '')
  }

  const clearSelected = () => {
    setResult(null)
    setError('')
    setSelected([])
    setPrimaryModel('')
  }

  const saveAndTest = async () => {
    if (!bridge) return
    const pendingCustom = parseCustomModelIds(customInput)
    let effectiveSelected = selected
    if (pendingCustom.length > 0) {
      effectiveSelected = [...new Set([...selected, ...pendingCustom])].slice(0, MAX_ENABLED_MODELS)
      setCustomModels((prev) => [...new Set([...prev, ...pendingCustom])])
      setSelected(effectiveSelected)
      setCustomInput('')
    }
    const activeDefault = primaryModel && effectiveSelected.includes(primaryModel) ? primaryModel : (effectiveSelected[0] ?? '')
    if (!activeDefault) { setError('E_NEED_MODEL'); return }
    const orderedModels = [activeDefault, ...effectiveSelected.filter((id) => id !== activeDefault)].slice(0, MAX_ENABLED_MODELS)
    const cleanUrl = normGatewayUrl(url, protocol)
    setBusy(true); setError(''); setResult(null)
    try {
      const r = await setupValue(bridge.configureModel({
        protocol,
        url: cleanUrl,
        model: activeDefault,
        models: orderedModels,
        ...(key.trim() ? { key: key.trim() } : {}),
      })) as { latencyMs: number; models?: string[]; wireApi?: string; url?: string; chiefSync?: { synced?: boolean; reason?: string; error?: string } }
      const effectiveUrl = r.url || cleanUrl
      const finalModels = Array.isArray(r.models) && r.models.length ? r.models : orderedModels
      invalidateAllCatalogs()
      setPrimaryModel(activeDefault)
      setSelected(finalModels)
      setConfigured(true)
      setSavedProtocol(protocol)
      setUrl(effectiveUrl)
      setSavedUrl(effectiveUrl)
      setKey('')
      setResult({ latencyMs: r.latencyMs, count: finalModels.length, model: activeDefault })
      if (r.chiefSync && r.chiefSync.synced === false && r.chiefSync.reason !== 'not_ready') {
        const syncCode = typeof r.chiefSync.error === 'string' && /^E_[A-Z_]+$/.test(r.chiefSync.error)
          ? r.chiefSync.error
          : 'E_NETWORK'
        setError(syncCode)
      }
      setPrefs({ providers: { ...getPrefs().providers, [protocol]: { url: effectiveUrl, keySet: true } } })
      await onConfigured?.({ latencyMs: r.latencyMs, model: activeDefault, models: finalModels })
    } catch (e) {
      setError(e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODEL_CONNECTION')
    } finally {
      setBusy(false)
    }
  }

  const canFetch = Boolean(bridge?.listModels && urlValid && hasKey && !fetching && !busy)
  const canSave = Boolean(bridge && urlValid && hasKey && (selected.length > 0 || parseCustomModelIds(customInput).length > 0) && !busy)
  const urlPlaceholder = protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'

  if (!bridge) return <p className="onb-notice">{t('first.model.web')}</p>

  return (
    <div className="stack gap-3">
      <div className="stack gap-1">
        <span className="field-label" style={{ margin: 0 }}>{t('quickApi.provider')}</span>
        <div className="quick-api-presets" role="group" aria-label={t('quickApi.provider')}>
          {GATEWAY_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              className={cx('quick-api-chip', activePresetId === p.id && 'is-on')}
              onClick={() => pickPreset(p)}
            >
              {p.id === 'custom' ? t('quickApi.custom') : p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="model-cfg-grid">
        <div>
          <label className="field-label" htmlFor={`${idPrefix}-protocol`}>{t('first.model.protocol')}</label>
          <SelectField
            id={`${idPrefix}-protocol`}
            value={protocol}
            disabled={busy}
            ariaLabel={t('first.model.protocol')}
            sheetTitle={t('first.model.protocol')}
            options={[
              { value: 'anthropic', label: 'Anthropic (Claude)' },
              { value: 'openai', label: 'OpenAI Compatible' },
            ]}
            onChange={(v) => switchProtocol(v as ModelInput['protocol'])}
          />
        </div>
        <div>
          <label className="field-label" htmlFor={`${idPrefix}-url`}>{t('settings.prov.url')}</label>
          <input
            id={`${idPrefix}-url`}
            className="input"
            inputMode="url"
            placeholder={urlPlaceholder}
            value={url}
            disabled={busy}
            onChange={(e) => {
              const nextUrl = e.target.value
              setUrl(nextUrl)
              lastFetchSigRef.current = ''
              setResult(null)
              setFetchInfo({ kind: 'idle' })
              if (lastFetchedUrlRef.current && !sameGatewayUrl(nextUrl, lastFetchedUrlRef.current, protocol)) {
                setGatewayModels([])
              }
            }}
          />
        </div>
        <div className="is-wide">
          <label className="field-label" htmlFor={`${idPrefix}-key`}>{t('settings.prov.key')}</label>
          <input
            id={`${idPrefix}-key`}
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder={t('settings.prov.key.placeholder')}
            value={key}
            disabled={busy}
            onChange={(e) => {
              setKey(e.target.value)
              lastFetchSigRef.current = ''
              setResult(null)
            }}
          />
          <p className="settings-hint">{canReuseSavedKey ? t('first.model.keyReuse') : t('settings.prov.key.unset')}</p>
        </div>
      </div>

      {/* Model selection catalog: auto-fetched from gateway or manually entered by the user */}
      <div className="model-picker">
        <div className="stack gap-1">
          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong className="field-label" style={{ margin: 0 }}>{t('first.model.selectTitle')}</strong>
              {selected.length > 0 && <Pill tone="accent">{t('first.model.selectedCount', { n: selected.length })}</Pill>}
            </div>
            <div className="row gap-1 wrap" style={{ alignItems: 'center' }}>
              {catalog.length > 1 && (
                <>
                  <button type="button" className="model-picker-setdef" disabled={busy} onClick={selectAllVisible}>
                    {t('first.model.selectAll')}
                  </button>
                  {selected.length > 0 && (
                    <button type="button" className="model-picker-setdef" disabled={busy} onClick={clearSelected}>
                      {t('first.model.clearAll')}
                    </button>
                  )}
                </>
              )}
              {bridge.listModels && (
                <Button size="sm" variant="secondary" icon={fetching ? Loader2 : CloudDownload} disabled={!canFetch} onClick={() => void fetchGatewayModels(true)}>
                  {fetching ? t('first.model.fetching') : t('first.model.fetch')}
                </Button>
              )}
            </div>
          </div>
          <p className="settings-hint">{t('first.model.selectSub')}</p>
        </div>

        {fetching && catalog.length === 0 && (
          <p className="model-picker-status" role="status">
            <Loader2 size={14} className="spin" aria-hidden />
            {t('first.model.autoFetching')}
          </p>
        )}
        {fetchInfo.kind === 'ok' && (
          <p className="model-picker-status is-ok" role="status">
            <Check size={14} aria-hidden />{t('first.model.fetched', { n: fetchInfo.count })}
          </p>
        )}
        {fetchInfo.kind === 'fail' && (
          <p className="model-picker-status" role="status">{t('first.model.fetchFailed', { reason: fetchInfo.reason })}</p>
        )}

        {catalog.length > 6 && (
          <div className="model-picker-search">
            <Search size={14} aria-hidden />
            <input
              type="search"
              className="input"
              value={search}
              placeholder={t('first.model.searchPh')}
              aria-label={t('first.model.searchPh')}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        )}

        {catalog.length === 0 ? (
          !fetching && (
            <div className="model-picker-empty">
              <p className="settings-hint">{t('first.model.emptyCatalog')}</p>
            </div>
          )
        ) : (
          <div className="model-picker-list" role="group" aria-label={t('first.model.selectTitle')}>
            {filtered.map((m) => {
              const isChecked = selected.includes(m.id)
              const isDefault = isChecked && primaryModel === m.id
              const limitReached = !isChecked && selected.length >= MAX_ENABLED_MODELS
              return (
                <div key={m.id} className={cx('model-picker-row', isChecked && 'is-on')}>
                  <label className="model-picker-check grow">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={busy || limitReached}
                      onChange={() => toggleModel(m.id)}
                    />
                    <span className="model-picker-meta">
                      <span className="model-picker-id">
                        <code>{m.id}</code>
                        <span className={cx('model-picker-tag', `is-${m.source}`)}>{t(`first.model.tag.${m.source}`)}</span>
                      </span>
                      {m.name && m.name !== m.id && <span className="settings-hint">{m.name}</span>}
                    </span>
                  </label>
                  <div className="row gap-1" style={{ flex: 'none' }}>
                    {isChecked && (
                      isDefault ? (
                        <span className="model-picker-default">
                          <Star size={12} fill="currentColor" aria-hidden />{t('first.model.defaultBadge')}
                        </span>
                      ) : (
                        <button type="button" className="model-picker-setdef" disabled={busy} onClick={() => makeDefault(m.id)}>
                          {t('first.model.setDefault')}
                        </button>
                      )
                    )}
                    {m.source === 'custom' && (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t('common.delete')}
                        title={t('common.delete')}
                        disabled={busy}
                        onClick={() => removeCustomModel(m.id)}
                      >
                        <X size={13} aria-hidden />
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
            {filtered.length === 0 && <p className="settings-hint" style={{ padding: '8px 4px' }}>{t('first.model.searchEmpty')}</p>}
          </div>
        )}

        <div className="model-picker-custom">
          <input
            className="input grow"
            value={customInput}
            disabled={busy}
            placeholder={t('first.model.customPh')}
            aria-label={t('first.model.customPh')}
            onChange={(e) => setCustomInput(e.target.value)}
            onCompositionStart={(e) => customModelImeRef.current.onCompositionStart(e.target)}
            onCompositionEnd={() => customModelImeRef.current.onCompositionEnd()}
            onBlur={() => customModelImeRef.current.reset()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !customModelImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                e.preventDefault()
                addCustomModel()
              }
            }}
          />
          <Button size="sm" variant="secondary" icon={Plus} disabled={busy || !customInput.trim()} onClick={addCustomModel}>
            {t('first.model.addCustom')}
          </Button>
        </div>
      </div>

      <div className="row gap-2 wrap between" style={{ alignItems: 'center' }}>
        {configured && !result ? <span className="settings-hint">{t('first.model.saved')}</span> : <span />}
        <Button variant={submitVariant} disabled={!canSave} onClick={() => void saveAndTest()}>
          {t(busy ? 'first.busy' : 'first.model.test')}
        </Button>
      </div>

      {result && (
        <p className="onb-result is-ok" role="status">
          <Check size={15} aria-hidden />
          {t('first.model.okCount', { n: result.latencyMs, m: result.count, model: result.model })}
        </p>
      )}
      {error && (
        <p className="onb-result is-bad" role="alert">
          {error === 'E_SECURE_STORAGE_UNAVAILABLE'
            ? t('first.error.keychain')
            : error === 'E_NEED_MODEL'
              ? t('first.model.needModel')
              : t('first.error', { code: errText(t, error) })}
        </p>
      )}
    </div>
  )
}

export function ModelConfiguration({ onConfigured }: { onConfigured?: () => void } = {}) {
  const t = useT()
  const bridge = window.aaSetup
  const [configured, setConfigured] = useState(false)

  return (
    <Card className="settings-card">
      <div className="stack gap-3">
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <h3>{t('first.model.title')}</h3>
          {bridge && <Pill tone={configured ? 'ok' : undefined}>{t(configured ? 'settings.prov.status.ok' : 'settings.prov.key.unset')}</Pill>}
        </div>
        <p className="settings-hint">{t('settings.model.sub')}</p>
        <div className={bridge ? 'settings-panel' : undefined}>
          <ModelApiForm
            idPrefix="settings-api"
            onStatusLoaded={(s) => setConfigured(s.configured)}
            onConfigured={() => {
              setConfigured(true)
              onConfigured?.()
            }}
          />
        </div>
      </div>
    </Card>
  )
}
