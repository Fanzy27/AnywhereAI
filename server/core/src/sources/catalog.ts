/**
 * Single source of truth for platform ingestion capabilities, dual-placement defaults, email IMAP presets,
 * and honest guidance for restricted / third-party platforms. Exposed to clients via GET /api/v1/sources/providers.
 */

export type PlatformCategory = 'domestic_im' | 'global_im' | 'email' | 'general'
export type DirectSupportLevel = 'direct_cloud' | 'hybrid_dual' | 'local_third_party' | 'limited_guidance'

export interface ImapPreset {
  id: 'gmail' | 'qq' | 'netease163' | 'icloud' | 'fastmail' | 'custom'
  labelZh: string
  labelEn: string
  host: string
  port: number
  tls: boolean
  defaultFolders: string[]
  hintZh: string
  hintEn: string
  authNoteZh: string
  authNoteEn: string
}

export const IMAP_PRESETS: readonly ImapPreset[] = [
  {
    id: 'gmail',
    labelZh: 'Gmail',
    labelEn: 'Gmail',
    host: 'imap.gmail.com',
    port: 993,
    tls: true,
    defaultFolders: ['INBOX'],
    hintZh: '需先在 Google 账号开启两步验证（https://myaccount.google.com/signinoptions/two-step-verification），再打开 https://myaccount.google.com/apppasswords 生成 16 位应用专用密码填入下方（可直接粘贴含空格的 16 位码，无需配置 Google Cloud 或回调地址）。',
    hintEn: 'Turn on 2-Step Verification first (https://myaccount.google.com/signinoptions/two-step-verification), then create a 16-character App Password at https://myaccount.google.com/apppasswords (spaces are stripped automatically; no Google Cloud or callback setup required).',
    authNoteZh: '使用 Google 16 位应用专用密码，云端 24h 只读同步。',
    authNoteEn: 'Uses a 16-char Google App Password for 24/7 read-only cloud sync.',
  },
  {
    id: 'qq',
    labelZh: 'QQ 邮箱',
    labelEn: 'QQ Mail',
    host: 'imap.qq.com',
    port: 993,
    tls: true,
    defaultFolders: ['INBOX'],
    hintZh: '登录 QQ 邮箱网页版（https://mail.qq.com）→ 设置 → 账号 → POP3/IMAP/SMTP 服务 中开启 IMAP/SMTP 服务，并按提示生成 16 位授权码（非 QQ 登录密码；@foxmail.com 别名也可直接用）。',
    hintEn: 'Sign in at https://mail.qq.com → Settings → Account → enable IMAP/SMTP and paste the 16-char authorization code (not your QQ password; @foxmail.com aliases work too).',
    authNoteZh: '使用 QQ 邮箱 IMAP 授权码。',
    authNoteEn: 'Uses QQ Mail IMAP authorization code.',
  },
  {
    id: 'netease163',
    labelZh: '网易 163 邮箱',
    labelEn: 'NetEase 163 Mail',
    host: 'imap.163.com',
    port: 993,
    tls: true,
    defaultFolders: ['INBOX'],
    hintZh: '登录 163 邮箱网页版（https://mail.163.com）→ 设置 → POP3/SMTP/IMAP 中开启 IMAP/SMTP 服务，点击「新增授权密码」并将生成的授权密码填入下方。',
    hintEn: 'Sign in at https://mail.163.com → Settings → POP3/SMTP/IMAP, enable IMAP/SMTP, and paste the client authorization password.',
    authNoteZh: '使用 163 IMAP 授权密码。',
    authNoteEn: 'Uses 163 IMAP authorization password.',
  },
  {
    id: 'icloud',
    labelZh: 'iCloud 邮箱',
    labelEn: 'iCloud Mail',
    host: 'imap.mail.me.com',
    port: 993,
    tls: true,
    defaultFolders: ['INBOX'],
    hintZh: '登录 https://account.apple.com → 登录与安全 → App 专用密码 生成专用密码（需开启双重认证），用户名填完整 iCloud 邮箱地址（如 @icloud.com / @me.com）。',
    hintEn: 'Sign in at https://account.apple.com → Sign-In and Security → App-Specific Passwords (requires 2FA) and use your full iCloud email address.',
    authNoteZh: '使用 Apple App 专用密码。',
    authNoteEn: 'Uses Apple App-Specific Password.',
  },
  {
    id: 'fastmail',
    labelZh: 'Fastmail',
    labelEn: 'Fastmail',
    host: 'imap.fastmail.com',
    port: 993,
    tls: true,
    defaultFolders: ['INBOX'],
    hintZh: '打开 https://app.fastmail.com/settings/security（Privacy & Security → App Passwords）生成具备 IMAP 权限的专用密码。',
    hintEn: 'Open https://app.fastmail.com/settings/security (Privacy & Security → App Passwords) and create an IMAP App Password.',
    authNoteZh: '使用 Fastmail App Password。',
    authNoteEn: 'Uses Fastmail App Password.',
  },
  {
    id: 'custom',
    labelZh: '自定义 IMAP 邮箱',
    labelEn: 'Custom IMAP',
    host: '',
    port: 993,
    tls: true,
    defaultFolders: ['INBOX'],
    hintZh: '填写任意支持 IMAP over TLS (993) 的企业邮箱或自建邮箱服务器地址与凭据。系统以只读模式（EXAMINE + BODY.PEEK）同步，不会修改邮件的未读状态。',
    hintEn: 'Connect any IMAP over TLS (993) mailbox. Sync runs read-only (EXAMINE + BODY.PEEK) so unread flags stay untouched.',
    authNoteZh: '注：Outlook / Microsoft 365 已停用基础 IMAP 密码认证，暂不支持专用密码直连；建议在 Outlook 中开启自动转发至 Gmail / QQ 等邮箱，或通过通用接口 / 外部桥接入。',
    authNoteEn: 'Note: Outlook / M365 retired basic IMAP passwords and is not supported via app password directly; forward mail to Gmail/IMAP or push via Generic API / Bridge.',
  },
] as const

