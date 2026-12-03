/**
 * Information Sources Gallery + Guided Step-by-Step Setup Modal launcher.
 * Displays all supported information sources as clear cards; clicking any card
 * opens `SourceSetupModal` to guide the user step by step.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, BookOpen, CheckCircle2, Cloud, ExternalLink, Webhook } from 'lucide-react'
import { AiMark, Laptop, MessageCircle, Mic, X } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import {
  sourcesApi,
  type DeviceSummary,
  type ImapPreset,
  type ImportResult,
  type InfoSource,
  type PlatformCapability,
  type ProviderOption,
  type SourceKind,
  type SourceProvider,
} from '../../lib/api/sources'
import { Button, brandIcon, cx } from '../../ui'
import { SourceSetupModal } from './SourceSetupModal'
import { customSourcesDocUrl } from './sourceGuidance'

/** Each connected service shows its own mark (ui/brands.tsx); generic kinds (meeting, webhook) keep line icons. */
export const KIND_ICONS: Record<string, typeof MessageCircle> = {
  wechat: brandIcon('wechat'),
  feishu: brandIcon('feishu'),
  email: brandIcon('gmail'),
  outlook: brandIcon('microsoft'),
  telegram: brandIcon('telegram'),
  slack: brandIcon('slack'),
  discord: brandIcon('discord'),
  meeting: Mic,
  webhook: Webhook,
  dingtalk: brandIcon('dingtalk'),
  wecom: brandIcon('wecom'),
  qq: brandIcon('qq'),
  whatsapp: brandIcon('whatsapp'),
  imessage: brandIcon('imessage'),
}

const CLOUD_KINDS: SourceKind[] = ['email', 'feishu', 'wechat', 'slack', 'discord', 'telegram']
const GENERAL_KINDS: SourceKind[] = ['meeting', 'webhook']

export function defaultProviderFor(kind: SourceKind): SourceProvider {
  switch (kind) {
    case 'wechat': return 'wechat_clawbot'
    case 'feishu': return 'feishu_app'
    case 'email': return 'imap'
    case 'telegram': return 'telegram_bot'
    case 'slack': return 'slack_socket'
    case 'discord': return 'discord_bot'
    case 'meeting': return 'file_import'
    default: return 'external_bridge'
  }
}

/** Filter out callback-based OAuth providers defensively so even older servers never expose them in the setup wizard. */
function filterDirectProviders(list: ProviderOption[]): ProviderOption[] {
  return list.filter((p) => !p.oauthProvider && !p.id.endsWith('_oauth'))
}

