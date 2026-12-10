/**
 * Settings > Agents > Session Memory Digest & Hybrid Retrieval card:
 * - Toggle lightweight async LLM rolling summarization ON/OFF
 * - Select a summary model from the user's configured gateway model list (or enter a custom model ID)
 * - Test summary model connectivity live
 * - Toggle Hybrid Vector Retrieval (FTS + pgvector / built-in cosine RRF) ON/OFF and configure embedding model
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, RefreshCw, RotateCcw, Sparkles } from 'lucide-react'
import { Check } from '../../ui/icons'
import { Button, Card, Pill, SecretInput, SelectField, Switch, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../../features/live/errors'

interface PublicDigestAiSettings {
  llmEnabled: boolean
  llmProtocol: 'openai' | 'anthropic'
  llmBaseUrl: string | null
  llmHasApiKey: boolean
  llmApiKeyHint?: string | null
  llmModel: string | null
  availableModels: string[]
  embeddingEnabled: boolean
  embeddingBaseUrl: string | null
  embeddingHasApiKey: boolean
  embeddingApiKeyHint?: string | null
  embeddingModel: string | null
  embeddingConfigured: boolean
  vectorEngine: 'pgvector' | 'builtin'
  userConfigured: boolean
  updatedAt: number
}

interface DigestTestResult {
  ok: true
  latencyMs: number
  model: string
  sample: string
}

const CUSTOM_MODEL_SENTINEL = '__custom__'

export function DigestMemoryCard({ refreshKey = 0 }: { refreshKey?: number }) {
  const t = useT()
  const { toast } = useStore()

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [settings, setSettings] = useState<PublicDigestAiSettings | null>(null)

  const [llmEnabled, setLlmEnabled] = useState(false)
  const [llmProtocol, setLlmProtocol] = useState<'openai' | 'anthropic'>('openai')
  const [llmBaseUrl, setLlmBaseUrl] = useState('')
  const [llmApiKey, setLlmApiKey] = useState('')
  const [llmModel, setLlmModel] = useState('')
  const [useCustomModel, setUseCustomModel] = useState(false)
  const [showGatewayAdvanced, setShowGatewayAdvanced] = useState(false)

  const [embeddingEnabled, setEmbeddingEnabled] = useState(false)
  const [embeddingBaseUrl, setEmbeddingBaseUrl] = useState('')
  const [embeddingApiKey, setEmbeddingApiKey] = useState('')
  const [embeddingModel, setEmbeddingModel] = useState('')

  const [testInfo, setTestInfo] = useState<{ kind: 'idle' } | { kind: 'ok'; latencyMs: number; model: string } | { kind: 'fail'; message: string }>({ kind: 'idle' })

  const applyServerState = useCallback((s: PublicDigestAiSettings) => {
    setSettings(s)
    setLlmEnabled(s.llmEnabled)
    setLlmProtocol(s.llmProtocol)
    setLlmBaseUrl(s.llmBaseUrl ?? '')
    setLlmApiKey('')
    const m = s.llmModel ?? ''
    setLlmModel(m)
    setUseCustomModel(Boolean(m && s.availableModels.length > 0 && !s.availableModels.includes(m)))
    setEmbeddingEnabled(s.embeddingEnabled)
    setEmbeddingBaseUrl(s.embeddingBaseUrl ?? '')
    setEmbeddingApiKey('')
    setEmbeddingModel(s.embeddingModel ?? '')
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const s = await hubClient.get<PublicDigestAiSettings>('/api/v1/digest/settings')
      applyServerState(s)
    } catch {
      // Keep card quiet if hub is temporarily unreachable
    } finally {
      setLoading(false)
    }
  }, [applyServerState])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const save = async () => {
    if (saving) return
    setSaving(true)
    setTestInfo({ kind: 'idle' })
    try {
      const body: Record<string, unknown> = {
        llmEnabled,
        llmProtocol,
        llmBaseUrl: llmBaseUrl.trim() || null,
        llmModel: llmModel.trim() || null,
        embeddingEnabled,
        embeddingBaseUrl: embeddingBaseUrl.trim() || null,
        embeddingModel: embeddingModel.trim() || null,
      }
      if (llmApiKey.trim()) body.llmApiKey = llmApiKey.trim()
      if (embeddingApiKey.trim()) body.embeddingApiKey = embeddingApiKey.trim()
      const updated = await hubClient.put<PublicDigestAiSettings>('/api/v1/digest/settings', body)
      applyServerState(updated)
      toast(t('settings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_INTERNAL'), { tone: 'danger' })
    } finally {
      setSaving(false)
    }
  }

  const testSummarizer = async () => {
    if (testing) return
    setTesting(true)
    setTestInfo({ kind: 'idle' })
    try {
      const body: Record<string, unknown> = {
        protocol: llmProtocol,
        ...(llmBaseUrl.trim() ? { baseUrl: llmBaseUrl.trim() } : {}),
        ...(llmApiKey.trim() ? { apiKey: llmApiKey.trim() } : {}),
        ...(llmModel.trim() ? { model: llmModel.trim() } : {}),
      }
      const res = await hubClient.post<DigestTestResult>('/api/v1/digest/settings/test', body, { timeoutMs: 25_000 })
      setTestInfo({ kind: 'ok', latencyMs: res.latencyMs, model: res.model })
    } catch (e) {
      const msg = isApiError(e) ? (e.message || errText(t, e.code)) : (e instanceof Error ? e.message : t('settings.prov.fail'))
      setTestInfo({ kind: 'fail', message: msg })
    } finally {
      setTesting(false)
    }
  }

  const availableModels = settings?.availableModels ?? []
  const selectValue = availableModels.length === 0
    ? CUSTOM_MODEL_SENTINEL
    : (useCustomModel || (llmModel !== '' && !availableModels.includes(llmModel)))
      ? CUSTOM_MODEL_SENTINEL
      : llmModel

  const isDirty = useMemo(() => {
    if (!settings) return false
    if (llmApiKey.trim().length > 0 || embeddingApiKey.trim().length > 0) return true
    return (
      llmEnabled !== settings.llmEnabled
      || llmProtocol !== settings.llmProtocol
      || llmBaseUrl.trim() !== (settings.llmBaseUrl ?? '').trim()
      || llmModel.trim() !== (settings.llmModel ?? '').trim()
      || embeddingEnabled !== settings.embeddingEnabled
      || embeddingBaseUrl.trim() !== (settings.embeddingBaseUrl ?? '').trim()
      || embeddingModel.trim() !== (settings.embeddingModel ?? '').trim()
    )
  }, [embeddingApiKey, embeddingBaseUrl, embeddingEnabled, embeddingModel, llmApiKey, llmBaseUrl, llmEnabled, llmModel, llmProtocol, settings])

  return (
    <Card className="settings-card">
      <div className="stack gap-3">
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <div className="row gap-2" style={{ alignItems: 'center' }}>
            <Sparkles size={17} aria-hidden />
            <h3>{t('settings.digest.title')}</h3>
            {loading && <span className="settings-hint">{t('common.loading')}</span>}
          </div>
          <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
            {settings && (
              <Pill tone={settings.llmEnabled ? 'ok' : undefined}>
                {t(settings.llmEnabled ? 'settings.digest.badge.ai' : 'settings.digest.badge.rule')}
              </Pill>
            )}
            {settings?.embeddingEnabled && (
              <Pill tone="accent">
                {settings.vectorEngine === 'pgvector' ? 'pgvector' : t('settings.digest.engine.builtin')}
              </Pill>
            )}
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={() => void load()}>
              {t('settings.digest.refresh')}
            </Button>
          </div>
        </div>

        <p className="settings-hint">{t('settings.digest.sub')}</p>

        {/* 1. Async LLM Summarizer */}
        <div className="row between gap-3" style={{ alignItems: 'center' }}>
          <span className="grow stack gap-1">
            <span style={{ fontWeight: 500 }}>{t('settings.digest.llm.toggle')}</span>
            <span className="settings-hint">{t('settings.digest.llm.hint')}</span>
          </span>
          <Switch
            checked={llmEnabled}
            disabled={loading || saving}
            label={t('settings.digest.llm.toggle')}
            onChange={(next) => {
              setLlmEnabled(next)
              setTestInfo({ kind: 'idle' })
            }}
          />
        </div>

        {llmEnabled && (
          <div className="settings-panel stack gap-3">
            <div className="stack gap-1">
              <span className="field-label">{t('settings.digest.llm.modelLabel')}</span>
              {availableModels.length > 0 && (
                <SelectField
                  value={selectValue}
                  disabled={saving}
                  ariaLabel={t('settings.digest.llm.modelLabel')}
                  sheetTitle={t('settings.digest.llm.modelLabel')}
                  options={[
                    ...availableModels.map((m) => ({ value: m, label: m })),
                    { value: CUSTOM_MODEL_SENTINEL, label: t('settings.digest.llm.customOption') },
                  ]}
                  onChange={(v) => {
                    if (v === CUSTOM_MODEL_SENTINEL) {
                      setUseCustomModel(true)
                    } else {
                      setUseCustomModel(false)
                      setLlmModel(v)
                    }
                    setTestInfo({ kind: 'idle' })
                  }}
                />
              )}
              {(availableModels.length === 0 || selectValue === CUSTOM_MODEL_SENTINEL) && (
                <input
                  className="input"
                  value={llmModel}
                  disabled={saving}
                  onChange={(e) => { setLlmModel(e.target.value); setTestInfo({ kind: 'idle' }) }}
                  placeholder={t('settings.digest.llm.modelPlaceholder')}
                />
              )}
              <span className="settings-hint" style={{ fontSize: 12 }}>
                {settings?.llmBaseUrl
                  ? t('settings.digest.llm.gatewaySynced', { url: settings.llmBaseUrl, protocol: llmProtocol })
                  : t('settings.digest.llm.gatewayMissing')}
              </span>
            </div>

            <div className="settings-collapse">
              <button
                type="button"
                className="settings-collapse-head"
                aria-expanded={showGatewayAdvanced}
                onClick={() => setShowGatewayAdvanced((v) => !v)}
              >
                <span className="grow stack gap-1" style={{ textAlign: 'left' }}>
                  <b>{t('settings.digest.llm.advancedTitle')}</b>
                  <span className="settings-hint">{t('settings.digest.llm.advancedHint')}</span>
                </span>
                <ChevronDown size={16} aria-hidden className={cx('settings-chev', showGatewayAdvanced && 'is-open')} />
              </button>
              {showGatewayAdvanced && (
                <div className="settings-collapse-body stack gap-3">
                  <div className="modal-grid-2">
                    <div className="stack gap-1">
                      <span className="field-label">{t('settings.digest.llm.protocol')}</span>
                      <SelectField
                        value={llmProtocol}
                        disabled={saving}
                        ariaLabel={t('settings.digest.llm.protocol')}
                        sheetTitle={t('settings.digest.llm.protocol')}
                        options={[
                          { value: 'openai', label: 'OpenAI' },
                          { value: 'anthropic', label: 'Anthropic' },
                        ]}
                        onChange={(v) => setLlmProtocol(v === 'anthropic' ? 'anthropic' : 'openai')}
                      />
                    </div>
                    <label className="stack gap-1">
                      <span className="field-label">{t('settings.prov.url')}</span>
                      <input
                        className="input"
                        value={llmBaseUrl}
                        disabled={saving}
                        onChange={(e) => setLlmBaseUrl(e.target.value)}
                        placeholder="https://api.example.com/v1"
                      />
                    </label>
                  </div>
                  <div className="stack gap-1">
                    <span className="field-label">
                      {t('settings.prov.key')}{' '}
                      <span className="settings-hint">
                        ({settings?.llmHasApiKey ? t('settings.prov.key.set') : t('settings.prov.key.unset')})
                      </span>
                    </span>
                    <SecretInput
                      value={llmApiKey}
                      disabled={saving}
                      hasSaved={Boolean(settings?.llmHasApiKey)}
                      savedHint={settings?.llmApiKeyHint ?? null}
                      onChange={setLlmApiKey}
                      placeholder={t('settings.prov.key.placeholder')}
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <Button size="sm" variant="secondary" disabled={testing || saving || !llmModel.trim()} onClick={() => void testSummarizer()}>
                {t(testing ? 'settings.prov.testing' : 'settings.digest.llm.test')}
              </Button>
              {testInfo.kind === 'ok' && (
                <span className="onb-result is-ok" role="status" style={{ margin: 0 }}>
                  <Check size={14} aria-hidden />
                  {t('settings.digest.llm.testOk', { ms: testInfo.latencyMs, model: testInfo.model })}
                </span>
              )}
              {testInfo.kind === 'fail' && (
                <span className="onb-result is-bad" role="alert" style={{ margin: 0 }}>
                  {testInfo.message}
                </span>
              )}
            </div>
          </div>
        )}

        {/* 2. Hybrid Vector Retrieval */}
        <div className="row between gap-3" style={{ alignItems: 'center', paddingTop: 4 }}>
          <span className="grow stack gap-1">
            <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <span style={{ fontWeight: 500 }}>{t('settings.digest.embed.toggle')}</span>
              {settings && (
                <Pill>
                  {settings.vectorEngine === 'pgvector' ? 'pgvector' : t('settings.digest.engine.builtin')}
                </Pill>
              )}
            </span>
            <span className="settings-hint">{t('settings.digest.embed.hint')}</span>
          </span>
          <Switch
            checked={embeddingEnabled}
            disabled={loading || saving}
            label={t('settings.digest.embed.toggle')}
            onChange={setEmbeddingEnabled}
          />
        </div>

        {embeddingEnabled && (
          <div className="settings-panel stack gap-3">
            <label className="stack gap-1">
              <span className="field-label">{t('settings.digest.embed.modelLabel')}</span>
              <input
                className="input"
                value={embeddingModel}
                disabled={saving}
                onChange={(e) => setEmbeddingModel(e.target.value)}
                placeholder="text-embedding-3-small / BAAI/bge-m3"
              />
            </label>
            <div className="modal-grid-2">
              <label className="stack gap-1">
                <span className="field-label">{t('settings.digest.embed.urlLabel')}</span>
                <input
                  className="input"
                  value={embeddingBaseUrl}
                  disabled={saving}
                  onChange={(e) => setEmbeddingBaseUrl(e.target.value)}
                  placeholder={t('settings.digest.embed.urlPlaceholder')}
                />
              </label>
              <div className="stack gap-1">
                <span className="field-label">
                  {t('settings.digest.embed.keyLabel')}{' '}
                  <span className="settings-hint">
                    ({settings?.embeddingHasApiKey ? t('settings.prov.key.set') : t('settings.prov.key.unset')})
                  </span>
                </span>
                <SecretInput
                  value={embeddingApiKey}
                  disabled={saving}
                  hasSaved={Boolean(settings?.embeddingHasApiKey)}
                  savedHint={settings?.embeddingApiKeyHint ?? null}
                  onChange={setEmbeddingApiKey}
                  placeholder={t('settings.digest.embed.keyPlaceholder')}
                />
              </div>
            </div>
            <span className="settings-hint" style={{ fontSize: 12 }}>
              {t('settings.digest.embed.note')}
            </span>
          </div>
        )}

        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
            {isDirty && <Pill tone="warn">{t('settings.digest.dirtyBadge')}</Pill>}
            <span className="settings-hint" style={{ fontSize: 12 }}>
              {t('settings.digest.privacyNote')}
            </span>
          </div>
          <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
            {isDirty && settings && (
              <Button size="sm" variant="ghost" icon={RotateCcw} disabled={saving} onClick={() => { applyServerState(settings); setTestInfo({ kind: 'idle' }) }}>
                {t('settings.digest.resetBtn')}
              </Button>
            )}
            <Button variant="primary" disabled={loading || saving} onClick={() => void save()}>
              {t(saving ? 'first.busy' : 'settings.digest.save')}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  )
}
