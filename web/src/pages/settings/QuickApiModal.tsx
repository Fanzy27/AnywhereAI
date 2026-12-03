/**
 * Lightweight 30-second inline Model API setup modal triggered right before launching the Setup Agent.
 * - Never forces navigating away to another onboarding step.
 * - Saves with `skipAutoLocal: true` so remote-server users never boot local PostgreSQL.
 * - Offers a one-click bypass when an already-logged-in local Claude Code or Codex CLI is detected.
 */
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { KeyRound, Sparkles, Terminal } from 'lucide-react'
import { AiMark, Check, X } from '../../ui/icons'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { setupValue, type ModelInput, type ScanAgent } from '../../lib/setup'
import { errText } from '../../features/live/errors'
import { getPrefs, setPrefs } from './prefs'

interface ProviderPreset {
  id: string
  label: string
  protocol: ModelInput['protocol']
  url: string
  defaultModel: string
  keyPlaceholder: string
}

const PRESETS: readonly ProviderPreset[] = [
  { id: 'deepseek', label: 'DeepSeek', protocol: 'openai', url: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', keyPlaceholder: 'sk-...' },
  { id: 'openai', label: 'OpenAI', protocol: 'openai', url: 'https://api.openai.com/v1', defaultModel: 'gpt-4.1', keyPlaceholder: 'sk-...' },
  { id: 'anthropic', label: 'Anthropic', protocol: 'anthropic', url: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-5', keyPlaceholder: 'sk-ant-...' },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'openai', url: 'https://openrouter.ai/api/v1', defaultModel: 'anthropic/claude-sonnet-4', keyPlaceholder: 'sk-or-...' },
  { id: 'siliconflow', label: 'SiliconFlow', protocol: 'openai', url: 'https://api.siliconflow.cn/v1', defaultModel: 'deepseek-ai/DeepSeek-V3', keyPlaceholder: 'sk-...' },
  { id: 'custom', label: 'Custom', protocol: 'openai', url: '', defaultModel: '', keyPlaceholder: 'sk-...' },
]

export interface QuickApiModalProps {
  open: boolean
  onClose: () => void
  onReadyApi: (info: { model: string; latencyMs: number }) => void
  onUseLocalCli?: (cliId: 'claude' | 'codex') => void
}

export function QuickApiModal({ open, onClose, onReadyApi, onUseLocalCli }: QuickApiModalProps) {
  const t = useT()
  const bridge = window.aaSetup
  const [presetId, setPresetId] = useState<string>('deepseek')
  const [protocol, setProtocol] = useState<ModelInput['protocol']>('openai')
  const [url, setUrl] = useState('https://api.deepseek.com/v1')
  const [model, setModel] = useState('deepseek-chat')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [readyClis, setReadyClis] = useState<ScanAgent[]>([])

  useEffect(() => {
    if (!open || !bridge) return
    let live = true
    void setupValue(bridge.scanAgents())
      .then((list) => {
        if (!live) return
        const ready = list.filter(
          (a) => (a.id === 'claude' || a.id === 'codex') && a.installed && a.readiness === 'ready',
        )
        setReadyClis(ready)
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [open, bridge])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, busy, onClose])

  if (!open) return null

  const selectPreset = (p: ProviderPreset) => {
    setPresetId(p.id)
    setProtocol(p.protocol)
    setUrl(p.url)
    setModel(p.defaultModel)
    setError('')
  }

  const submit = async () => {
    if (!bridge || busy) return
    const cleanUrl = url.trim()
    const cleanModel = model.trim()
    const cleanKey = key.trim()
    if (!cleanUrl || !cleanModel || cleanKey.length < 8) {
      setError('E_VALIDATION')
      return
    }
    setBusy(true)
    setError('')
    try {
      const r = await setupValue(bridge.configureModel({
        protocol,
        url: cleanUrl,
        key: cleanKey,
        model: cleanModel,
        models: [cleanModel],
        skipAutoLocal: true,
      }))
      setPrefs({
        providers: { ...getPrefs().providers, [protocol]: { url: cleanUrl, keySet: true } },
        setup: { ...getPrefs().setup, modelDeferred: false },
      })
      setKey('')
      onReadyApi({ model: cleanModel, latencyMs: r.latencyMs })
    } catch (e) {
      const code = e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_MODEL_CONNECTION'
      setError(code)
    } finally {
      setBusy(false)
    }
  }

  const activePreset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0]
  const canSubmit = Boolean(bridge && url.trim() && model.trim() && key.trim().length >= 8 && !busy)

  const modal = (
    <div
      className="setup-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('quickApi.title')}
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <div className="setup-modal-card">
        <header className="setup-modal-head">
          <div className="row gap-2 grow" style={{ alignItems: 'center', minWidth: 0 }}>
            <span className="agent-setup-hero-mark" aria-hidden><AiMark size={16} strokeWidth={2} /></span>
            <div className="stack" style={{ minWidth: 0 }}>
              <strong>{t('quickApi.title')}</strong>
              <span className="settings-hint">{t('quickApi.sub')}</span>
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose} disabled={busy}>
            <X size={16} aria-hidden />
          </button>
        </header>

        <div className="setup-modal-body stack gap-3">
          <div className="stack gap-2">
            <span className="field-label" style={{ margin: 0 }}>{t('quickApi.provider')}</span>
            <div className="quick-api-presets" role="group" aria-label={t('quickApi.provider')}>
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  disabled={busy}
                  className={cx('quick-api-chip', presetId === p.id && 'is-on')}
                  onClick={() => selectPreset(p)}
                >
                  {p.id === 'custom' ? t('quickApi.custom') : p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="stack gap-2">
            <label className="field-label" htmlFor="quick-api-key" style={{ margin: 0 }}>
              <KeyRound size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} aria-hidden />
              {t('settings.prov.key')}
            </label>
            <input
              id="quick-api-key"
              className="input"
              type="password"
              autoComplete="new-password"
              autoFocus
              disabled={busy}
              value={key}
              placeholder={activePreset.keyPlaceholder}
              onChange={(e) => { setKey(e.target.value); setError('') }}
              onKeyDown={(e) => { if (e.key === 'Enter' && canSubmit) void submit() }}
            />
          </div>

          <div className="quick-api-row">
            <div className="stack gap-1 grow">
              <label className="field-label" htmlFor="quick-api-model" style={{ margin: 0 }}>{t('first.model.name')}</label>
              <input
                id="quick-api-model"
                className="input"
                disabled={busy}
                value={model}
                placeholder="deepseek-chat / claude-sonnet-4-5"
                onChange={(e) => { setModel(e.target.value); setError('') }}
              />
            </div>
            {presetId === 'custom' && (
              <div className="stack gap-1">
                <label className="field-label" htmlFor="quick-api-proto" style={{ margin: 0 }}>{t('first.model.protocol')}</label>
                <select
                  id="quick-api-proto"
                  className="input"
                  disabled={busy}
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value as ModelInput['protocol'])}
                >
                  <option value="openai">OpenAI Compatible</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </div>
            )}
          </div>

          {presetId === 'custom' ? (
            <div className="stack gap-1">
              <label className="field-label" htmlFor="quick-api-url" style={{ margin: 0 }}>{t('settings.prov.url')}</label>
              <input
                id="quick-api-url"
                className="input"
                inputMode="url"
                disabled={busy}
                value={url}
                placeholder="https://api.openai.com/v1"
                onChange={(e) => { setUrl(e.target.value); setError('') }}
              />
            </div>
          ) : (
            <p className="settings-hint" style={{ margin: 0 }}>
              {t('quickApi.endpointHint', { url })}
            </p>
          )}

          {error && (
            <p className="onb-result is-bad" role="alert" style={{ margin: 0 }}>
              {error === 'E_SECURE_STORAGE_UNAVAILABLE'
                ? t('first.error.keychain')
                : t('first.error', { code: errText(t, error) })}
            </p>
          )}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center', marginTop: 4 }}>
            <span className="settings-hint">{t('quickApi.reuseNote')}</span>
            <Button variant="primary" icon={Sparkles} disabled={!canSubmit} onClick={() => void submit()}>
              {busy ? t('first.busy') : t('quickApi.submit')}
            </Button>
          </div>

          {onUseLocalCli && readyClis.length > 0 && (
            <div className="quick-api-cli-bar">
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <Terminal size={14} aria-hidden />
                <span className="settings-hint">{t('quickApi.cliBypassHint')}</span>
              </div>
              <div className="row gap-2 wrap">
                {readyClis.map((cli) => (
                  <Button
                    key={cli.id}
                    size="sm"
                    variant="secondary"
                    icon={Check}
                    disabled={busy}
                    onClick={() => onUseLocalCli(cli.id as 'claude' | 'codex')}
                  >
                    {t('quickApi.cliBypassBtn', { name: cli.name })}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
}