/** Minimal offline/loading fallback so clicking a card before /providers resolves still opens all steps cleanly. */
const FALLBACK_PROVIDERS: Record<string, ProviderOption[]> = {
  email: [
    {
      id: 'imap',
      placement: 'cloud',
      connectionMode: 'cloud',
      recommended: true,
      labelZh: '邮箱应用专用密码 / 授权码（Gmail / QQ / 163 / iCloud / 自定义）',
      labelEn: 'IMAP App Password (Gmail / QQ / 163 / iCloud / Fastmail / Custom)',
      summaryZh: '无需配置开发者应用或回调地址：选择邮箱服务商并输入邮箱与应用专用密码 / 授权码，云端 24h 只读同步。',
      summaryEn: 'No developer app or callback URL: pick a mail preset, enter your email + App Password, and sync 24/7 read-only.',
      scopeNoteZh: '仅以只读模式（EXAMINE + BODY.PEEK）同步，绝不修改邮件未读状态。',
      scopeNoteEn: 'Strictly read-only (EXAMINE + BODY.PEEK); unread flags stay untouched.',
    },
  ],
  feishu: [
    {
      id: 'feishu_app',
      placement: 'cloud',
      connectionMode: 'cloud',
      recommended: true,
      labelZh: '飞书自建应用凭据（App ID + App Secret · 长连接实时推送）',
      labelEn: 'Feishu App Credentials (App ID + App Secret · WebSocket Live)',
      summaryZh: '填写 App ID 与 App Secret，通过官方 WebSocket 长连接秒级接收群聊消息（无需公网回调域名）。',
      summaryEn: 'Enter App ID and App Secret for real-time WebSocket push from bot groups (no callback URL needed).',
      scopeNoteZh: '支持国内飞书与国际 Lark 切换，开通机器人与群消息读取权限并拉入群聊即可。',
      scopeNoteEn: 'Supports Feishu (CN) and Lark (Global) once the bot has group-read permissions and joins target groups.',
    },
    {
      id: 'external_bridge',
      placement: 'bridge',
      connectionMode: 'bridge',
      labelZh: '外部桥接脚本 / Webhook',
      labelEn: 'External Bridge / Webhook',
      summaryZh: '使用来源令牌通过标准摄入接口推送事件。',
      summaryEn: 'Push normalized events via the standard ingest API with a source token.',
      scopeNoteZh: '适合已有自建飞书机器人的团队。',
      scopeNoteEn: 'For teams with an existing custom Feishu bridge.',
    },
  ],
  wechat: [
    {
      id: 'wechat_clawbot',
      placement: 'cloud',
      connectionMode: 'cloud',
      recommended: true,
      labelZh: '微信 ClawBot 官方扫码（云端 24h）',
      labelEn: 'WeChat ClawBot Official QR (Cloud 24/7)',
      summaryZh: '扫码绑定微信官方 ClawBot 通道，云端 24 小时接收你发给机器人或转发的消息与语音。',
      summaryEn: 'Scan QR in-app to connect the official ClawBot channel 24/7 in the cloud.',
      scopeNoteZh: '仅限与 ClawBot 的对话与主动转发消息；完整私聊/群聊请选择 WeFlow 本机同步。',
      scopeNoteEn: 'Official 1:1 bot and forwarded messages only; pair with WeFlow for full chat history.',
    },
    {
      id: 'wechat_weflow',
      placement: 'local_device',
      connectionMode: 'local_device',
      labelZh: 'WeFlow 本机同步（完整私聊 / 群聊）',
      labelEn: 'WeFlow Local Sync (Full DMs & Groups)',
      summaryZh: '通过本机运行的开源工具 WeFlow (127.0.0.1:5031) 实时同步所选联系人与群聊。',
      summaryEn: 'Connect to locally running WeFlow (127.0.0.1:5031) for full DM & group history.',
      scopeNoteZh: '仅在本机在线时同步，离线时不报错并在重新上线后自动补拉。',
      scopeNoteEn: 'Syncs while the paired desktop is online and catches up automatically after reconnect.',
    },
    {
      id: 'file_import',
      placement: 'manual',
      connectionMode: 'file',
      labelZh: 'ChatLab / JSON 导出文件手动导入',
      labelEn: 'ChatLab / JSON File Import',
      summaryZh: '上传 WeFlow 或其他工具导出的 ChatLab JSON 文件手动归档补录。',
      summaryEn: 'Upload ChatLab JSON exports on demand without running a background service.',
      scopeNoteZh: '适合按周或按月手动归档重要聊天记录。',
      scopeNoteEn: 'Best for periodic manual archives.',
    },
  ],
  slack: [
    {
      id: 'slack_socket',
      placement: 'cloud',
      connectionMode: 'cloud',
      recommended: true,
      labelZh: 'Slack Token / Socket Mode 实时模式',
      labelEn: 'Slack Token / Socket Mode Live',
      summaryZh: '填入 Bot Token (xoxb-) 或 User Token (xoxp-)；可选填 App Token (xapp-) 开启 Socket Mode 实时推送。',
      summaryEn: 'Paste a Bot Token (xoxb-) or User Token (xoxp-) and optional App Token (xapp-) for Socket Mode.',
      scopeNoteZh: '无需配置公网回调地址；不填 xapp- 也会每分钟自动增量同步。',
      scopeNoteEn: 'No public callback URL needed; polls automatically even without an xapp- token.',
    },
  ],
  discord: [
    {
      id: 'discord_bot',
      placement: 'cloud',
      connectionMode: 'cloud',
      recommended: true,
      labelZh: 'Discord Bot Token（云端 24h Gateway）',
      labelEn: 'Discord Bot Token (Cloud 24/7 Gateway)',
      summaryZh: '粘贴在 Discord Developer Portal 创建的 Bot Token（开启 Message Content Intent），自动发现服务器文字频道。',
      summaryEn: 'Paste your Discord Bot Token (with Message Content Intent enabled) for 24/7 Gateway sync.',
      scopeNoteZh: '仅支持官方机器人，无需配置回调地址。',
      scopeNoteEn: 'Official Discord bots only; no callback URL needed.',
    },
  ],
  telegram: [
    {
      id: 'telegram_bot',
      placement: 'cloud',
      connectionMode: 'cloud',
      recommended: true,
      labelZh: 'Telegram Bot（云端 24h）',
      labelEn: 'Telegram Bot (Cloud 24/7)',
      summaryZh: '粘贴 @BotFather 颁发的 Bot Token，云端 24h 长轮询接收群聊与转发消息。',
      summaryEn: 'Paste a Bot Token from @BotFather for 24/7 cloud long-polling.',
      scopeNoteZh: '无需公网 Webhook，拉进群聊或直接转发消息给机器人即可。',
      scopeNoteEn: 'Official Telegram Bot API long-polling; no public webhook needed.',
    },
  ],
  meeting: [
    {
      id: 'file_import',
      placement: 'manual',
      connectionMode: 'file',
      recommended: true,
      labelZh: '文件 / 文本导入',
      labelEn: 'File / Transcript Import',
      summaryZh: '直接上传 Markdown（.md）、纯文本（.txt）、标准 JSON 或 ChatLab 会议记录（长文自动分段）。',
      summaryEn: 'Upload Markdown (.md), plain text (.txt), normalized JSON, or ChatLab transcripts (auto-chunked).',
      scopeNoteZh: '按会议主题或项目分类管理。',
      scopeNoteEn: 'Organize by meeting or project target.',
    },
    {
      id: 'external_bridge',
      placement: 'bridge',
      connectionMode: 'bridge',
      labelZh: '外部桥接 / 自动推送',
      labelEn: 'External Bridge / Push',
      summaryZh: '从飞书妙记、Otter、Granola、Fireflies 或本机录音脚本推送会议纪要。',
      summaryEn: 'Push transcripts from Otter, Granola, Fireflies, or local scripts.',
      scopeNoteZh: '完成后将生成专用来源令牌。',
      scopeNoteEn: 'Issues a dedicated source bearer token upon completion.',
    },
  ],
  webhook: [
    {
      id: 'external_bridge',
      placement: 'bridge',
      connectionMode: 'bridge',
      recommended: true,
      labelZh: '标准接入接口（令牌推送）',
      labelEn: 'Standard Ingest API (Token Push)',
      summaryZh: '获取一次性来源令牌，适配 n8n/Zapier、钉钉、企微、WhatsApp、iMessage、QQ 等外部桥。',
      summaryEn: 'Issue a scoped token for n8n/Zapier or open-source bridges (WhatsApp, iMessage, DingTalk, WeCom, QQ).',
      scopeNoteZh: '令牌仅可向此信息源写入事件与心跳，不能读取文档或控制 Agent。',
      scopeNoteEn: 'Write-only token scoped strictly to this source.',
    },
  ],
}

