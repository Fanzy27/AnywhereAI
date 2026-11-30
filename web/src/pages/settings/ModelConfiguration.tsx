/**
 * Model API configuration (shared by Settings › Agents and Desktop Onboarding Step 1):
 * - Starts empty by default (no hardcoded gateway URL or fake preset models).
 * - Users enter their gateway URL + API key, then either fetch supported models from the gateway
 *   (`window.aaSetup.listModels`) or add model IDs manually, select models to enable, and choose a default.
 */
import { useEffect, useMemo, useState } from 'react'
import { CloudDownload, Star } from 'lucide-react'
import { Check, Plus, Search, X } from '../../ui/icons'
import { Button, Card, Pill, SelectField, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { setupValue, type GatewayModelEntry, type ModelInput } from '../../lib/setup'
import { errText } from '../../features/live/errors'
import { getPrefs, setPrefs } from './prefs'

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

const normUrl = (u: string) => u.trim().replace(/\/+$/, '')

export function ModelApiForm({ idPrefix = 'api', submitVariant = 'primary', onConfigured, onStatusLoaded }: ModelApiFormProps) {
  const t = useT()
  const bridge = window.aaSetup

  const [protocol, setProtocol] = useState<ModelInput['protocol']>('anthropic')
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
        setUrl(s.model.url)
        setSavedUrl(s.model.url)
        setPrimaryModel(s.model.model)
        setSelected(savedModels)
        setCustomModels(savedModels)
        onStatusLoaded?.({ configured: true, model: s.model.model, models: savedModels })
      } else {
        onStatusLoaded?.({ configured: false, model: '', models: [] })
      }
    }).catch(() => undefined)
    return () => { live = false }
  }, [bridge]) // eslint-disable-line react-hooks/exhaustive-deps

  const switchProtocol = (next: ModelInput['protocol']) => {
    setProtocol(next)
    setGatewayModels([])
    setSearch('')
    setFetchInfo({ kind: 'idle' })
    setResult(null)
    setError('')
  }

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
    setSelected((prev) => (prev.includes(id) ? prev : [id, ...prev]))
  }

  const addCustomModel = () => {
    const id = customInput.trim()
    if (!id || id.length > 200) return
    setCustomInput('')
    setResult(null)
    setError('')
    setCustomModels((prev) => (prev.includes(id) ? prev : [...prev, id]))
    setSelected((prev) => (prev.includes(id) ? prev : [...prev, id]))
    if (!primaryModel) setPrimaryModel(id)
  }

  const fetchGatewayModels = async () => {
    if (!bridge?.listModels) {
      setFetchInfo({ kind: 'fail', reason: errText(t, 'E_MODELS_UNSUPPORTED') })
      return
    }
    setFetching(true)
    setFetchInfo({ kind: 'idle' })
    setError('')
    try {
      const r = await setupValue(bridge.listModels({ protocol, url: url.trim(), ...(key.trim() ? { key: key.trim() } : {}) }))
      setGatewayModels(r.models)
      setFetchInfo({ kind: 'ok', count: r.models.length })
    } catch (e) {
      const code = e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODELS_UNSUPPORTED'
      setFetchInfo({ kind: 'fail', reason: errText(t, code) })
    } finally {
      setFetching(false)
    }
  }

  const saveAndTest = async () => {
    if (!bridge) return
    // If the user typed a model ID in the custom field without pressing "Add", include it automatically.
    const pendingCustom = customInput.trim()
    let effectiveSelected = selected
    if (pendingCustom && pendingCustom.length <= 200 && !selected.includes(pendingCustom)) {
      effectiveSelected = [...selected, pendingCustom]
      setCustomModels((prev) => (prev.includes(pendingCustom) ? prev : [...prev, pendingCustom]))
      setSelected(effectiveSelected)
      setCustomInput('')
    }
    const activeDefault = primaryModel && effectiveSelected.includes(primaryModel) ? primaryModel : (effectiveSelected[0] ?? '')
    if (!activeDefault) { setError('E_NEED_MODEL'); return }
    const orderedModels = [activeDefault, ...effectiveSelected.filter((id) => id !== activeDefault)]
    const cleanUrl = url.trim()
    setBusy(true); setError(''); setResult(null)
    try {
      const r = await setupValue(bridge.configureModel({
        protocol,
        url: cleanUrl,
        model: activeDefault,
        models: orderedModels,
        ...(key.trim() ? { key: key.trim() } : {}),
      }))
      setPrimaryModel(activeDefault)
      setSelected(orderedModels)
      setConfigured(true)
      setSavedUrl(cleanUrl)
      setKey('')
      setResult({ latencyMs: r.latencyMs, count: orderedModels.length, model: activeDefault })
      setPrefs({ providers: { ...getPrefs().providers, [protocol]: { url: cleanUrl, keySet: true } } })
      await onConfigured?.({ latencyMs: r.latencyMs, model: activeDefault, models: orderedModels })
    } catch (e) {
      setError(e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODEL_CONNECTION')
    } finally {
      setBusy(false)
    }
  }

  const canReuseSavedKey = configured && savedUrl !== '' && normUrl(url) === normUrl(savedUrl)
  const hasKey = key.trim().length >= 8 || canReuseSavedKey
  const canFetch = Boolean(bridge?.listModels && url.trim() && hasKey && !fetching && !busy)
  const canSave = Boolean(bridge && url.trim() && hasKey && (selected.length > 0 || customInput.trim().length > 0) && !busy)
  const urlPlaceholder = protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'

  if (!bridge) return <p className="onb-notice">{t('first.model.web')}</p>

  return (
    <div className="stack gap-3">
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
              { value: 'openai', label: 'OpenAI (Codex)' },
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
            onChange={(e) => { setUrl(e.target.value); setResult(null); setFetchInfo({ kind: 'idle' }) }}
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
            onChange={(e) => { setKey(e.target.value); setResult(null) }}
          />
          <p className="settings-hint">{canReuseSavedKey ? t('first.model.keyReuse') : t('settings.prov.key.unset')}</p>
        </div>
      </div>

      {/* Model selection catalog: empty by default — fetch from gateway or add manually */}
      <div className="model-picker">
        <div className="stack gap-1">
          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong className="field-label" style={{ margin: 0 }}>{t('first.model.selectTitle')}</strong>
              {selected.length > 0 && <Pill tone="accent">{t('first.model.selectedCount', { n: selected.length })}</Pill>}
            </div>
            {bridge.listModels && (
              <Button size="sm" variant="secondary" icon={CloudDownload} disabled={!canFetch} onClick={() => void fetchGatewayModels()}>
                {fetching ? t('first.model.fetching') : t('first.model.fetch')}
              </Button>
            )}
          </div>
          <p className="settings-hint">{t('first.model.selectSub')}</p>
        </div>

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
          <div className="model-picker-empty">
            <p className="settings-hint">{t('first.model.emptyCatalog')}</p>
          </div>
        ) : (
          <div className="model-picker-list" role="group" aria-label={t('first.model.selectTitle')}>
            {filtered.map((m) => {
              const isChecked = selected.includes(m.id)
              const isDefault = isChecked && primaryModel === m.id
              return (
                <div key={m.id} className={cx('model-picker-row', isChecked && 'is-on')}>
                  <label className="model-picker-check grow">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={busy}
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
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomModel() } }}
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