export interface ProviderOption {
  id: string
  placement: 'cloud' | 'local_device' | 'bridge' | 'manual'
  connectionMode: 'cloud' | 'local_device' | 'bridge' | 'file'
  recommended?: boolean
  oauthProvider?: 'google' | 'microsoft' | 'slack' | 'feishu' | 'lark' | 'discord'
  labelZh: string
  labelEn: string
  summaryZh: string
  summaryEn: string
  scopeNoteZh: string
  scopeNoteEn: string
  licenseNoticeZh?: string
  licenseNoticeEn?: string
  docsUrl?: string
}

export interface PlatformCapability {
  kind: string
  category: PlatformCategory
  support: DirectSupportLevel
  labelZh: string
  labelEn: string
  shortNoteZh: string
  shortNoteEn: string
  providers: ProviderOption[]
}

export const PLATFORM_CAPABILITIES: readonly PlatformCapability[] = [
  {
    kind: 'email',
    category: 'email',
    support: 'direct_cloud',
    labelZh: 'Gmail / 邮箱',
    labelEn: 'Gmail / Email',
    shortNoteZh: '支持 Gmail、QQ 邮箱、网易 163、iCloud、Fastmail 与自定义 IMAP，输入应用专用密码 / 授权码即可云端 24h 只读同步',
    shortNoteEn: 'Gmail, QQ, 163, iCloud, Fastmail & custom IMAP via App Password, 24/7 read-only in the cloud',
    providers: [
      {
        id: 'imap',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        labelZh: '邮箱应用专用密码 / 授权码（Gmail / QQ / 163 / iCloud / 自定义）',
        labelEn: 'IMAP App Password (Gmail / QQ / 163 / iCloud / Fastmail / Custom)',
        summaryZh: '无需配置开发者应用或回调地址：选择邮箱服务商并输入邮箱与应用专用密码 / 授权码，云端 24h 只读同步。',
        summaryEn: 'No developer app or callback URL required: pick a mail preset, enter your email + App Password, and sync 24/7 read-only.',
        scopeNoteZh: '仅以只读模式（EXAMINE + BODY.PEEK）同步，绝不修改邮件的未读状态或删除任何邮件；支持默认监控收件箱或按文件夹筛选。',
        scopeNoteEn: 'Strictly read-only (EXAMINE + BODY.PEEK)—unread flags stay untouched. Monitors Inbox by default or selected folders.',
      },
    ],
  },
  {
    kind: 'feishu',
    category: 'domestic_im',
    support: 'direct_cloud',
    labelZh: '飞书 / Lark',
    labelEn: 'Feishu / Lark',
    shortNoteZh: '填写飞书自建应用 App ID 与 App Secret，通过官方 WebSocket 长连接 24h 实时同步群聊（无需公网回调域名）',
    shortNoteEn: 'Connect with Feishu/Lark App ID & Secret over official WebSocket long-connection (no public callback URL)',
    providers: [
      {
        id: 'feishu_app',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        labelZh: '飞书自建应用凭据（App ID + App Secret · 长连接实时推送）',
        labelEn: 'Feishu App Credentials (App ID + App Secret · WebSocket Live)',
        summaryZh: '填 App ID 与 App Secret 即可自动发现机器人所在群聊，并建立官方 WebSocket 长连接秒级接收消息（无需公网回调域名）。',
        summaryEn: 'Enter App ID and App Secret to discover joined groups and receive real-time events over Feishu WebSocket (no callback URL needed).',
        scopeNoteZh: '支持国内版飞书与国际版 Lark；同步机器人所在群聊（需开通 im:chat:readonly 与 im:message.group_msg）及机器人单聊。',
        scopeNoteEn: 'Supports Feishu (CN) and Lark (Global); reads bot groups (grant im:chat:readonly & im:message.group_msg) and bot DMs.',
        docsUrl: 'https://open.feishu.cn/document/server-docs/im-v1/message/list',
      },
      {
        id: 'external_bridge',
        placement: 'bridge',
        connectionMode: 'bridge',
        labelZh: '外部桥接脚本 / Webhook',
        labelEn: 'External Bridge / Webhook',
        summaryZh: '使用来源令牌通过标准 /api/v1/ingest/* 推送事件。',
        summaryEn: 'Push normalized events to /api/v1/ingest/* with a source token.',
        scopeNoteZh: '适合已有自建飞书机器人的团队。',
        scopeNoteEn: 'For teams with an existing custom Feishu bot.',
      },
    ],
  },
  {
    kind: 'wechat',
    category: 'domestic_im',
    support: 'hybrid_dual',
    labelZh: '微信',
    labelEn: 'WeChat',
    shortNoteZh: '官方不开放普通聊天记录 API；提供 ClawBot 云端扫码 + WeFlow 本机同步双方案',
    shortNoteEn: 'No official history API; dual-mode via ClawBot (Cloud QR) + WeFlow (Local)',
    providers: [
      {
        id: 'wechat_clawbot',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        labelZh: '微信 ClawBot 官方扫码（云端 24h）',
        labelEn: 'WeChat ClawBot Official QR (Cloud 24/7)',
        summaryZh: '直接在页面扫码绑定微信官方 ClawBot 通道，服务器 24 小时全天在线接收你发给机器人或转发给机器人的文本、语音（自动转文字）、文件与聊天记录。',
        summaryEn: 'Scan QR in-app to connect Tencent’s official ClawBot iLink channel. Runs 24/7 in the cloud for notes, voice-to-text, and forwarded messages.',
        scopeNoteZh: '仅限与 ClawBot 的 1:1 对话与主动转发消息，无法直接拉取普通微信群或好友的历史私聊；若需同步完整微信私聊/群聊，请同时启用「WeFlow 本机同步」。',
        scopeNoteEn: 'Official 1:1 bot & forwarded messages only (no group/peer history). Pair with WeFlow Local Sync for full chat history.',
      },
      {
        id: 'wechat_weflow',
        placement: 'local_device',
        connectionMode: 'local_device',
        labelZh: 'WeFlow 本机同步（私聊 / 群聊）',
        labelEn: 'WeFlow Local Sync (DMs & Groups)',
        summaryZh: '用户在本机运行开源工具 WeFlow 并开启「API 服务 (127.0.0.1:5031)」，由 AnywhereAI 桌面端在本机按勾选联系人同步。首次接入回看最近 24 小时，之后持续同步；设备离线时不报错、上线自动补拉。',
        summaryEn: 'Connects your desktop AnywhereAI node to locally running WeFlow (127.0.0.1:5031). The first connection looks back 24h, then syncs continuously; it catches up gracefully after sleep/offline.',
        scopeNoteZh: '因微信仅在本机保存加密记录，采集器必须运行在安装了微信与 WeFlow 的电脑上（仅本机开机在线时同步）。无桌面 App 时也可用独立 CLI 桥 bridges/weflow-bridge.mjs。',
        scopeNoteEn: 'Runs locally on the machine with WeChat + WeFlow; syncs whenever that device is online and catches up automatically after reconnect. For headless machines, use bridges/weflow-bridge.mjs.',
        licenseNoticeZh: '第三方工具提示：WeFlow 为独立开源项目（CC BY-NC-SA 4.0，非商用限制），由用户自行下载并确认其许可与微信使用规范。AnywhereAI 不捆绑或内置微信解密代码，仅通过本地标准 HTTP/SSE API 读取。',
        licenseNoticeEn: 'Third-party notice: WeFlow is an independent open-source project (CC BY-NC-SA 4.0, non-commercial). Install and verify its license independently; AnywhereAI only connects to its local HTTP/SSE API.',
        docsUrl: 'https://github.com/hicccc77/WeFlow',
      },
      {
        id: 'external_bridge',
        placement: 'bridge',
        connectionMode: 'bridge',
        labelZh: '通用外部桥 / 自定义推送（标准接口）',
        labelEn: 'Generic External Bridge / Custom Push (Open API)',
        summaryZh: '获取一次性来源令牌，通过标准 /api/v1/ingest/* 开放接口对接你自己配置的任意第三方桥接工具或本地脚本（不限定具体软件）。',
        summaryEn: 'Issue a scoped source token to push events from any self-configured third-party bridge or local script via the open /api/v1/ingest/* API.',
        scopeNoteZh: '支持自动发现会话与白名单过滤；AnywhereAI 不为单个第三方微信工具内置专用适配或解密，由你在合法授权范围内通过通用接口接入。',
        scopeNoteEn: 'Supports auto-discovery and whitelist filtering; AnywhereAI stays tool-agnostic and never bundles decryption—connect any authorized stream via the open API.',
        docsUrl: 'https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md',
      },
      {
        id: 'file_import',
        placement: 'manual',
        connectionMode: 'file',
        labelZh: 'ChatLab / JSON 导出文件手动导入',
        labelEn: 'ChatLab / JSON File Import',
        summaryZh: '不开启常驻服务时，可随时用 WeFlow 或其他工具导出 ChatLab JSON 文件手动上传补录。',
        summaryEn: 'Upload ChatLab JSON exports on demand without running a local background service.',
        scopeNoteZh: '适合按周/按月手动归档重要群聊。',
        scopeNoteEn: 'Best for periodic manual archives.',
      },
    ],
  },
  {
    kind: 'slack',
    category: 'global_im',
    support: 'direct_cloud',
    labelZh: 'Slack',
    labelEn: 'Slack',
    shortNoteZh: '填入 Bot / User Token，支持可选 Socket Mode 秒级实时推送（无需公网回调域名）',
    shortNoteEn: 'Bot or User Token with optional Socket Mode real-time sync (no public callback URL)',
    providers: [
      {
        id: 'slack_socket',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        labelZh: 'Slack Token / Socket Mode（云端 24h）',
        labelEn: 'Slack Token / Socket Mode (Cloud 24/7)',
        summaryZh: '直接填入 Bot Token (xoxb-) 或 User Token (xoxp-)；可选填 App-Level Token (xapp-) 开启 Socket Mode 秒级实时推送，无需公网回调地址。',
        summaryEn: 'Paste a Bot Token (xoxb-) or User Token (xoxp-); optionally add an App Token (xapp-) for real-time Socket Mode with no public callback URL.',
        scopeNoteZh: '严格只读拉取所选频道与私信；不填 xapp- 也会每分钟自动增量同步。',
        scopeNoteEn: 'Read-only sync for selected channels & DMs; polls every minute automatically even without an xapp- token.',
        docsUrl: 'https://api.slack.com/apis/socket-mode',
      },
    ],
  },
  {
    kind: 'discord',
    category: 'global_im',
    support: 'direct_cloud',
    labelZh: 'Discord',
    labelEn: 'Discord',
    shortNoteZh: '填入自建 Discord Bot Token，云端 24h Gateway 实时同步服务器文字频道（无需回调地址）',
    shortNoteEn: 'Custom Discord Bot Token with cloud 24/7 Gateway live sync (no callback URL)',
    providers: [
      {
        id: 'discord_bot',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        labelZh: 'Discord Bot Token（云端 24h Gateway）',
        labelEn: 'Discord Bot Token (Cloud 24/7 Gateway)',
        summaryZh: '填入在 Discord Developer Portal 创建的 Bot Token（开启 Message Content Intent），自动发现机器人所在服务器与文字频道并建立 24h 实时监听。',
        summaryEn: 'Paste your Discord Bot Token (with Message Content Intent enabled) to auto-discover guilds & text channels and listen 24/7 via Gateway.',
        scopeNoteZh: '遵循 Discord 官方条款（仅支持官方 Bot，不支持个人号 self-bot）；无需公网回调域名。',
        scopeNoteEn: 'Official Discord bots only (no self-bots); no public callback URL required.',
        docsUrl: 'https://discord.com/developers/docs/topics/gateway',
      },
    ],
  },
  {
    kind: 'telegram',
    category: 'global_im',
    support: 'direct_cloud',
    labelZh: 'Telegram',
    labelEn: 'Telegram',
    shortNoteZh: '官方 Bot API 云端 24h 长轮询，仅需 1 个 @BotFather 颁发的 Bot Token',
    shortNoteEn: 'Official Bot API cloud 24/7 long-polling with 1 @BotFather Bot Token',
    providers: [
      {
        id: 'telegram_bot',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        labelZh: 'Telegram Bot（云端 24h）',
        labelEn: 'Telegram Bot (Cloud 24/7)',
        summaryZh: '向 @BotFather 申请一个 Bot Token 粘贴即可，无需公网域名。拉进群聊（关闭 Privacy Mode 可读全群消息）或直接转发消息给 Bot，自动发现会话。',
        summaryEn: 'Paste a Bot Token from @BotFather. No webhook needed—add to groups (disable Privacy Mode for all messages) or forward messages directly to the bot.',
        scopeNoteZh: '采用官方 Bot API 长轮询，无需配置公网 Webhook，适合群聊与转发消息持续采集。',
        scopeNoteEn: 'Uses official Bot API long-polling with no public webhook required.',
        docsUrl: 'https://core.telegram.org/bots/api',
      },
    ],
  },
  {
    kind: 'meeting',
    category: 'general',
    support: 'local_third_party',
    labelZh: '会议纪要',
    labelEn: 'Meeting Notes',
    shortNoteZh: '导入转写记录，或通过 Webhook/外部脚本自动推送会议摘要',
    shortNoteEn: 'Import transcripts or push meeting notes via bridge/webhook',
    providers: [
      {
        id: 'file_import',
        placement: 'manual',
        connectionMode: 'file',
        recommended: true,
        labelZh: '文件 / 文本导入',
        labelEn: 'File / Transcript Import',
        summaryZh: '支持直接上传 Markdown（.md）、纯文本（.txt）、标准 JSON 或 ChatLab 格式会议记录（长文自动分段）。',
        summaryEn: 'Import Markdown (.md), plain text (.txt), normalized JSON, or ChatLab meeting transcripts (auto-chunked).',
        scopeNoteZh: '按会议主题或项目分类监控。',
        scopeNoteEn: 'Organize by meeting or project target.',
      },
      {
        id: 'external_bridge',
        placement: 'bridge',
        connectionMode: 'bridge',
        labelZh: '外部桥接 / 自动推送',
        labelEn: 'External Bridge / Push',
        summaryZh: '从飞书妙记、Otter、Granola、Fireflies 或本机录音转写脚本推送到统一摄入接口。',
        summaryEn: 'Push transcripts from Otter, Granola, Fireflies, or local transcription scripts.',
        scopeNoteZh: '需配置来源令牌。',
        scopeNoteEn: 'Uses a dedicated source bearer token.',
      },
    ],
  },
  {
    kind: 'webhook',
    category: 'general',
    support: 'direct_cloud',
    labelZh: '通用 Webhook / 外部桥',
    labelEn: 'Generic Webhook / Bridge',
    shortNoteZh: '标准 HTTP 摄入接口，适配钉钉、企微、WhatsApp、iMessage、QQ 等开源桥接',
    shortNoteEn: 'Standard ingest API for DingTalk, WeCom, WhatsApp, iMessage, QQ & custom scripts',
    providers: [
      {
        id: 'external_bridge',
        placement: 'bridge',
        connectionMode: 'bridge',
        recommended: true,
        labelZh: '标准接入接口（极简推送 / 外部桥）',
        labelEn: 'Standard Ingest API (Quick Push / External Bridge)',
        summaryZh: '获取一次性来源令牌后，用一条 HTTP POST /api/v1/ingest/push 即可接入任意脚本、n8n/Zapier、WeFlow 独立桥或企业内部系统，享受完整 AI 监控与自动整理管线。',
        summaryEn: 'Issue a scoped source token and push via a single POST /api/v1/ingest/push (or full bridge protocol) from any script, n8n/Zapier, WeFlow CLI bridge, or internal system.',
        scopeNoteZh: '出于合规与开源许可边界，平台无法内置微信解密或封闭平台抓取，但信息源监控能力上限极高：任何合规自配来源（如 WeFlow、iMessage、钉钉/企微、WhatsApp、QQ、RSS/告警）推送进来即可获得同等级 AI 整理与总管联动。',
        scopeNoteEn: 'Due to compliance and licensing boundaries we cannot bundle restricted platform extractors, but our monitoring ceiling is high: any lawfully self-configured feed (WeFlow, iMessage, DingTalk/WeCom, WhatsApp, QQ, RSS/alerts) gets the full AI pipeline once pushed.',
        docsUrl: 'https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md',
      },
    ],
  },
] as const

export function getProviderCatalog() {
  return {
    platforms: PLATFORM_CAPABILITIES,
    imapPresets: IMAP_PRESETS,
  }
}