export function SourceSetup({
  sources,
  onCancel,
  onAskChief,
  onCreated,
}: {
  sources: InfoSource[]
  onCancel?: () => void
  onAskChief?: (prompt: string) => void
  onCreated(source: InfoSource, token: string, results?: ImportResult): Promise<void>
}) {
  const t = useT()
  const lang = useLang()

  const [catalog, setCatalog] = useState<{
    platforms: PlatformCapability[]
    imapPresets: ImapPreset[]
  } | null>(null)
  const [devices, setDevices] = useState<DeviceSummary[]>([])
  const [activeKind, setActiveKind] = useState<SourceKind | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    void (async () => {
      try {
        const [prov, devs] = await Promise.all([
          sourcesApi.providers(),
          sourcesApi.devices().catch(() => ({ devices: [] })),
        ])
        if (!alive.current) return
        if (Array.isArray(prov?.platforms)) {
          setCatalog({
            platforms: prov.platforms,
            imapPresets: Array.isArray(prov.imapPresets) ? prov.imapPresets : [],
          })
        }
        setDevices(Array.isArray(devs?.devices) ? devs.devices : [])
      } catch {
        // Fallback smoothly using FALLBACK_PROVIDERS
      }
    })()
    return () => { alive.current = false }
  }, [])

  const resolvePlatformMeta = (kind: SourceKind): PlatformCapability | undefined => {
    const found = catalog?.platforms?.find((p) => p.kind === kind)
    const fallbackProviders = FALLBACK_PROVIDERS[kind]
    if (found) {
      const filtered = filterDirectProviders(found.providers)
      if (filtered.length > 0) return { ...found, providers: filtered }
    }
    if (!fallbackProviders) return undefined
    return {
      kind,
      category: kind === 'email' ? 'email' : kind === 'meeting' || kind === 'webhook' ? 'general' : 'global_im',
      support: kind === 'wechat' ? 'hybrid_dual' : kind === 'meeting' ? 'local_third_party' : 'direct_cloud',
      labelZh: t('sources.kind.' + kind),
      labelEn: t('sources.kind.' + kind),
      shortNoteZh: t('sources.guide.' + kind),
      shortNoteEn: t('sources.guide.' + kind),
      providers: fallbackProviders,
    }
  }

  const badgeForKind = (k: SourceKind): string => {
    switch (k) {
      case 'email': return t('sources.simple.badge.appPass')
      case 'feishu': return t('sources.simple.badge.appKey')
      case 'wechat': return t('sources.simple.badge.qrLocal')
      case 'slack': return t('sources.simple.badge.token')
      case 'discord':
      case 'telegram': return t('sources.simple.badge.bot')
      case 'meeting': return t('sources.simple.badge.import')
      default: return t('sources.simple.badge.custom')
    }
  }

  const renderCard = (k: SourceKind, isGeneral: boolean) => {
    const Icon = KIND_ICONS[k] || (isGeneral ? Webhook : MessageCircle)
    const meta = resolvePlatformMeta(k)
    const badge = badgeForKind(k)
    const pillClass = isGeneral
      ? 'is-bridge'
      : k === 'wechat'
        ? 'is-hybrid'
        : 'is-cloud'
    const connectedCount = sources.filter((s) => s.kind === k).length
    const title = meta
      ? (lang === 'zh' ? meta.labelZh : meta.labelEn)
      : t('sources.kind.' + k)
    const description = t('sources.simple.card.' + k)

    return (
      <button
        key={k}
        type="button"
        className="sources-catalog-card"
        onClick={() => setActiveKind(k)}
      >
        <div className="sources-catalog-card-top">
          <span className={cx('sources-catalog-icon', pillClass)} aria-hidden>
            <Icon size={20} strokeWidth={1.85} />
          </span>
          <div className="sources-catalog-badges">
            {connectedCount > 0 && (
              <span className="sources-pill is-connected">
                <CheckCircle2 size={11} />
                {t('sources.catalogConnectedCount', { n: connectedCount })}
              </span>
            )}
            <span className={cx('sources-pill', pillClass)}>{badge}</span>
          </div>
        </div>

        <div className="sources-catalog-card-body">
          <strong>{title}</strong>
          <p>{description}</p>
        </div>

        <div className="sources-catalog-card-foot">
          <span className="sources-catalog-cta">
            {t('sources.catalogConnect')}
            <ArrowRight size={14} strokeWidth={2} aria-hidden />
          </span>
        </div>
      </button>
    )
  }

  return (
    <div className="sources-catalog">
      <div className="sources-detail-header">
        <div>
          <h2>{t('sources.add')}</h2>
          <p>{t('sources.catalogIntro')}</p>
        </div>
        {onCancel && (
          <Button variant="ghost" icon={X} aria-label={t('common.close')} onClick={onCancel} />
        )}
      </div>

      <section className="sources-catalog-section">
        <div className="sources-category-label">
          <Cloud size={14} /> {t('sources.simple.catCommon')}
        </div>
        <div className="sources-catalog-grid">
          {CLOUD_KINDS.map((k) => renderCard(k, false))}
        </div>
      </section>

      <section className="sources-catalog-section">
        <div className="sources-category-label">
          <Laptop size={14} /> {t('sources.simple.catMore')}
        </div>
        <div className="sources-custom-callout">
          <div className="sources-custom-callout-copy">
            <strong>{t('sources.custom.calloutTitle')}</strong>
            <p>{t('sources.custom.calloutBody')}</p>
          </div>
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
                onClick={() => onAskChief(t('sources.custom.askChiefDefault'))}
              >
                {t('sources.custom.askChiefBtn')}
              </Button>
            )}
          </div>
        </div>
        <div className="sources-catalog-grid">
          {GENERAL_KINDS.map((k) => renderCard(k, true))}
        </div>
      </section>

      {activeKind && (
        <SourceSetupModal
          key={activeKind}
          kind={activeKind}
          sources={sources}
          platformMeta={resolvePlatformMeta(activeKind)}
          imapPresets={catalog?.imapPresets ?? []}
          devices={devices}
          onAskChief={onAskChief}
          onClose={() => setActiveKind(null)}
          onCreated={async (source, token, results) => {
            setActiveKind(null)
            await onCreated(source, token, results)
          }}
        />
      )}
    </div>
  )
}
