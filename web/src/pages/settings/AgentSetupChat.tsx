/**
 * Agent-first server configuration panel (used in both Settings › Server and Onboarding):
 * 1. Primary: hand setup off to an interactive AI Agent (desktop DSH assistant, connected Anywhere Chief,
 *    or a ready-to-paste prompt for the user's local terminal AI Agent like Claude Code / Codex).
 * 2. Auto-scanned local SSH hosts (`~/.ssh/config`): pick any existing server to target either the
 *    Agent-guided deployment (recommended) or the one-click automated SSH installer below.
 * 3. Secondary (desktop): one-click automated SSH installer via `window.aaSetup.provisionServer` + `joinRemote`,
 *    supporting both `~/.ssh/config` host aliases and manual IP/user/port/key input.
 */
import { useEffect, useMemo, useState } from 'react'
import { KeyRound, Loader2, MessageSquare, Network, Wrench } from 'lucide-react'
import { Bot, Check, Copy, Globe, RefreshCw, Search, Server, AiMark } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { Button, Pill, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { setupValue, type SshHostEntry } from '../../lib/setup'
import { setHub, useHub, type HubConfig } from '../../lib/api'
import { errText } from '../../features/live/errors'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'

export interface AgentSetupChatProps {
  go?: (p: PageId, param?: string) => void
  onOpenAssistant?: (sessionId: string) => void
  onConfigureModel?: () => void
  onConnected?: (hub: HubConfig) => void | Promise<void>
}

interface TargetPromptInfo {
  sshAlias?: string
  host: string
  user: string
  port: string
  keyPath: string
  domain: string
  error?: string
}

function formatTargetLines(lang: 'zh' | 'en', opts: TargetPromptInfo): string[] {
  const details: string[] = []
  if (opts.sshAlias?.trim()) {
    details.push(lang === 'zh'
      ? `- 本机 SSH 配置别名：\`${opts.sshAlias.trim()}\`（连接时请使用 \`ssh -F <用户主目录>/.ssh/config ${opts.sshAlias.trim()}\`）`
      : `- Local SSH config alias: \`${opts.sshAlias.trim()}\` (connect via \`ssh -F <userHome>/.ssh/config ${opts.sshAlias.trim()}\`)`)
  }
  if (opts.host.trim()) details.push(lang === 'zh' ? `- 服务器地址：${opts.host.trim()}` : `- Server host: ${opts.host.trim()}`)
  if (opts.user.trim()) details.push(lang === 'zh' ? `- SSH 用户名：${opts.user.trim()}` : `- SSH user: ${opts.user.trim()}`)
  if (opts.port.trim() && opts.port.trim() !== '22') details.push(lang === 'zh' ? `- SSH 端口：${opts.port.trim()}` : `- SSH port: ${opts.port.trim()}`)
  if (opts.keyPath.trim()) details.push(lang === 'zh' ? `- SSH 私钥路径：${opts.keyPath.trim()}` : `- SSH private key: ${opts.keyPath.trim()}`)
  if (opts.domain.trim()) details.push(lang === 'zh' ? `- 域名：${opts.domain.trim()}` : `- Domain: ${opts.domain.trim()}`)
  return details
}

function buildBundledDshPrompt(lang: 'zh' | 'en', opts: TargetPromptInfo) {
  const details = formatTargetLines(lang, opts)
  if (lang === 'zh') {
    return [
      '请使用 `anywhere-server-setup` 技能，一步步帮我配置并部署我的 AnywhereAI 个人服务器。',
      ...(details.length ? ['', '我希望部署到以下服务器（或请先帮我核对连通性）：', ...details] : []),
      ...(opts.error ? ['', `刚才自动安装遇到报错：${opts.error}，请先帮我排查并修复。`] : []),
    ].join('\n')
  }
  return [
    'Please use the `anywhere-server-setup` skill to walk me through configuring and deploying my personal AnywhereAI server.',
    ...(details.length ? ['', 'Target server details (please verify connectivity first):', ...details] : []),
    ...(opts.error ? ['', `Automated install failed with: ${opts.error}. Please diagnose and fix this first.`] : []),
  ].join('\n')
}

function buildExternalAgentPrompt(lang: 'zh' | 'en', opts: TargetPromptInfo) {
  const details = formatTargetLines(lang, opts)
  if (lang === 'zh') {
    return [
      '请帮我完成 AnywhereAI 个人服务器的配置与部署：',
      ...(details.length ? ['', '我希望部署到以下服务器：', ...details] : []),
      ...(opts.error ? ['', `刚才自动安装遇到报错：${opts.error}，请优先帮我排查并修复。`] : []),
      '',
      '请按顺序帮我处理：',
      '1. 如果我还没指定服务器或私钥，先帮我扫描本机 ~/.ssh/config 与 ~/.ssh 可用密钥，或告诉我怎么准备一台 1-2GB 内存的 Linux 服务器。',
      '2. 测试 SSH 连通性与免密 sudo 权限（如有问题先帮我修复）。',
      '3. 在服务器上下载并执行 AnywhereAI 安装脚本（`install-server.sh --print-json`），按情况配好 HTTPS（域名自动 Caddy 或无域名 IP/隧道方案）。',
      '4. 验证服务健康状态，并把最终生成的「服务器地址|连接码」（电脑与手机连接码）清晰发给我。',
    ].join('\n')
  }
  return [
    'Please help me configure and deploy my personal AnywhereAI server:',
    ...(details.length ? ['', 'Target server details:', ...details] : []),
    ...(opts.error ? ['', `Automated install failed with: ${opts.error}. Please diagnose and fix this first.`] : []),
    '',
    'Please walk through:',
    '1. If I have not picked a server or key yet, inspect my local ~/.ssh/config hosts and ~/.ssh keys, or guide me to prepare a 1–2 GB Linux server.',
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

  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([])
  const [sshScanning, setSshScanning] = useState(false)
  const [sshQuery, setSshQuery] = useState('')
  const [sshExpanded, setSshExpanded] = useState(false)
  const [selectedAlias, setSelectedAlias] = useState<string>('')

  const [host, setHost] = useState('')
  const [user, setUser] = useState('root')
  const [port, setPort] = useState('22')
  const [keyPath, setKeyPath] = useState('')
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

  // Auto-detect local SSH config hosts, SSH keys, and desktop model readiness on mount.
  useEffect(() => {
    if (!bridge) return
    let live = true
    void setupValue(bridge.status()).then((s) => {
      if (!live) return
      const keys = s.sshKeys ?? []
      setSshKeys(keys)
      if (keys.length > 0) setKeyPath((cur) => (cur === '' ? keys[0] : cur))
      if (Array.isArray(s.sshHosts)) setSshHosts(s.sshHosts)
      setModelConfigured(Boolean(s.model?.configured))
    }).catch(() => undefined)
    return () => { live = false }
  }, [bridge])

  const rescanSsh = async () => {
    if (!bridge?.scanSshHosts || sshScanning) return
    setSshScanning(true)
    try {
      const hosts = await setupValue(bridge.scanSshHosts())
      setSshHosts(hosts)
    } catch { /* keep previous list */ } finally {
      setSshScanning(false)
    }
  }

  const pickSshHost = (entry: SshHostEntry) => {
    setError('')
    if (selectedAlias === entry.alias) {
      setSelectedAlias('')
      return
    }
    setSelectedAlias(entry.alias)
    setHost(entry.hostName)
    setUser(entry.user || 'root')
    setPort(String(entry.port ?? 22))
    setKeyPath(entry.identityFile ?? '')
  }

  const clearSelectedHost = () => {
    setSelectedAlias('')
    if (!keyPath && sshKeys.length > 0) setKeyPath(sshKeys[0])
  }

  const filteredSshHosts = useMemo(() => {
    const q = sshQuery.trim().toLowerCase()
    if (!q) return sshHosts
    return sshHosts.filter((h) =>
      h.alias.toLowerCase().includes(q)
      || h.hostName.toLowerCase().includes(q)
      || (h.user && h.user.toLowerCase().includes(q))
      || h.source.toLowerCase().includes(q),
    )
  }, [sshHosts, sshQuery])

  const visibleSshHosts = sshQuery.trim() || sshExpanded ? filteredSshHosts : filteredSshHosts.slice(0, 6)
  const selectedEntry = sshHosts.find((h) => h.alias === selectedAlias)

  // Gentle stage indicator while SSH installation runs (gives clear feedback during the 3-8 min install).
  useEffect(() => {
    if (!busy) return
    setStage(1)
    const t1 = window.setTimeout(() => setStage((s) => (s === 1 ? 2 : s)), 4000)
    const t2 = window.setTimeout(() => setStage((s) => (s === 2 ? 3 : s)), 45000)
    return () => { window.clearTimeout(t1); window.clearTimeout(t2) }
  }, [busy])

  const currentPromptInfo = (errContext?: string): TargetPromptInfo => ({
    ...(selectedAlias ? { sshAlias: selectedAlias } : {}),
    host,
    user,
    port,
    keyPath,
    domain,
    ...(errContext ? { error: errContext } : {}),
  })

  const openChatAgent = async (errContext?: string) => {
    setAgentError('')
    setAgentNeedModel(false)

    if (bridge) {
      setOpeningAgent(true)
      try {
        const opened = await setupValue(bridge.openAssistant({ purpose: 'server-setup' }))
        setHub(opened.hub)
        prefillDraft(opened.sessionId, buildBundledDshPrompt(lang, currentPromptInfo(errContext)))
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
      prefillDraft(CHIEF_SESSION, buildExternalAgentPrompt(lang, currentPromptInfo(errContext)))
      go('chat', CHIEF_SESSION)
    }
  }

  const copyPromptForAgent = async (errContext?: string) => {
    const prompt = buildExternalAgentPrompt(lang, currentPromptInfo(errContext))
    if (await copyText(prompt)) toast(t('serverSetup.agentHero.copied'), { tone: 'ok' })
    else toast(t('live.err.E_INTERNAL'), { tone: 'danger' })
  }

  const start = async () => {
    if (!bridge?.provisionServer) { setError('E_DESKTOP_REQUIRED'); return }
    const usingAlias = Boolean(selectedAlias)
    if (!usingAlias && !/^[A-Za-z0-9.:-]{1,253}$/.test(host.trim())) { setError('E_SERVER_ADDRESS'); return }
    if (user.trim() && !/^(root|[a-z_][a-z0-9_-]{0,31})$/.test(user.trim())) { setError('E_SSH_USER'); return }
    const portNum = port.trim() ? Number(port.trim()) : 22
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) { setError('E_VALIDATION'); return }
    setBusy(true); setError(''); setCard(null); setConnected(false); setStage(1)
    try {
      const result = await setupValue(bridge.provisionServer({
        ...(usingAlias ? { sshAlias: selectedAlias } : { host: host.trim() }),
        ...(user.trim() ? { user: user.trim() } : {}),
        ...(port.trim() ? { port: portNum } : {}),
        ...(keyPath.trim() ? { keyPath: keyPath.trim() } : {}),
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
  const canAutoInstall = !busy && (Boolean(selectedAlias) || Boolean(host.trim()))

  return (
    <div className="agent-setup">
      {/* 1. Primary hero: Interactive AI Agent setup (always highest priority) */}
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

        {selectedEntry && (
          <div className="ssh-selected-bar">
            <Server size={14} aria-hidden />
            <span className="grow">
              {t('serverSetup.ssh.targetSelected', {
                alias: selectedEntry.alias,
                addr: `${selectedEntry.user ? `${selectedEntry.user}@` : ''}${selectedEntry.hostName}${selectedEntry.port && selectedEntry.port !== 22 ? `:${selectedEntry.port}` : ''}`,
              })}
            </span>
            <button type="button" className="model-picker-setdef" onClick={clearSelectedHost}>{t('serverSetup.ssh.clearTarget')}</button>
          </div>
        )}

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
            variant={desktop || (hub && go) ? 'secondary' : 'primary'}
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
                variant="secondary"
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

      {/* 2. Desktop: Auto-scanned local SSH hosts (~/.ssh/config) — feeds both Agent setup above & one-click SSH below */}
      {desktop && (
        <div className="ssh-hosts-panel">
          <div className="stack gap-1">
            <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong className="agent-setup-form-title">{t('serverSetup.ssh.title')}</strong>
                {sshHosts.length > 0 && <Pill>{t('serverSetup.ssh.count', { n: sshHosts.length })}</Pill>}
              </div>
              {bridge?.scanSshHosts && (
                <Button size="sm" variant="ghost" icon={RefreshCw} disabled={sshScanning || busy} onClick={() => void rescanSsh()}>
                  {sshScanning ? t('serverSetup.ssh.scanning') : t('serverSetup.ssh.rescan')}
                </Button>
              )}
            </div>
            <p className="settings-hint">{t('serverSetup.ssh.sub')}</p>
          </div>

          {sshHosts.length === 0 ? (
            <p className="settings-hint">{t('serverSetup.ssh.empty')}</p>
          ) : (
            <>
              {sshHosts.length > 6 && (
                <div className="model-picker-search">
                  <Search size={14} aria-hidden />
                  <input
                    type="search"
                    className="input"
                    value={sshQuery}
                    placeholder={t('serverSetup.ssh.searchPh')}
                    aria-label={t('serverSetup.ssh.searchPh')}
                    onChange={(e) => setSshQuery(e.target.value)}
                  />
                </div>
              )}
              <div className="ssh-host-grid" role="group" aria-label={t('serverSetup.ssh.title')}>
                {visibleSshHosts.map((h) => {
                  const active = selectedAlias === h.alias
                  const addr = `${h.user ? `${h.user}@` : ''}${h.hostName}${h.port && h.port !== 22 ? `:${h.port}` : ''}`
                  return (
                    <button
                      key={h.alias}
                      type="button"
                      className={cx('ssh-host-card', active && 'is-on')}
                      aria-pressed={active}
                      disabled={busy}
                      onClick={() => pickSshHost(h)}
                    >
                      <div className="row between gap-2" style={{ alignItems: 'center', width: '100%' }}>
                        <span className="row gap-2" style={{ minWidth: 0, alignItems: 'center' }}>
                          <Server size={14} aria-hidden className="faint" style={{ flex: 'none' }} />
                          <strong className="clamp-1">{h.alias}</strong>
                        </span>
                        {active && <Check size={14} strokeWidth={2.4} aria-hidden className="ssh-host-check" />}
                      </div>
                      <code className="ssh-host-addr clamp-1">{addr}</code>
                      <div className="row gap-1 wrap">
                        {h.hasProxy && <span className="model-picker-tag">{t('serverSetup.ssh.proxy')}</span>}
                        {h.identityFile && <span className="model-picker-tag">{h.identityFile.split('/').pop()}</span>}
                        {h.source !== 'config' && <span className="model-picker-tag">{h.source}</span>}
                      </div>
                    </button>
                  )
                })}
              </div>
              {filteredSshHosts.length === 0 && <p className="settings-hint">{t('serverSetup.ssh.searchEmpty')}</p>}
              {!sshQuery.trim() && filteredSshHosts.length > 6 && (
                <div>
                  <Button size="sm" variant="ghost" onClick={() => setSshExpanded((v) => !v)}>
                    {sshExpanded ? t('serverSetup.ssh.collapse') : t('serverSetup.ssh.showAll', { n: filteredSshHosts.length })}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 3. Desktop-only: One-click automated SSH installer (no LLM API required) */}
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
              <input
                className="input"
                value={host}
                disabled={busy}
                placeholder="203.0.113.10 / hub.example.com"
                onChange={(e) => { setHost(e.target.value); if (selectedAlias) setSelectedAlias('') }}
              />
              <span className="settings-hint">
                {selectedAlias ? t('serverSetup.ssh.usingAlias', { alias: selectedAlias }) : t('serverSetup.hostHint')}
              </span>
            </label>
            <label className="agent-setup-field">
              <span className="field-label">{t('serverSetup.user')}</span>
              <input className="input" value={user} disabled={busy} placeholder="root / ubuntu" onChange={(e) => setUser(e.target.value)} />
              <span className="settings-hint">{t('serverSetup.userHint')}</span>
            </label>
            <label className="agent-setup-field">
              <span className="field-label">{t('live.server.agent.port')}</span>
              <input className="input num" inputMode="numeric" value={port} disabled={busy} placeholder="22" onChange={(e) => setPort(e.target.value)} />
              <span className="settings-hint">{t('serverSetup.portHint')}</span>
            </label>
            <label className="agent-setup-field is-wide">
              <span className="field-label">{t('serverSetup.key')}</span>
              <input className="input" value={keyPath} disabled={busy} placeholder={selectedAlias ? t('serverSetup.ssh.keyOptionalPh') : '~/.ssh/id_ed25519'} onChange={(e) => setKeyPath(e.target.value)} />
              <span className="settings-hint">{selectedAlias ? t('serverSetup.ssh.keyOptionalHint') : t('serverSetup.keyHint')}</span>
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
            <Button variant="primary" disabled={!canAutoInstall} onClick={() => void start()}>
              {busy ? t('serverSetup.running') : t('serverSetup.start')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
