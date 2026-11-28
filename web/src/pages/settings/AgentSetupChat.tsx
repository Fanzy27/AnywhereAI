/**
 * Agent-first server configuration panel (used in both Settings › Server and Onboarding):
 * 1. Primary: hand setup off to an interactive AI Agent (desktop DSH assistant, connected Anywhere Chief,
 *    or a ready-to-paste prompt for the user's local terminal AI Agent like Claude Code / Codex).
 * 2. Secondary (desktop): one-click automated SSH installer via `window.aaSetup.provisionServer` + `joinRemote`,
 *    with auto-detected `~/.ssh` keys, clear 4-step progress, and one-click handoff to the chat Agent on errors.
 */
import { useEffect, useState } from 'react'
import { KeyRound, Loader2, MessageSquare, Network, Wrench } from 'lucide-react'
import { Bot, Check, Copy, Globe, Server, AiMark } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { Button, Pill, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { setupValue } from '../../lib/setup'
import { setHub, useHub, type HubConfig } from '../../lib/api'
import { errText } from '../../features/live/errors'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'

export interface AgentSetupChatProps {
  go?: (p: PageId, param?: string) => void
  onOpenAssistant?: (sessionId: string) => void
  onConfigureModel?: () => void
  onConnected?: (hub: HubConfig) => void | Promise<void>
}

function buildBundledDshPrompt(lang: 'zh' | 'en', opts: { host: string; user: string; keyPath: string; domain: string; error?: string }) {
  const details: string[] = []
  if (opts.host.trim()) details.push(lang === 'zh' ? `- 服务器地址：${opts.host.trim()}` : `- Server host: ${opts.host.trim()}`)
  if (opts.user.trim()) details.push(lang === 'zh' ? `- SSH 用户名：${opts.user.trim()}` : `- SSH user: ${opts.user.trim()}`)
  if (opts.keyPath.trim()) details.push(lang === 'zh' ? `- SSH 私钥路径：${opts.keyPath.trim()}` : `- SSH private key: ${opts.keyPath.trim()}`)
  if (opts.domain.trim()) details.push(lang === 'zh' ? `- 域名：${opts.domain.trim()}` : `- Domain: ${opts.domain.trim()}`)

  if (lang === 'zh') {
    return [
      '请使用 `anywhere-server-setup` 技能，一步步帮我配置并部署我的 AnywhereAI 个人服务器。',
      ...(details.length ? ['', '我目前已填的信息：', ...details] : []),
      ...(opts.error ? ['', `刚才自动安装遇到报错：${opts.error}，请先帮我排查并修复。`] : []),
    ].join('\n')
  }
  return [
    'Please use the `anywhere-server-setup` skill to walk me through configuring and deploying my personal AnywhereAI server.',
    ...(details.length ? ['', 'Current details:', ...details] : []),
    ...(opts.error ? ['', `Automated install failed with: ${opts.error}. Please diagnose and fix this first.`] : []),
  ].join('\n')
}

function buildExternalAgentPrompt(lang: 'zh' | 'en', opts: { host: string; user: string; keyPath: string; domain: string; error?: string }) {
  const details: string[] = []
  if (opts.host.trim()) details.push(lang === 'zh' ? `- 服务器地址：${opts.host.trim()}` : `- Server host: ${opts.host.trim()}`)
  if (opts.user.trim()) details.push(lang === 'zh' ? `- SSH 用户名：${opts.user.trim()}` : `- SSH user: ${opts.user.trim()}`)
  if (opts.keyPath.trim()) details.push(lang === 'zh' ? `- SSH 私钥路径：${opts.keyPath.trim()}` : `- SSH private key: ${opts.keyPath.trim()}`)
  if (opts.domain.trim()) details.push(lang === 'zh' ? `- 域名：${opts.domain.trim()}` : `- Domain: ${opts.domain.trim()}`)

  if (lang === 'zh') {
    return [
      '请帮我完成 AnywhereAI 个人服务器的配置与部署：',
      ...(details.length ? ['', '我目前填写的信息：', ...details] : []),
      ...(opts.error ? ['', `刚才自动安装遇到报错：${opts.error}，请优先帮我排查并修复。`] : []),
      '',
      '请按顺序帮我处理：',
      '1. 如果我还没提供服务器或私钥，先帮我检查本机 ~/.ssh 可用密钥，或告诉我怎么准备一台 1-2GB 内存的 Linux 服务器。',
      '2. 测试 SSH 连通性与免密 sudo 权限（如有问题先帮我修复）。',
      '3. 在服务器上下载并执行 AnywhereAI 安装脚本（`install-server.sh --print-json`），按情况配好 HTTPS（域名自动 Caddy 或无域名 IP/隧道方案）。',
      '4. 验证服务健康状态，并把最终生成的「服务器地址|连接码」（电脑与手机连接码）清晰发给我。',
    ].join('\n')
  }
  return [
    'Please help me configure and deploy my personal AnywhereAI server:',
    ...(details.length ? ['', 'Current details:', ...details] : []),
    ...(opts.error ? ['', `Automated install failed with: ${opts.error}. Please diagnose and fix this first.`] : []),
    '',
    'Please walk through:',
    '1. If I have not provided a server or key yet, inspect my local ~/.ssh keys or guide me to prepare a 1–2 GB Linux server.',
    '2. Verify SSH connectivity and passwordless sudo (and help fix any issues).',
    '3. Download and run the AnywhereAI server installer (`install-server.sh --print-json`), configuring HTTPS (Caddy with domain, or IP/tunnel fallback).',
    '4. Verify server health and return the final `serverUrl|connectionCode` (for desktop and mobile) so I can connect immediately.',
  ].join('\n')
}

export function AgentSetupChat({ go, onOpenAssistant, onConfigureModel, onConnected }: AgentSetupChatProps) {
  const t = useT()
  const hub = useHub()
  const { lang, toast } = useStore()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)

  const [host, setHost] = useState('')
  const [user, setUser] = useState('root')
  const [keyPath, setKeyPath] = useState('~/.ssh/id_ed25519')
  const [domain, setDomain] = useState('')
  const [sshKeys, setSshKeys] = useState<string[]>([])
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null)

  const [openingAgent, setOpeningAgent] = useState(false)
  const [agentNeedModel, setAgentNeedModel] = useState(false)
  const [agentError, setAgentError] = useState('')

  const [busy, setBusy] = useState(false)
  const [stage, setStage] = useState(0) // 0=idle, 1..4=active step, 5=done
  const [error, setError] = useState('')
  const [card, setCard] = useState<{ url: string; deviceCode: string; clientCode: string } | null>(null)
  const [connected, setConnected] = useState(false)

  // Auto-detect local SSH keys and desktop model readiness on mount.
  useEffect(() => {
    if (!bridge) return
    let live = true
    void setupValue(bridge.status()).then((s) => {
      if (!live) return
      const keys = s.sshKeys ?? []
      setSshKeys(keys)
      if (keys.length > 0) setKeyPath((cur) => (cur === '~/.ssh/id_ed25519' && !keys.includes(cur) ? keys[0] : cur))
      setModelConfigured(Boolean(s.model?.configured))
    }).catch(() => undefined)
    return () => { live = false }
  }, [bridge])

  // Gentle stage indicator while SSH installation runs (gives clear feedback during the 3-8 min install).
  useEffect(() => {
    if (!busy) return
    setStage(1)
    const t1 = window.setTimeout(() => setStage((s) => (s === 1 ? 2 : s)), 4000)
    const t2 = window.setTimeout(() => setStage((s) => (s === 2 ? 3 : s)), 45000)
    return () => { window.clearTimeout(t1); window.clearTimeout(t2) }
  }, [busy])

  const openChatAgent = async (errContext?: string) => {
    setAgentError('')
    setAgentNeedModel(false)

    if (bridge) {
      setOpeningAgent(true)
      try {
        const opened = await setupValue(bridge.openAssistant({ purpose: 'server-setup' }))
        setHub(opened.hub)
        prefillDraft(opened.sessionId, buildBundledDshPrompt(lang, { host, user, keyPath, domain, error: errContext }))
        if (onOpenAssistant) onOpenAssistant(opened.sessionId)
        else go?.('chat', opened.sessionId)
      } catch (e) {
        const code = isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_SETUP_FAILED')
        if (code === 'E_MODEL_REQUIRED') setAgentNeedModel(true)
        else setAgentError(code)
      } finally {
        setOpeningAgent(false)
      }
      return
    }

    if (hub && go) {
      prefillDraft(CHIEF_SESSION, buildExternalAgentPrompt(lang, { host, user, keyPath, domain, error: errContext }))
      go('chat', CHIEF_SESSION)
    }
  }

  const copyPromptForAgent = async (errContext?: string) => {
    const prompt = buildExternalAgentPrompt(lang, { host, user, keyPath, domain, error: errContext })
    if (await copyText(prompt)) toast(t('serverSetup.agentHero.copied'), { tone: 'ok' })
    else toast(t('live.err.E_INTERNAL'), { tone: 'danger' })
  }

  const start = async () => {
    if (!bridge?.provisionServer) { setError('E_DESKTOP_REQUIRED'); return }
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(host.trim())) { setError('E_SERVER_ADDRESS'); return }
    if (!/^(root|[a-z_][a-z0-9_-]{0,31})$/.test(user.trim())) { setError('E_SSH_USER'); return }
    setBusy(true); setError(''); setCard(null); setConnected(false); setStage(1)
    try {
      const result = await setupValue(bridge.provisionServer({
        host: host.trim(), user: user.trim() || 'root', keyPath: keyPath.trim() || '~/.ssh/id_ed25519',
        ...(domain.trim() ? { domain: domain.trim() } : {}),
      }))
      setCard(result)
      setStage(4)
      try {
        const joined = await setupValue(bridge.joinRemote({ url: result.url, code: result.deviceCode }))
        setHub(joined.hub)
        setConnected(true)
        setStage(5)
        await onConnected?.(joined.hub)
      } catch {
        setStage(5)
      }
    } catch (e) {
      setStage(0)
      setError(isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_SSH_FAILED'))
    } finally { setBusy(false) }
  }

  const steps = ['serverSetup.step1', 'serverSetup.step2', 'serverSetup.step3', 'serverSetup.step4'] as const

  return (
    <div className="agent-setup">
      {/* 1. Primary hero: Interactive AI Agent setup */}
      <div className="agent-setup-hero">
        <div className="agent-setup-hero-head">
          <span className="agent-setup-hero-mark" aria-hidden><AiMark size={18} strokeWidth={1.9} /></span>
          <div className="grow stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong>{t('serverSetup.agentHero.title')}</strong>
              <Pill tone="accent">{t('live.server.recommended')}</Pill>
            </div>
            <p className="settings-hint">{t('serverSetup.agentHero.sub')}</p>
          </div>
        </div>

        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
          {desktop && (
            <Button
              variant="primary"
              icon={MessageSquare}
              disabled={openingAgent || busy}
              onClick={() => void openChatAgent()}
            >
              {openingAgent ? t('serverSetup.agentHero.opening') : t('serverSetup.agentHero.openDesktop')}
            </Button>
          )}
          {!desktop && hub && go && (
            <Button
              variant="primary"
              icon={Bot}
              onClick={() => void openChatAgent()}
            >
              {t('serverSetup.agentHero.openChief')}
            </Button>
          )}
          <Button
            variant={desktop || (hub && go) ? 'ghost' : 'primary'}
            icon={Copy}
            onClick={() => void copyPromptForAgent()}
          >
            {t('serverSetup.agentHero.copyPrompt')}
          </Button>
        </div>

        {desktop && (agentNeedModel || modelConfigured === false) && (
          <div className="agent-setup-notice">
            <span className="settings-hint">{t('serverSetup.agentHero.needModel')}</span>
            {(onConfigureModel || go) && (
              <Button
                size="sm"
                variant="ghost"
                icon={Wrench}
                onClick={() => { if (onConfigureModel) onConfigureModel(); else go?.('settings', 'agents') }}
              >
                {t('serverSetup.agentHero.goModel')}
              </Button>
            )}
          </div>
        )}
        {agentError !== '' && <p className="settings-err" role="alert">{errText(t, agentError)}</p>}
        {!desktop && <p className="settings-hint">{t('serverSetup.agentHero.browserNote')}</p>}
      </div>

      {/* 2. Desktop-only: One-click automated SSH installer (no LLM API required) */}
      {desktop && (
        <div className="agent-setup-form-card">
          <div className="stack gap-1">
            <div className="agent-setup-form-title">{t('serverSetup.autoTitle')}</div>
            <p className="settings-hint">{t('serverSetup.autoSub')}</p>
          </div>

          <details className="agent-setup-help">
            <summary className="settings-hint">{t('serverSetup.checklistTitle')}</summary>
            <div className="agent-setup-req-grid" style={{ marginTop: 10 }}>
              {([
                ['serverSetup.item1', Server],
                ['serverSetup.item2', Network],
                ['serverSetup.item3', KeyRound],
                ['serverSetup.item4', Globe],
              ] as const).map(([key, Icon]) => (
                <div className="agent-setup-req" key={key}>
                  <span className="agent-setup-req-icon" aria-hidden><Icon size={15} /></span>
                  <div className="agent-setup-req-body">
                    <b>{t(`${key}.title`)}</b>
                    <p>{t(`${key}.what`)}</p>
                    <p className="settings-hint">{t(`${key}.how`)}</p>
                  </div>
                </div>
              ))}
            </div>
            <p className="settings-hint" style={{ marginTop: 8 }}>{t('serverSetup.noServer.body')}</p>
          </details>

          <div className="agent-setup-form-grid">
            <label className="agent-setup-field is-wide">
              <span className="field-label">{t('serverSetup.host')}</span>
              <input className="input" value={host} disabled={busy} placeholder="203.0.113.10 / hub.example.com" onChange={(e) => setHost(e.target.value)} />
              <span className="settings-hint">{t('serverSetup.hostHint')}</span>
            </label>
            <label className="agent-setup-field">
              <span className="field-label">{t('serverSetup.user')}</span>
              <input className="input" value={user} disabled={busy} placeholder="root / ubuntu" onChange={(e) => setUser(e.target.value)} />
              <span className="settings-hint">{t('serverSetup.userHint')}</span>
            </label>
            <label className="agent-setup-field">
              <span className="field-label">{t('serverSetup.key')}</span>
              <input className="input" value={keyPath} disabled={busy} placeholder="~/.ssh/id_ed25519" onChange={(e) => setKeyPath(e.target.value)} />
              <span className="settings-hint">{t('serverSetup.keyHint')}</span>
            </label>
            {sshKeys.length > 0 && (
              <div className="agent-setup-keys is-wide">
                <span className="settings-hint">{t('serverSetup.keysFound')}</span>
                <div className="row gap-2 wrap">
                  {sshKeys.map((k) => (
                    <button
                      key={k}
                      type="button"
                      className={cx('agent-setup-key-chip', keyPath === k && 'is-on')}
                      disabled={busy}
                      onClick={() => setKeyPath(k)}
                    >
                      <code>{k}</code>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className="agent-setup-field is-wide">
              <span className="field-label">{t('serverSetup.domain')}</span>
              <input className="input" value={domain} disabled={busy} placeholder="hub.example.com" onChange={(e) => setDomain(e.target.value)} />
              <span className="settings-hint">{t('serverSetup.domainHint')}</span>
            </label>
            <p className="settings-hint is-wide">{t('serverSetup.builtin')}</p>
          </div>

          {stage > 0 && (
            <ol className="agent-setup-steps" aria-live="polite">
              {steps.map((k, idx) => {
                const stepNum = idx + 1
                const isDone = stage > stepNum
                const isCur = busy && stage === stepNum
                return (
                  <li key={k} className={cx('agent-setup-step', isDone && 'is-done', isCur && 'is-cur')}>
                    <span className="agent-setup-step-dot" aria-hidden>
                      {isDone ? <Check size={12} strokeWidth={2.5} /> : isCur ? <Loader2 size={12} className="spin" /> : stepNum}
                    </span>
                    <span>{t(k)}</span>
                  </li>
                )
              })}
            </ol>
          )}

          {error !== '' && (
            <div className="agent-setup-err-box" role="alert">
              <p className="settings-err">{errText(t, error)}</p>
              <div className="row gap-2 wrap">
                <Button size="sm" variant="ghost" icon={MessageSquare} disabled={openingAgent} onClick={() => void openChatAgent(errText(t, error))}>
                  {t('serverSetup.fixWithAgent')}
                </Button>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void copyPromptForAgent(errText(t, error))}>
                  {t('serverSetup.agentHero.copyPrompt')}
                </Button>
              </div>
            </div>
          )}

          {card && (
            <div className="agent-chat-card">
              <div className="settings-hint">{t('serverSetup.serverUrl')}：<code>{card.url}</code></div>
              <div className="settings-hint">{t('serverSetup.computerCode')}：<code>{card.deviceCode}</code></div>
              <div className="settings-hint">{t('serverSetup.mobileCode')}：<code>{card.clientCode}</code></div>
              <div className="row gap-2 wrap">
                <Button size="sm" icon={Copy} onClick={() => { void copyText(`${card.url}|${card.deviceCode}`).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })) }}>{t('serverSetup.copy')}</Button>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => { void copyText(`${card.url}|${card.clientCode}`).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })) }}>{t('serverSetup.copyMobile')}</Button>
                {connected && <Button size="sm" variant="ghost" icon={Check} disabled>{t('serverSetup.connected')}</Button>}
              </div>
              <span className="settings-hint">{t('serverSetup.after')}</span>
            </div>
          )}

          <div className="agent-setup-actions">
            <span className="settings-hint">{t('serverSetup.privacy')}</span>
            <Button variant="primary" disabled={busy || !host.trim()} onClick={() => void start()}>
              {busy ? t('serverSetup.running') : t('serverSetup.start')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
