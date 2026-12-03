/**
 * Simple, jargon-free step-by-step guided setup modal for a single information source.
 * Multi-method sources: 1. Choose method -> 2. Sign in / Connect -> 3. Pick what to watch.
 * Single-method sources: 1. Sign in / Connect -> 2. Pick what to watch.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, BookOpen, CheckCircle2, ExternalLink, FileUp, PlugZap, ShieldAlert } from 'lucide-react'
import { AiMark, Check, Lock, MessageCircle, RefreshCw } from '../../ui/icons'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { isApiError } from '../../lib/api/client'
import { getHub, useHub } from '../../lib/api/hub'
import {
  sourcesApi,
  type CreateSourceInput,
  type DeviceSummary,
  type ImapPreset,
  type ImportResult,
  type InfoSource,
  type MonitorTarget,
  type OAuthAppStatus,
  type OAuthProviderId,
  type PlatformCapability,
  type ProviderOption,
  type SourceKind,
  type SourcePlacement,
  type SourceProvider,
  type SourceSubject,
} from '../../lib/api/sources'
import { Button, Overlay, SelectField, cx } from '../../ui'
import { ClawbotQrCard, type ClawbotConfirmedPayload } from './ClawbotQrCard'
import { OAuthConnectCard, type OAuthCompletedPayload } from './OAuthConnectCard'
import { TargetEditor, mergeTargets } from './TargetEditor'
import {
  buildTextImportPayload,
  chatMetadata,
  extractDocumentTitle,
  extractNormalizedSubjects,
  scopeImport,
  subjectForTextDocument,
} from './importScope'
import { KIND_ICONS, defaultProviderFor } from './SourceSetup'
import {
  customSourcesDocUrl,
  detectImapPresetFromEmail,
  diagnoseConnectorError,
  isBridgeSource,
  isInboxSubject,
  isMailSource,
  providerGuideSteps,
  supportsAllMode,
  type GuideStepSpec,
} from './sourceGuidance'

interface QueuedFile {
  name: string
  format: 'chatlab' | 'normalized' | 'text'
  data: unknown
  rawText?: string
  title?: string
  subjects: SourceSubject[]
}

type WizardStep = 'method' | 'connect' | 'scope'

const OAUTH_SOURCE_PROVIDERS = new Set<SourceProvider>([
  'gmail_oauth',
  'outlook_oauth',
  'feishu_oauth',
  'slack_oauth',
  'discord_oauth',
])

const FALLBACK_IMAP_PRESETS: ImapPreset[] = [
  { id: 'gmail', labelZh: 'Gmail', labelEn: 'Gmail', host: 'imap.gmail.com', port: 993, tls: true, defaultFolders: ['INBOX'], hintZh: '', hintEn: '', authNoteZh: '', authNoteEn: '' },
  { id: 'qq', labelZh: 'QQ 邮箱', labelEn: 'QQ Mail', host: 'imap.qq.com', port: 993, tls: true, defaultFolders: ['INBOX'], hintZh: '', hintEn: '', authNoteZh: '', authNoteEn: '' },
  { id: 'netease163', labelZh: '163 邮箱', labelEn: '163 Mail', host: 'imap.163.com', port: 993, tls: true, defaultFolders: ['INBOX'], hintZh: '', hintEn: '', authNoteZh: '', authNoteEn: '' },
  { id: 'icloud', labelZh: 'iCloud', labelEn: 'iCloud', host: 'imap.mail.me.com', port: 993, tls: true, defaultFolders: ['INBOX'], hintZh: '', hintEn: '', authNoteZh: '', authNoteEn: '' },
  { id: 'fastmail', labelZh: 'Fastmail', labelEn: 'Fastmail', host: 'imap.fastmail.com', port: 993, tls: true, defaultFolders: ['INBOX'], hintZh: '', hintEn: '', authNoteZh: '', authNoteEn: '' },
  { id: 'custom', labelZh: '其他邮箱', labelEn: 'Other', host: '', port: 993, tls: true, defaultFolders: ['INBOX'], hintZh: '', hintEn: '', authNoteZh: '', authNoteEn: '' },
]

const errorCode = (e: unknown) =>
  isApiError(e)
    ? e.code
    : e instanceof Error && /^E_[A-Z0-9_]+$/.test(e.message)
      ? e.message
      : 'E_NETWORK'

/** Plain-language title & 1-line subtitle for each connection method (zero technical jargon). */
function simpleMethodCopy(t: TFn, lang: 'zh' | 'en', kind: SourceKind, opt: ProviderOption): { title: string; desc: string } {
  const key =
    opt.id === 'file_import'
      ? (kind === 'wechat' ? 'wechat_file' : 'meeting_file')
      : opt.id
  const titleKey = `sources.simple.method.${key}.title`
  const descKey = `sources.simple.method.${key}.desc`
  const title = t(titleKey)
  const desc = t(descKey)
  return {
    title: title !== titleKey ? title : (lang === 'zh' ? opt.labelZh : opt.labelEn),
    desc: desc !== descKey ? desc : (lang === 'zh' ? opt.summaryZh : opt.summaryEn),
  }
}

