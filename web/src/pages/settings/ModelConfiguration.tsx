/**
 * Model API configuration (shared by Settings › Agents and Desktop Onboarding Step 1):
 * - Protocol, gateway URL, and API key (key stored only in OS keychain; can be left blank when updating models).
 * - Built-in presets for mainstream models + optional live fetch from the gateway (`window.aaSetup.listModels`) +
 *   manual custom model entry. Users select one or more models to enable and pick a default model.
 */
import { useEffect, useMemo, useState } from 'react'
import { CloudDownload, Star } from 'lucide-react'
import { Check, Plus, Search } from '../../ui/icons'
import { Button, Card, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { setupValue, type GatewayModelEntry, type ModelInput } from '../../lib/setup'
import { errText } from '../../features/live/errors'
import { getPrefs, setPrefs } from './prefs'

export interface ModelPreset {
  id: string
  name: string
}

export const PRESET_MODELS: Record<ModelInput['protocol'], readonly ModelPreset[]> = {
  anthropic: [
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
    { id: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
    { id: 'claude-opus-4-1', name: 'Claude Opus 4.1' },
    { id: 'claude-sonnet-4-0', name: 'Claude Sonnet 4' },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    { id: 'claude-3-7-sonnet-latest', name: 'Claude 3.7 Sonnet' },
  ],
  openai: [
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'gpt-5-mini', name: 'GPT-5 mini' },
    { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
    { id: 'o3', name: 'o3' },
    { id: 'o4-mini', name: 'o4-mini' },
    { id: 'gpt-4.1', name: 'GPT-4.1' },
    { id: 'gpt-4o', name: 'GPT-4o' },
    { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
    { id: 'deepseek-chat', name: 'DeepSeek V3' },
  ],
}

export interface ModelApiFormProps {
  /** HTML id prefix so Settings and Onboarding do not collide if kept alive. */
  idPrefix?: string
  /** Called after verification succeeds and credentials + enabled model list are saved. */
  onConfigured?: (info: { latencyMs: number; model: string; models: string[] }) => void | Promise<void>
  /** Called when initial status load detects an already-configured model. */
  onStatusLoaded?: (info: { configured: boolean; model: string; models: string[] }) => void
}

type ModelRow = { id: string; name?: string; source: 'gateway' | 'preset' | 'custom' }

export function ModelApiForm({ idPrefix = 'api', onConfigured, onStatusLoaded }: ModelApiFormProps) {
  const t = useT()
  const bridge = window.aaSetup

  const [protocol, setProtocol] = useState<ModelInput['protocol']>('anthropic')
  const [url, setUrl] = useState('https://api.anthropic.com')
  const [key, setKey] = useState('')
  const [configured, setConfigured] = useState(false)

  const [selected, setSelected] = useState<string[]>([PRESET_MODELS.anthropic[0].id])
  const [primaryModel, setPrimaryModel] = useState<string>(PRESET_MODELS.anthropic[0].id)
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
        const presetIds = new Set(PRESET_MODELS[nextProto].map((p) => p.id))
        setConfigured(true)
        setProtocol(nextProto)
        setUrl(s.model.url)
        setPrimaryModel(s.model.model)
        setSelected(savedModels)
        setCustomModels(savedModels.filter((id) => !presetIds.has(id)))
        onStatusLoaded?.({ configured: true, model: s.model.model, models: savedModels })
      } else {
        onStatusLoaded?.({ configured: false, model: '', models: [] })
      }
    }).catch(() => undefined)
    return () => { live = false }
  }, [bridge]) // eslint-disable-line react-hooks/exhaustive-deps

  const switchProtocol = (next: ModelInput['protocol']) => {
    setProtocol(next)
    setUrl(next === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')
    const first = PRESET_MODELS[next][0].id
    setSelected([first])
    setPrimaryModel(first)
    setGatewayModels([])
    setCustomModels([])
    setSearch('')
    setFetchInfo({ kind: 'idle' })
    setResult(null)
    setError('')
  }

  // Merge gateway models (highest priority), presets, and user-added custom models into one deduplicated catalog.
  const catalog = useMemo<ModelRow[]>(() => {
    const seen = new Set<string>()
    const out: ModelRow[] = []
    for (const g of gatewayModels) {
      if (seen.has(g.id)) continue
      seen.add(g.id)
      out.push({ id: g.id, name: g.name, source: 'gateway' })
    }
    for (const p of PRESET_MODELS[protocol]) {
      if (seen.has(p.id)) continue
      seen.add(p.id)
      out.push({ id: p.id, name: p.name, source: 'preset' })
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
  }, [gatewayModels, protocol, customModels, selected])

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
    const activeDefault = primaryModel && selected.includes(primaryModel) ? primaryModel : (selected[0] ?? '')
    if (!activeDefault) { setError('E_NEED_MODEL'); return }
    const orderedModels = [activeDefault, ...selected.filter((id) => id !== activeDefault)]
    setBusy(true); setError(''); setResult(null)
    try {
      const r = await setupValue(bridge.configureModel({
        protocol,
        url: url.trim(),
        model: activeDefault,
        models: orderedModels,
        ...(key.trim() ? { key: key.trim() } : {}),
      }))
      setPrimaryModel(activeDefault)
      setSelected(orderedModels)
      setConfigured(true)
      setKey('')
      setResult({ latencyMs: r.latencyMs, count: orderedModels.length, model: activeDefault })
      setPrefs({ providers: { ...getPrefs().providers, [protocol]: { url: url.trim(), keySet: true } } })
      await onConfigured?.({ latencyMs: r.latencyMs, model: activeDefault, models: orderedModels })
    } catch (e) {
      setError(e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODEL_CONNECTION')
    } finally {
      setBusy(false)
    }
  }

  const hasKey = key.trim().length >= 8 || configured
  const canFetch = Boolean(bridge?.listModels && url.trim() && hasKey && !fetching && !busy)
  const canSave = Boolean(bridge && url.trim() && hasKey && selected.length > 0 && !busy)

  if (!bridge) return <p className="onb-notice">{t('first.model.web')}</p>

  return (
    <div className="stack gap-3">
      <div className="model-cfg-grid">
        <div>
          <label className="field-label" htmlFor={`${idPrefix}-protocol`}>{t('first.model.protocol')}</label>
          <select
            id={`${idPrefix}-protocol`}
            className="select"
            value={protocol}
            disabled={busy}
            onChange={(e) => switchProtocol(e.target.value as ModelInput['protocol'])}
          >
            <option value="anthropic">Anthropic Messages / Claude Code</option>
            <option value="openai">OpenAI Responses / Codex</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor={`${idPrefix}-url`}>{t('settings.prov.url')}</label>
          <input
            id={`${idPrefix}-url`}
            className="input"
            inputMode="url"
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
          <p className="settings-hint">{configured ? t('first.model.keyReuse') : t('settings.prov.key.unset')}</p>
        </div>
      </div>

      {/* Model selection catalog: presets + gateway fetch + custom add */}
      <div className="model-picker">
        <div className="model-picker-head">
          <div className="grow stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong className="field-label" style={{ margin: 0 }}>{t('first.model.selectTitle')}</strong>
              <Pill tone={selected.length > 0 ? 'accent' : undefined}>{t('first.model.selectedCount', { n: selected.length })}</Pill>
            </div>
            <p className="settings-hint">{t('first.model.selectSub')}</p>
          </div>
          {bridge.listModels && (
            <Button size="sm" variant="ghost" icon={CloudDownload} disabled={!canFetch} onClick={() => void fetchGatewayModels()}>
              {fetching ? t('first.model.fetching') : t('first.model.fetch')}
            </Button>
          )}
        </div>

        {fetchInfo.kind === 'ok' && (
          <p className="model-picker-status is-ok" role="status">
            <Check size={14} aria-hidden />{t('first.model.fetched', { n: fetchInfo.count })}
          </p>
        )}
        {fetchInfo.kind === 'fail' && (
          <p className="model-picker-status" role="status">{t('first.model.fetchFailed', { reason: fetchInfo.reason })}</p>
        )}

        {catalog.length > 8 && (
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
              </div>
            )
          })}
        </div>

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
          <Button size="sm" variant="ghost" icon={Plus} disabled={busy || !customInput.trim()} onClick={addCustomModel}>
            {t('first.model.addCustom')}
          </Button>
        </div>
      </div>

      <div className="row gap-2 wrap between" style={{ alignItems: 'center' }}>
        {configured && !result ? <span className="settings-hint">{t('first.model.saved')}</span> : <span />}
        <Button variant="primary" disabled={!canSave} onClick={() => void saveAndTest()}>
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

export function ModelConfiguration() {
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
        <p className="settings-hint">{t('first.model.sub')}</p>
        <div className={bridge ? 'settings-panel' : undefined}>
          <ModelApiForm
            idPrefix="settings-api"
            onStatusLoaded={(s) => setConfigured(s.configured)}
            onConfigured={() => setConfigured(true)}
          />
        </div>
      </div>
    </Card>
  )
}