export function SourceSetupModal({
  kind,
  sources,
  platformMeta,
  imapPresets,
  devices,
  oauthApps,
  onOAuthAppUpdated,
  onAskChief,
  onClose,
  onCreated,
}: {
  kind: SourceKind
  sources: InfoSource[]
  platformMeta?: PlatformCapability
  imapPresets: ImapPreset[]
  devices: DeviceSummary[]
  oauthApps: OAuthAppStatus[]
  onOAuthAppUpdated(updated: OAuthAppStatus): void
  onAskChief?: (prompt: string) => void
  onClose(): void
  onCreated(source: InfoSource, token: string, results?: ImportResult): Promise<void>
}) {
  const t = useT()
  const lang = useLang()
  const hub = useHub()

  const providers: ProviderOption[] = platformMeta?.providers ?? []
  const hasMethodStep = providers.length > 1
  const steps: WizardStep[] = hasMethodStep ? ['method', 'connect', 'scope'] : ['connect', 'scope']

  const initialProvider = defaultProviderFor(kind)
  const [stepIdx, setStepIdx] = useState(0)
  const [provider, setProvider] = useState<SourceProvider>(initialProvider)
  const [account, setAccount] = useState('')
  const [cloudAnalysis, setCloudAnalysis] = useState(true)
  const [allowAll, setAllowAll] = useState(() => supportsAllMode(kind, initialProvider))
  const [targets, setTargets] = useState<MonitorTarget[]>([])

  // Connector-specific state
  const [clawbotClaim, setClawbotClaim] = useState<ClawbotConfirmedPayload | null>(null)
  const [oauthClaim, setOAuthClaim] = useState<OAuthCompletedPayload | null>(null)
  const [weflowDeviceId, setWeflowDeviceId] = useState(() => {
    const online = devices.find((d) => d.online) ?? devices[0]
    return online?.id ?? ''
  })
  const [weflowUrl, setWeflowUrl] = useState('http://127.0.0.1:5031')
  const [weflowToken, setWeflowToken] = useState('')

  const [feishuRegion, setFeishuRegion] = useState<'feishu' | 'lark'>('feishu')
  const [feishuAppId, setFeishuAppId] = useState('')
  const [feishuAppSecret, setFeishuAppSecret] = useState('')
  const [feishuUserToken, setFeishuUserToken] = useState('')

  const effectiveImapPresets = imapPresets.length > 0 ? imapPresets : FALLBACK_IMAP_PRESETS
  const [imapPresetId, setImapPresetId] = useState<ImapPreset['id']>('gmail')
  const [imapHost, setImapHost] = useState('imap.gmail.com')
  const [imapPort, setImapPort] = useState(993)
  const [imapTls, setImapTls] = useState(true)
  const [imapUser, setImapUser] = useState('')
  const [imapPass, setImapPass] = useState('')
  const [outlookNotice, setOutlookNotice] = useState(false)

  const [tgToken, setTgToken] = useState('')
  const [slackBotToken, setSlackBotToken] = useState('')
  const [slackAppToken, setSlackAppToken] = useState('')
  const [discordBotToken, setDiscordBotToken] = useState('')

  // File import state
  const [files, setFiles] = useState<QueuedFile[]>([])
  const [created, setCreated] = useState<{ source: InfoSource; token: string; done: string[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // Test & submission state
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    msg: string
    hint?: string
    errorCode?: string
    accountLabel?: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  const shellRef = useRef<HTMLDivElement>(null)
  const testBannerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    if (testResult) {
      const body = shellRef.current?.closest('.sheet-body')
      if (body) {
        body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
      } else {
        testBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    }
  }, [testResult])

  useEffect(() => {
    if (!weflowDeviceId && devices.length > 0) {
      const online = devices.find((d) => d.online) ?? devices[0]
      if (online) setWeflowDeviceId(online.id)
    }
  }, [devices, weflowDeviceId])

  const safeStepIdx = Math.min(stepIdx, steps.length - 1)
  const currentStep = steps[safeStepIdx]

  useEffect(() => {
    const body = shellRef.current?.closest('.sheet-body')
    if (body) body.scrollTop = 0
  }, [safeStepIdx])

  const selectProvider = (nextProv: SourceProvider) => {
    if (nextProv === provider) return
    setProvider(nextProv)
    setTargets([])
    setFiles([])
    setCreated(null)
    setClawbotClaim(null)
    setOAuthClaim(null)
    setTestResult(null)
    setOutlookNotice(false)
    setError('')
    setAllowAll(supportsAllMode(kind, nextProv))
  }

  const applyImapPreset = (preset: ImapPreset) => {
    setImapPresetId(preset.id)
    if (preset.host) setImapHost(preset.host)
    setImapPort(preset.port)
    setImapTls(preset.tls)
    setTestResult(null)
  }

  const clearTest = () => {
    setTestResult(null)
    setError('')
  }

  const isDynamicBot = provider === 'wechat_clawbot' || provider === 'telegram_bot'
  const isMail = isMailSource(kind, provider)
  const isBridge = isBridgeSource(kind, provider)
  const canAllowAll = supportsAllMode(kind, provider)
  const Icon = KIND_ICONS[kind] ?? MessageCircle
  const platformTitle = platformMeta
    ? (lang === 'zh' ? platformMeta.labelZh : platformMeta.labelEn)
    : t('sources.kind.' + kind)

  const buildConnectorPayload = (): {
    placement: SourcePlacement
    connectionMode: CreateSourceInput['connectionMode']
    deviceId?: string
    connectorConfig: Record<string, unknown>
    connectorSecret?: Record<string, unknown>
  } => {
    switch (provider) {
      case 'gmail_oauth':
      case 'outlook_oauth':
      case 'feishu_oauth':
      case 'slack_oauth':
      case 'discord_oauth':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: oauthClaim?.suggestedConfig ?? (provider === 'feishu_oauth' ? { region: feishuRegion } : {}),
          connectorSecret: oauthClaim?.claimToken ? { oauthClaimToken: oauthClaim.claimToken } : undefined,
        }
      case 'wechat_clawbot':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: {},
          connectorSecret: clawbotClaim?.claimToken ? { clawbotClaimToken: clawbotClaim.claimToken } : undefined,
        }
      case 'wechat_weflow':
        return {
          placement: 'local_device',
          connectionMode: 'local_device',
          deviceId: weflowDeviceId || undefined,
          connectorConfig: { baseUrl: weflowUrl.trim() || 'http://127.0.0.1:5031' },
          connectorSecret: weflowToken.trim() ? { apiToken: weflowToken.trim() } : undefined,
        }
      case 'feishu_app':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: { region: feishuRegion, appId: feishuAppId.trim() },
          connectorSecret: {
            ...(feishuAppSecret.trim() ? { appSecret: feishuAppSecret.trim() } : {}),
            ...(feishuUserToken.trim() ? { userAccessToken: feishuUserToken.trim() } : {}),
          },
        }
      case 'imap':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: {
            preset: imapPresetId,
            host: imapHost.trim(),
            port: Number(imapPort) || 993,
            tls: imapTls,
            username: imapUser.trim(),
            authMode: 'password',
          },
          connectorSecret: imapPass.trim() ? { password: imapPass.trim() } : undefined,
        }
      case 'telegram_bot':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: {},
          connectorSecret: tgToken.trim() ? { botToken: tgToken.trim() } : undefined,
        }
      case 'slack_socket':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: {},
          connectorSecret: {
            ...(slackBotToken.trim() ? { botToken: slackBotToken.trim() } : {}),
            ...(slackAppToken.trim() ? { appToken: slackAppToken.trim() } : {}),
          },
        }
      case 'discord_bot':
        return {
          placement: 'cloud',
          connectionMode: 'cloud',
          connectorConfig: {},
          connectorSecret: discordBotToken.trim() ? { botToken: discordBotToken.trim() } : undefined,
        }
      case 'external_bridge':
        return {
          placement: 'bridge',
          connectionMode: 'bridge',
          connectorConfig: {},
        }
      default:
        return {
          placement: 'manual',
          connectionMode: 'file',
          connectorConfig: {},
        }
    }
  }

  const runTestAndDiscover = async (advanceOnSuccess = false): Promise<boolean> => {
    setTesting(true)
    setTestResult(null)
    setError('')
    try {
      const payload = buildConnectorPayload()
      const res = await sourcesApi.testConnector({
        provider,
        deviceId: payload.deviceId,
        config: payload.connectorConfig,
        secret: payload.connectorSecret,
      })
      if (!alive.current || getHub() !== hub) return false
      if (!res.ok) {
        const hintKey = diagnoseConnectorError({
          provider,
          imapPresetId,
          errorCode: res.errorCode,
          detail: res.detail,
        })
        setTestResult({
          ok: false,
          errorCode: res.errorCode,
          msg: t('sources.testFailed', {
            code: res.errorCode || 'E_CONNECTOR_UNAVAILABLE',
            detail: res.detail || '',
          }),
          ...(hintKey ? { hint: t(hintKey) } : {}),
        })
        return false
      }
      if (res.subjects.length > 0) {
        setTargets((cur) => {
          const next = mergeTargets(cur, res.subjects, !isMail)
          if (isMail && !next.some((x) => x.enabled)) {
            return next.map((x, idx) => ({
              ...x,
              enabled: isInboxSubject(x) || (idx === 0 && !next.some(isInboxSubject)),
            }))
          }
          return next
        })
        setTestResult({
          ok: true,
          accountLabel: res.accountLabel,
          msg: t('sources.testSuccess', {
            account: res.accountLabel || platformTitle,
            count: res.subjects.length,
          }),
        })
      } else {
        setTestResult({
          ok: true,
          accountLabel: res.accountLabel,
          msg: t('sources.testSuccessNoSubjects', {
            account: res.accountLabel || platformTitle,
          }),
        })
      }
      if (advanceOnSuccess) {
        setStepIdx((i) => Math.min(steps.length - 1, i + 1))
      }
      return true
    } catch (e) {
      if (!alive.current) return false
      const code = errorCode(e)
      const hintKey = diagnoseConnectorError({ provider, imapPresetId, errorCode: code })
      setTestResult({
        ok: false,
        errorCode: code,
        msg: t('sources.testFailed', { code, detail: '' }),
        ...(hintKey ? { hint: t(hintKey) } : {}),
      })
      return false
    } finally {
      if (alive.current) setTesting(false)
    }
  }

  const addFiles = async (list: FileList | null) => {
    if (!list?.length || busy) return
    setBusy(true)
    setError('')
    try {
      for (const f of Array.from(list)) {
        if (f.size > 1500000) {
          setError('E_EXPORT_SIZE_LIMIT')
          continue
        }
        const raw = await f.text()
        const lower = f.name.toLowerCase()
        if (lower.endsWith('.json')) {
          let data: unknown
          try {
            data = JSON.parse(raw)
          } catch {
            throw new Error('E_EXPORT_JSON')
          }
          const isChatLab = Boolean(data && typeof data === 'object' && 'chatlab' in data && 'meta' in data)
          if (isChatLab) {
            const preview = await sourcesApi.preview(chatMetadata(data))
            if (!alive.current || getHub() !== hub) return
            setFiles((cur) => [...cur, { name: f.name, format: 'chatlab', data, subjects: preview.subjects }])
            setTargets((cur) => mergeTargets(cur, preview.subjects, true))
          } else {
            const events = Array.isArray(data)
              ? data
              : (data && typeof data === 'object' && Array.isArray((data as { events?: unknown }).events)
                  ? (data as { events: unknown[] }).events
                  : null)
            if (!events || events.length === 0) throw new Error('E_VALIDATION')
            const subjects = extractNormalizedSubjects(events)
            const fallbackSubj = subjectForTextDocument(kind, f.name.replace(/\.json$/i, ''), f.name)
            const resolvedSubjects = subjects.length > 0 ? subjects : [fallbackSubj]
            const normalizedEvents = events.map((ev) =>
              ev && typeof ev === 'object' && !('subject' in ev)
                ? { ...(ev as Record<string, unknown>), subject: fallbackSubj }
                : ev,
            )
            setFiles((cur) => [...cur, { name: f.name, format: 'normalized', data: normalizedEvents, subjects: resolvedSubjects }])
            setTargets((cur) => mergeTargets(cur, resolvedSubjects, true))
          }
        } else {
          if (!raw.trim()) continue
          const title = extractDocumentTitle(raw, f.name)
          const subject = subjectForTextDocument(kind, title, f.name)
          setFiles((cur) => [...cur, { name: f.name, format: 'text', data: null, rawText: raw, title, subjects: [subject] }])
          setTargets((cur) => mergeTargets(cur, [subject], true))
        }
      }
    } catch (e) {
      if (alive.current && getHub() === hub) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const label = () => {
    const base =
      provider === 'wechat_clawbot'
        ? '微信'
        : provider === 'wechat_weflow'
          ? '微信 (WeFlow)'
          : provider === 'gmail_oauth'
            ? 'Gmail'
            : provider === 'outlook_oauth'
              ? 'Outlook'
              : t('sources.kind.' + kind)
    if (account.trim()) return account.trim()
    if (oauthClaim?.accountLabel) return `${base} · ${oauthClaim.accountLabel}`
    if (testResult?.accountLabel) return `${base} · ${testResult.accountLabel}`
    const count = sources.filter((s) => s.kind === kind).length
    return count ? `${base} ${count + 1}` : base
  }

  const supportsTest =
    provider === 'wechat_weflow' ||
    provider === 'feishu_app' ||
    provider === 'imap' ||
    provider === 'telegram_bot' ||
    provider === 'slack_socket' ||
    provider === 'discord_bot'

  const connectReady = (() => {
    if (OAUTH_SOURCE_PROVIDERS.has(provider)) return Boolean(oauthClaim?.claimToken)
    if (provider === 'wechat_clawbot') return Boolean(clawbotClaim?.claimToken)
    if (provider === 'wechat_weflow') return Boolean(weflowDeviceId)
    if (provider === 'feishu_app') return Boolean((feishuAppId.trim() && feishuAppSecret.trim()) || feishuUserToken.trim())
    if (provider === 'imap') return Boolean(imapHost.trim() && imapUser.trim() && imapPass.trim())
    if (provider === 'telegram_bot') return Boolean(tgToken.trim())
    if (provider === 'slack_socket') return Boolean(slackBotToken.trim())
    if (provider === 'discord_bot') return Boolean(discordBotToken.trim())
    if (provider === 'file_import') return files.length > 0
    return true
  })()

  const connectBlockHint = (() => {
    if (connectReady) return ''
    if (OAUTH_SOURCE_PROVIDERS.has(provider)) return t('sources.wizard.hint.oauth')
    if (provider === 'wechat_clawbot') return t('sources.wizard.hint.clawbot')
    if (provider === 'wechat_weflow') return t('sources.wizard.hint.weflow')
    if (provider === 'file_import') return t('sources.wizard.hint.files')
    return t('sources.wizard.hint.credentials')
  })()

  const hasEnabledTargets = targets.some((v) => v.enabled)
  const needsExplicitTarget = !(canAllowAll && allowAll)
  const canSubmit = !busy && connectReady && (!needsExplicitTarget || hasEnabledTargets)

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError('')
    try {
      const conn = buildConnectorPayload()
      const monitoring: CreateSourceInput['monitoring'] =
        canAllowAll && allowAll
          ? { mode: 'all', targets }
          : { mode: 'selected', targets }

      let current = created
      if (!current) {
        const res = await sourcesApi.create({
          kind,
          name: label(),
          retentionDays: 30,
          staleAfterMinutes: conn.placement === 'cloud' ? 60 : 120,
          cloudAnalysis,
          connectionMode: conn.connectionMode,
          placement: conn.placement,
          provider,
          ...(conn.deviceId ? { deviceId: conn.deviceId } : {}),
          connectorConfig: conn.connectorConfig,
          ...(conn.connectorSecret ? { connectorSecret: conn.connectorSecret } : {}),
          monitoring,
        })
        if (!alive.current || getHub() !== hub) return
        current = { ...res, done: [] }
        setCreated(current)
      }

      let importedResult: ImportResult | undefined
      if (provider === 'file_import' && files.length > 0) {
        const total = { accepted: 0, duplicates: 0, filtered: 0 }
        const done = [...current.done]
        for (const f of files) {
          if (done.includes(f.name)) continue
          const rawInput =
            f.format === 'chatlab'
              ? { format: 'chatlab', data: f.data }
              : f.format === 'normalized'
                ? { format: 'normalized', events: f.data }
                : buildTextImportPayload({
                    raw: f.rawText ?? '',
                    sourceKind: kind,
                    subject: f.subjects[0]!,
                    title: f.title,
                  })
          const scoped = scopeImport(rawInput, targets, monitoring.mode)
          if (scoped.input) {
            const r = await sourcesApi.import(current.source.id, scoped.input)
            total.accepted += r.accepted
            total.duplicates += r.duplicates
            total.filtered += r.filtered ?? 0
          }
          total.filtered += scoped.filtered
          done.push(f.name)
          setCreated({ ...current, done: [...done] })
        }
        importedResult = total
      }

      if (!alive.current || getHub() !== hub) return
      await onCreated(current.source, current.token, importedResult)
    } catch (e) {
      if (alive.current && getHub() === hub) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const nextStep = steps[safeStepIdx + 1]
  const canAdvance = currentStep === 'method' ? true : currentStep === 'connect' ? connectReady && !busy && !testing : false

  const activeOAuthProvider: OAuthProviderId | null =
    provider === 'gmail_oauth'
      ? 'google'
      : provider === 'outlook_oauth'
        ? 'microsoft'
        : provider === 'slack_oauth'
          ? 'slack'
          : provider === 'discord_oauth'
            ? 'discord'
            : provider === 'feishu_oauth'
              ? (feishuRegion === 'lark' ? 'lark' : 'feishu')
              : null

  const connectHeading = activeOAuthProvider
    ? t('sources.simple.head.oauth')
    : provider === 'wechat_clawbot'
      ? t('sources.simple.head.clawbot')
      : provider === 'wechat_weflow'
        ? t('sources.simple.head.weflow')
        : provider === 'imap'
          ? t('sources.simple.head.imap')
          : provider === 'file_import'
            ? t('sources.simple.head.file')
            : provider === 'external_bridge'
              ? t('sources.simple.head.bridge')
              : t('sources.simple.head.token')

  const footerHint = (() => {
    if (currentStep === 'connect') {
      if (!connectReady) return connectBlockHint
      if (supportsTest && !testResult?.ok && targets.length === 0) {
        return t('sources.wizard.hint.testRecommended')
      }
      return ''
    }
    if (currentStep === 'scope' && needsExplicitTarget && !hasEnabledTargets) {
      return t('sources.wizard.hint.targets')
    }
    return ''
  })()

  const guideSteps = providerGuideSteps(provider, { imapPresetId, feishuRegion, lang })
  const canSkipFailedTest =
    Boolean(testResult && !testResult.ok) &&
    ((provider === 'wechat_weflow' && testResult?.errorCode === 'E_DEVICE_OFFLINE') ||
      (isMail && testResult?.errorCode !== 'E_CONNECTOR_AUTH'))

  const renderGuideSteps = (list: GuideStepSpec[]) => (
    <ol className="sources-mini-steps">
      {list.map((step) => (
        <li key={step.textKey}>
          <span>{t(step.textKey)}</span>
          {step.link && (
            <>
              {' '}
              <a
                className="sources-guide-link"
                href={step.link.url}
                target="_blank"
                rel="noreferrer"
              >
                {t(step.link.labelKey)} <ExternalLink size={12} aria-hidden />
              </a>
            </>
          )}
        </li>
      ))}
    </ol>
  )

  const handleNext = () => {
    setError('')
    if (currentStep === 'connect' && supportsTest && !testResult?.ok) {
      void runTestAndDiscover(true)
      return
    }
    setStepIdx((i) => Math.min(steps.length - 1, i + 1))
  }

  return (
    <Overlay
      open
      wide
      onClose={busy ? () => {} : onClose}
      title={
        <span className="sources-wizard-title">
          <span className="sources-wizard-title-icon">
            <Icon size={17} />
          </span>
          <span>{t('sources.wizard.title', { name: platformTitle })}</span>
        </span>
      }
    >
      <div className="sources-wizard-shell" ref={shellRef}>
        {/* Horizontal Stepper */}
        <ol className="sources-wizard-stepper" aria-label={t('sources.wizard.title', { name: platformTitle })}>
          {steps.map((s, idx) => {
            const done = idx < safeStepIdx
            const active = idx === safeStepIdx
            const clickable = done && !busy
            return (
              <li
                key={s}
                className={cx(
                  'sources-wizard-step',
                  active && 'is-active',
                  done && 'is-done',
                )}
              >
                <button
                  type="button"
                  className="sources-wizard-step-btn"
                  disabled={!clickable}
                  aria-current={active ? 'step' : undefined}
                  onClick={() => {
                    if (clickable) {
                      setError('')
                      setStepIdx(idx)
                    }
                  }}
                >
                  <span className="sources-wizard-step-num">
                    {done ? <Check size={13} strokeWidth={2.6} /> : idx + 1}
                  </span>
                  <span className="sources-wizard-step-label">
                    {t('sources.wizard.step.' + s)}
                  </span>
                </button>
                {idx < steps.length - 1 && (
                  <span className={cx('sources-wizard-connector', done && 'is-done')} aria-hidden />
                )}
              </li>
            )
          })}
        </ol>

        {error && (
          <div className="sources-error" role="alert">
            {t('sources.error', { code: error })}
          </div>
        )}

        {/* Step Body */}
        <div className="sources-wizard-body">
          {/* STEP: METHOD */}
          {currentStep === 'method' && (
            <div className="sources-wizard-pane">
              <div className="sources-wizard-step-head">
                <h4>{t('sources.wizard.methodTitle')}</h4>
              </div>

              <div className="sources-wizard-method-list">
                {providers.map((opt) => {
                  const selected = provider === opt.id
                  const copy = simpleMethodCopy(t, lang, kind, opt)
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={cx('sources-mode-card sources-wizard-method-card', selected && 'active')}
                      aria-pressed={selected}
                      onClick={() => selectProvider(opt.id as SourceProvider)}
                    >
                      <div className="sources-mode-card-head">
                        <div className="sources-wizard-method-title">
                          <span className={cx('sources-wizard-radio', selected && 'is-checked')} aria-hidden />
                          <span className="sources-wizard-method-name">
                            <strong>{copy.title}</strong>
                            {opt.recommended && (
                              <span className="sources-pill is-cloud">{t('sources.wizard.recommended')}</span>
                            )}
                          </span>
                        </div>
                      </div>
                      <span className="sources-wizard-method-summary">{copy.desc}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* STEP: CONNECT */}
          {currentStep === 'connect' && (
            <div className="sources-wizard-pane">
              <div className="sources-wizard-step-head">
                <h4>{connectHeading}</h4>
              </div>

              {/* OAuth2 Popup Sign-In */}
              {activeOAuthProvider && (() => {
                const appStatus = oauthApps.find((a) => a.provider === activeOAuthProvider)
                return (
                  <div className="sources-provider-panel">
                    {provider === 'feishu_oauth' && (
                      <div className="sources-field">
                        <span>{t('sources.feishu.region')}</span>
                        <SelectField
                          value={feishuRegion}
                          ariaLabel={t('sources.feishu.region')}
                          sheetTitle={t('sources.feishu.region')}
                          options={[
                            { value: 'feishu', label: t('sources.feishu.regionCn') },
                            { value: 'lark', label: t('sources.feishu.regionGlobal') },
                          ]}
                          onChange={(v) => {
                            setFeishuRegion(v as 'feishu' | 'lark')
                            setOAuthClaim(null)
                          }}
                        />
                      </div>
                    )}
                    <OAuthConnectCard
                      provider={activeOAuthProvider}
                      appStatus={appStatus}
                      onAppUpdated={onOAuthAppUpdated}
                      onBackToMethods={hasMethodStep ? () => setStepIdx(0) : undefined}
                      onCompleted={(payload) => {
                        setOAuthClaim(payload)
                        if (payload.subjects.length > 0) {
                          const isMail = provider === 'gmail_oauth' || provider === 'outlook_oauth'
                          setTargets((cur) => {
                            const merged = mergeTargets(cur, payload.subjects, !isMail)
                            if (isMail && !merged.some((x) => x.enabled)) {
                              return merged.map((x, idx) => ({
                                ...x,
                                enabled:
                                  x.id === 'gmail:label:INBOX' ||
                                  x.label.toUpperCase() === 'INBOX' ||
                                  (idx === 0 && !merged.some((y) => y.label.toUpperCase() === 'INBOX')),
                              }))
                            }
                            return merged
                          })
                        }
                      }}
                    />
                    {oauthClaim?.claimToken && (
                      <div className="sources-wizard-ready-banner" role="status">
                        <CheckCircle2 size={16} />
                        <span>{t('sources.wizard.authReady')}</span>
                      </div>
                    )}
                    {hasMethodStep && !oauthClaim?.claimToken && (
                      <button
                        type="button"
                        className="sources-link-btn"
                        onClick={() => setStepIdx(0)}
                      >
                        <ArrowLeft size={13} /> {t('sources.wizard.switchMethod')}
                      </button>
                    )}
                  </div>
                )
              })()}

              {/* WeChat ClawBot QR */}
              {provider === 'wechat_clawbot' && (
                <div className="sources-provider-panel">
                  <ClawbotQrCard
                    onConfirmed={(payload) => {
                      setClawbotClaim(payload)
                      if (payload.suggestedTarget) {
                        setTargets((cur) => mergeTargets(cur, [payload.suggestedTarget!], true))
                      }
                    }}
                  />
                  {clawbotClaim?.claimToken && (
                    <div className="sources-wizard-ready-banner" role="status">
                      <CheckCircle2 size={16} />
                      <span>{t('sources.wizard.authReady')}</span>
                    </div>
                  )}
                </div>
              )}

              {/* WeChat WeFlow Local Sync */}
              {provider === 'wechat_weflow' && (
                <div className="sources-provider-panel">
                  {renderGuideSteps(guideSteps)}

                  <div className="sources-field">
                    <span>{t('sources.weflow.deviceLabel')}</span>
                    {devices.length === 0 ? (
                      <p className="sources-warn-note">{t('sources.weflow.noDevice')}</p>
                    ) : (
                      <SelectField
                        value={weflowDeviceId}
                        ariaLabel={t('sources.weflow.deviceLabel')}
                        sheetTitle={t('sources.weflow.deviceLabel')}
                        options={devices.map((d) => ({
                          value: d.id,
                          label: d.name,
                          meta: t(d.online ? 'sources.weflow.deviceOnline' : 'sources.weflow.deviceOffline'),
                        }))}
                        onChange={(v) => {
                          setWeflowDeviceId(v)
                          clearTest()
                        }}
                      />
                    )}
                  </div>

                  <p className="sources-calm-note">{t('sources.simple.weflow.offlineTip')}</p>
                  <p className="sources-calm-note">{t('sources.custom.weflowCompliance')}</p>
                  <div className="sources-custom-callout-actions">
                    <a
                      className="sources-guide-link"
                      href={customSourcesDocUrl(lang, 'weflow')}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <BookOpen size={13} aria-hidden />
                      <span>{t('sources.custom.weflowDocsBtn')}</span>
                      <ExternalLink size={12} aria-hidden />
                    </a>
                    {onAskChief && (
                      <Button
                        variant="ghost"
                        icon={AiMark}
                        onClick={() => {
                          onClose()
                          onAskChief(t('sources.custom.askChiefWeflow'))
                        }}
                      >
                        {t('sources.custom.askChiefWeflowBtn')}
                      </Button>
                    )}
                  </div>

                  <details className="sources-collapse">
                    <summary>{t('sources.simple.advanced')}</summary>
                    <div className="sources-collapse-body">
                      <div className="sources-form-row">
                        <label className="sources-field">
                          {t('sources.weflow.urlLabel')}
                          <input
                            className="input"
                            value={weflowUrl}
                            onChange={(e) => {
                              setWeflowUrl(e.target.value)
                              clearTest()
                            }}
                            placeholder="http://127.0.0.1:5031"
                          />
                        </label>
                        <label className="sources-field">
                          {t('sources.weflow.tokenLabel')}
                          <input
                            className="input"
                            type="password"
                            value={weflowToken}
                            onChange={(e) => {
                              setWeflowToken(e.target.value)
                              clearTest()
                            }}
                            placeholder="Bearer token"
                          />
                        </label>
                      </div>
                      <p className="sources-license-note">
                        <ShieldAlert size={13} /> {t('sources.weflow')}
                      </p>
                      <code className="sources-cmd">{t('sources.weflow.cliFallbackCmd')}</code>
                    </div>
                  </details>
                </div>
              )}

              {/* Feishu App */}
              {provider === 'feishu_app' && (
                <div className="sources-provider-panel">
                  <div className="sources-field">
                    <span>{t('sources.feishu.region')}</span>
                    <SelectField
                      value={feishuRegion}
                      ariaLabel={t('sources.feishu.region')}
                      sheetTitle={t('sources.feishu.region')}
                      options={[
                        { value: 'feishu', label: t('sources.feishu.regionCn') },
                        { value: 'lark', label: t('sources.feishu.regionGlobal') },
                      ]}
                      onChange={(v) => {
                        setFeishuRegion(v as 'feishu' | 'lark')
                        clearTest()
                      }}
                    />
                  </div>
                  {renderGuideSteps(guideSteps)}
                  <div className="sources-form-row">
                    <label className="sources-field">
                      {t('sources.feishu.appId')}
                      <input
                        className="input"
                        value={feishuAppId}
                        onChange={(e) => {
                          setFeishuAppId(e.target.value)
                          clearTest()
                        }}
                        placeholder="cli_a1b2c3..."
                      />
                    </label>
                    <label className="sources-field">
                      {t('sources.feishu.appSecret')}
                      <input
                        className="input"
                        type="password"
                        value={feishuAppSecret}
                        onChange={(e) => {
                          setFeishuAppSecret(e.target.value)
                          clearTest()
                        }}
                        placeholder="••••••••"
                      />
                    </label>
                  </div>
                  <details className="sources-collapse">
                    <summary>{t('sources.simple.advanced')}</summary>
                    <div className="sources-collapse-body">
                      <label className="sources-field">
                        {t('sources.feishu.userToken')}
                        <input
                          className="input"
                          type="password"
                          value={feishuUserToken}
                          onChange={(e) => {
                            setFeishuUserToken(e.target.value)
                            clearTest()
                          }}
                          placeholder="u-..."
                        />
                      </label>
                      <p className="sources-calm-note">{t('sources.feishu.guide')}</p>
                    </div>
                  </details>
                </div>
              )}

              {/* IMAP */}
              {provider === 'imap' && (
                <div className="sources-provider-panel">
                  <div className="sources-preset-strip" role="group" aria-label={t('sources.imap.preset')}>
                    {effectiveImapPresets.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={cx('sources-preset-btn', imapPresetId === p.id && 'active')}
                        onClick={() => applyImapPreset(p)}
                      >
                        {lang === 'zh' ? p.labelZh : p.labelEn}
                      </button>
                    ))}
                  </div>
                  {renderGuideSteps(guideSteps)}
                  {imapPresetId === 'gmail' && (
                    <p className="sources-calm-note">{t('sources.simple.imap.gmail.networkNote')}</p>
                  )}
                  <div className="sources-form-row">
                    <label className="sources-field">
                      {t('sources.imap.username')}
                      <input
                        className="input"
                        type="email"
                        value={imapUser}
                        onChange={(e) => {
                          const nextEmail = e.target.value
                          setImapUser(nextEmail)
                          clearTest()
                          const detected = detectImapPresetFromEmail(nextEmail)
                          setOutlookNotice(Boolean(detected.outlookNotice))
                          if (detected.presetId && imapPresetId !== 'custom' && detected.presetId !== imapPresetId) {
                            const match = effectiveImapPresets.find((p) => p.id === detected.presetId)
                            if (match) applyImapPreset(match)
                          }
                        }}
                        placeholder={
                          imapPresetId === 'gmail'
                            ? 'you@gmail.com'
                            : imapPresetId === 'qq'
                              ? 'you@qq.com'
                              : imapPresetId === 'netease163'
                                ? 'you@163.com'
                                : imapPresetId === 'icloud'
                                  ? 'you@icloud.com'
                                  : 'you@example.com'
                        }
                      />
                    </label>
                    <label className="sources-field">
                      {t('sources.imap.password')}
                      <input
                        className="input"
                        type="password"
                        value={imapPass}
                        onChange={(e) => {
                          setImapPass(e.target.value)
                          clearTest()
                        }}
                        placeholder={
                          imapPresetId === 'icloud'
                            ? 'xxxx-xxxx-xxxx-xxxx'
                            : imapPresetId === 'custom'
                              ? '••••••••'
                              : 'xxxx xxxx xxxx xxxx'
                        }
                      />
                    </label>
                  </div>
                  {outlookNotice && (
                    <p className="sources-warn-note">{t('sources.simple.imap.outlookNotice')}</p>
                  )}
                  {imapPresetId === 'custom' && (
                    <>
                      <div className="sources-form-row">
                        <label className="sources-field">
                          {t('sources.imap.host')}
                          <input
                            className="input"
                            value={imapHost}
                            onChange={(e) => {
                              setImapHost(e.target.value)
                              clearTest()
                            }}
                            placeholder="imap.example.com"
                          />
                        </label>
                        <label className="sources-field">
                          {t('sources.imap.port')}
                          <input
                            className="input"
                            type="number"
                            value={imapPort}
                            onChange={(e) => {
                              setImapPort(Number(e.target.value))
                              clearTest()
                            }}
                          />
                        </label>
                      </div>
                      <label className="sources-checkbox-row">
                        <input
                          type="checkbox"
                          checked={imapTls}
                          onChange={(e) => {
                            setImapTls(e.target.checked)
                            clearTest()
                          }}
                        />
                        <span>{t('sources.imap.tls')}</span>
                      </label>
                    </>
                  )}
                  <p className="sources-calm-note">{t('sources.simple.safeReadonly')}</p>
                </div>
              )}

              {/* Telegram Bot */}
              {provider === 'telegram_bot' && (
                <div className="sources-provider-panel">
                  {renderGuideSteps(guideSteps)}
                  <label className="sources-field">
                    {t('sources.telegram.botToken')}
                    <input
                      className="input"
                      type="password"
                      value={tgToken}
                      onChange={(e) => {
                        setTgToken(e.target.value)
                        clearTest()
                      }}
                      placeholder="123456789:AAH..."
                    />
                  </label>
                  <details className="sources-collapse">
                    <summary>{t('sources.simple.tg.groupTip')}</summary>
                    <p className="sources-calm-note">{t('sources.simple.tg.groupAnswer')}</p>
                  </details>
                </div>
              )}

              {/* Slack Socket */}
              {provider === 'slack_socket' && (
                <div className="sources-provider-panel">
                  {renderGuideSteps(guideSteps)}
                  <label className="sources-field">
                    {t('sources.slack.botToken')}
                    <input
                      className="input"
                      type="password"
                      value={slackBotToken}
                      onChange={(e) => {
                        setSlackBotToken(e.target.value)
                        clearTest()
                      }}
                      placeholder="xoxb-..."
                    />
                  </label>
                  <details className="sources-collapse">
                    <summary>{t('sources.simple.advanced')}</summary>
                    <div className="sources-collapse-body">
                      <label className="sources-field">
                        {t('sources.slack.appToken')}
                        <input
                          className="input"
                          type="password"
                          value={slackAppToken}
                          onChange={(e) => {
                            setSlackAppToken(e.target.value)
                            clearTest()
                          }}
                          placeholder="xapp-1-..."
                        />
                      </label>
                      <p className="sources-calm-note">{t('sources.slack.guide')}</p>
                    </div>
                  </details>
                </div>
              )}

              {/* Discord Bot */}
              {provider === 'discord_bot' && (
                <div className="sources-provider-panel">
                  {renderGuideSteps(guideSteps)}
                  <label className="sources-field">
                    {t('sources.discord.botToken')}
                    <input
                      className="input"
                      type="password"
                      value={discordBotToken}
                      onChange={(e) => {
                        setDiscordBotToken(e.target.value)
                        clearTest()
                      }}
                      placeholder="MTI3..."
                    />
                  </label>
                </div>
              )}

              {/* File Import */}
              {provider === 'file_import' && (
                <div className="sources-file-discover">
                  <input
                    type="file"
                    hidden
                    multiple
                    ref={fileRef}
                    accept=".json,.md,.markdown,.txt"
                    onChange={(e) => {
                      void addFiles(e.target.files)
                      e.target.value = ''
                    }}
                  />
                  <Button
                    variant="secondary"
                    icon={FileUp}
                    disabled={busy}
                    onClick={() => fileRef.current?.click()}
                  >
                    {t('sources.chooseFiles')}
                  </Button>
                  <p className="sources-calm-note">{t('sources.wizard.connectFileSub')}</p>
                  {files.length > 0 && (
                    <>
                      <ul className="sources-file-list">
                        {files.map((f) => (
                          <li key={f.name}>{f.name}</li>
                        ))}
                      </ul>
                      <div className="sources-wizard-ready-banner" role="status">
                        <CheckCircle2 size={16} />
                        <span>
                          {t('sources.wizard.filesReady', {
                            files: files.length,
                            count: targets.length,
                          })}
                        </span>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* External Bridge */}
              {provider === 'external_bridge' && (
                <div className="sources-provider-panel">
                  <div className="sources-custom-callout is-compact">
                    <div className="sources-custom-callout-copy">
                      <strong>{t('sources.custom.calloutTitle')}</strong>
                      <p>{t('sources.custom.calloutBody')}</p>
                    </div>
                  </div>
                  {renderGuideSteps(guideSteps)}
                  <div className="sources-custom-callout-actions">
                    <a
                      className="sources-guide-link"
                      href={customSourcesDocUrl(lang)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <BookOpen size={13} aria-hidden />
                      <span>{t('sources.custom.docsBtn')}</span>
                      <ExternalLink size={12} aria-hidden />
                    </a>
                    {onAskChief && (
                      <Button
                        variant="secondary"
                        icon={AiMark}
                        onClick={() => {
                          onClose()
                          onAskChief(t('sources.custom.askChiefDefault'))
                        }}
                      >
                        {t('sources.custom.askChiefBtn')}
                      </Button>
                    )}
                  </div>
                  <details className="sources-collapse">
                    <summary>{t('sources.custom.examplesTitle')}</summary>
                    <ul className="sources-custom-examples">
                      <li>{t('sources.custom.ex.meeting')}</li>
                      <li>{t('sources.custom.ex.im')}</li>
                      <li>{t('sources.custom.ex.auto')}</li>
                      <li>{t('sources.custom.ex.weflow')}</li>
                    </ul>
                  </details>
                </div>
              )}

              {/* Test & Discover row */}
              {supportsTest && (
                <div className="sources-test-row">
                  <Button
                    variant="secondary"
                    icon={PlugZap}
                    disabled={testing || busy || !connectReady}
                    onClick={() => void runTestAndDiscover(false)}
                  >
                    {testing ? t('sources.simple.testingBtn') : t('sources.simple.testBtn')}
                  </Button>
                  <span className="sources-enc-note">
                    <Lock size={12} /> {t('sources.simple.encryptedShort')}
                  </span>
                </div>
              )}

              {testResult && (
                <div ref={testBannerRef} className={cx('sources-test-banner', testResult.ok ? 'is-ok' : 'is-err')} role="status">
                  {testResult.ok && <CheckCircle2 size={16} />}
                  <div className="sources-test-banner-copy">
                    <span>{testResult.msg}</span>
                    {testResult.hint && <small>{testResult.hint}</small>}
                    {canSkipFailedTest && (
                      <div>
                        <button
                          type="button"
                          className="sources-link-btn"
                          onClick={() => {
                            setError('')
                            setStepIdx((i) => Math.min(steps.length - 1, i + 1))
                          }}
                        >
                          {t('sources.simple.skipTestContinue')} →
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP: SCOPE & FINISH */}
          {currentStep === 'scope' && (
            <div className="sources-wizard-pane">
              <div className="sources-wizard-step-head">
                <h4>{t('sources.wizard.scopeTitle')}</h4>
                <p>
                  {isMail && allowAll
                    ? t('sources.simple.allowAllMailSub')
                    : isBridge && allowAll
                      ? t('sources.custom.allowAllSub')
                      : t('sources.wizard.scopeSub')}
                </p>
              </div>

              {canAllowAll && (
                <label className="sources-checkbox-row sources-analysis-opt">
                  <input
                    type="checkbox"
                    checked={allowAll}
                    onChange={(e) => setAllowAll(e.target.checked)}
                  />
                  <span>
                    <strong>
                      {t(
                        isMail
                          ? 'sources.simple.allowAllMail'
                          : isBridge
                            ? 'sources.custom.allowAll'
                            : 'sources.simple.allowAllDynamic',
                      )}
                    </strong>
                    {isMail && <small>{t('sources.simple.allowAllMailSub')}</small>}
                    {isBridge && <small>{t('sources.custom.allowAllSub')}</small>}
                  </span>
                </label>
              )}

              {isMail && allowAll ? (
                <div className="sources-hint-box">
                  {targets.length > 0
                    ? t('sources.simple.discoveredMailCount', { count: targets.length })
                    : t('sources.simple.allowAllMailActive')}
                </div>
              ) : isBridge && allowAll ? (
                <div className="sources-hint-box">{t('sources.custom.allowAllActive')}</div>
              ) : (
                <>
                  {targets.length === 0 && supportsTest && (
                    <div className="sources-empty-discovery">
                      <p className="sources-calm-note">{t('sources.simple.noTargetsYetHint')}</p>
                      <Button
                        variant="secondary"
                        icon={RefreshCw}
                        disabled={testing || busy || !connectReady}
                        onClick={() => void runTestAndDiscover(false)}
                      >
                        {testing ? t('sources.simple.testingBtn') : t('sources.simple.rediscover')}
                      </Button>
                    </div>
                  )}
                  <TargetEditor
                    value={targets}
                    onChange={setTargets}
                    manual={provider !== 'file_import'}
                    kind={kind}
                    provider={provider}
                    compact
                  />
                </>
              )}

              <p className="sources-calm-note">
                {isBridge ? t('sources.custom.lookbackNote') : t('sources.wizard.lookbackNote')}
              </p>

              <label className="sources-checkbox-row sources-analysis-opt">
                <input
                  type="checkbox"
                  checked={cloudAnalysis}
                  onChange={(e) => setCloudAnalysis(e.target.checked)}
                />
                <span>
                  <strong>{t('sources.simple.aiToggle')}</strong>
                </span>
              </label>

              <label className="sources-field">
                {t('sources.simple.nameLabel')}
                <input
                  className="input"
                  value={account}
                  maxLength={120}
                  onChange={(e) => setAccount(e.target.value)}
                  placeholder={label()}
                />
              </label>

              {created && <p className="sources-retry-note">{t('sources.createdRetryHint')}</p>}
            </div>
          )}
        </div>

        {/* Sticky Wizard Navigation Footer */}
        <div className="sources-wizard-footer">
          <div className="sources-wizard-footer-left">
            {safeStepIdx > 0 ? (
              <Button
                variant="ghost"
                icon={ArrowLeft}
                disabled={busy}
                onClick={() => {
                  setError('')
                  setStepIdx((i) => Math.max(0, i - 1))
                }}
              >
                {t('sources.wizard.back')}
              </Button>
            ) : (
              <Button variant="ghost" disabled={busy} onClick={onClose}>
                {t('common.cancel')}
              </Button>
            )}
          </div>

          <div className="sources-wizard-footer-right">
            {footerHint && (
              <span className="sources-wizard-hint">{footerHint}</span>
            )}
            {nextStep ? (
              <Button
                variant="primary"
                disabled={!canAdvance}
                onClick={handleNext}
              >
                {testing && currentStep === 'connect' ? t('sources.simple.testingAndNext') : t('sources.wizard.next')}
                <ArrowRight size={15} strokeWidth={2} aria-hidden />
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={!canSubmit}
                onClick={() => void submit()}
              >
                {created ? t('sources.retrySetup') : t('sources.simple.finishBtn')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Overlay>
  )
}
