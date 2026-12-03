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
    hintZh: '需先在 Google 账号开启两步验证（https://myaccount.google.com/signinoptions/two-step-verification），再打开 https://myaccount.google.com/apppasswords 生成 16 位应用专用密码填入下方（可直接粘贴含空格的 16 位码，无需配置 Google Cloud）。注意：部分网络无法直连 Gmail IMAP，若一直连不上可换网络，或改用「Google 网页登录」。',
    hintEn: 'Turn on 2-Step Verification first (https://myaccount.google.com/signinoptions/two-step-verification), then create a 16-character App Password at https://myaccount.google.com/apppasswords (spaces are stripped automatically; no Google Cloud setup required). Note: if your network blocks Gmail IMAP, switch networks or use Google Sign-In instead.',
    authNoteZh: '支持应用专用密码（当前推荐）；网络到不了 Gmail 时请改用 Google 网页登录。',
    authNoteEn: 'Uses App Password today; if your network cannot reach Gmail, use Google sign-in instead.',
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
    authNoteZh: '注：Outlook / Microsoft 365 已停用基础 IMAP 密码认证，请直接在信息源列表选择「Outlook / M365」使用微软网页登录。',
    authNoteEn: 'Note: Outlook / M365 retired basic IMAP passwords; use the Outlook / M365 card with Microsoft Sign-In instead.',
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
    shortNoteZh: '支持 Google 账号弹窗一键登录授权（只读）以及 QQ / 163 / iCloud / Fastmail / 自定义 IMAP',
    shortNoteEn: 'One-click Google Sign-In popup (read-only) plus QQ, 163, iCloud, Fastmail & custom IMAP',
    providers: [
      {
        id: 'gmail_oauth',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        oauthProvider: 'google',
        labelZh: 'Google 账号网页登录授权（推荐 · 免应用密码）',
        labelEn: 'Sign in with Google Popup (Recommended · Read-Only)',
        summaryZh: '点击按钮弹出 Google 官方登录页，确认只读授权后自动发现收件箱与标签，云端 24 小时实时同步新邮件，无需开启两步验证或手动生成应用密码。',
        summaryEn: 'Sign in via the official Google popup with read-only Gmail permission. Auto-discovers INBOX & labels and syncs 24/7 in the cloud with no App Password.',
        scopeNoteZh: '仅申请 gmail.readonly 只读权限，绝不修改邮件的未读状态或删除任何邮件；支持按标签筛选监控范围。',
        scopeNoteEn: 'Requests gmail.readonly only—unread flags stay untouched. Filter by INBOX or custom labels.',
        docsUrl: 'https://developers.google.com/gmail/api',
      },
      {
        id: 'imap',
        placement: 'cloud',
        connectionMode: 'cloud',
        labelZh: 'IMAP 密码 / 授权码（QQ / 163 / iCloud / Gmail / 自定义）',
        labelEn: 'IMAP App Password (QQ / 163 / iCloud / Gmail / Custom)',
        summaryZh: '无需配置 OAuth 应用：选择邮箱服务商并输入邮箱与应用专用密码/授权码，云端 24h 只读同步。',
        summaryEn: 'Zero OAuth setup: pick a mail preset, enter email + App Password, and sync 24/7 read-only.',
        scopeNoteZh: 'QQ 邮箱、网易 163、iCloud 等不支持第三方网页 OAuth 的邮箱请选用此模式。',
        scopeNoteEn: 'Recommended for QQ Mail, NetEase 163, iCloud, Fastmail, or custom IMAP servers.',
      },
    ],
  },
  {
    kind: 'outlook',
    category: 'email',
    support: 'direct_cloud',
    labelZh: 'Outlook / M365',
    labelEn: 'Outlook / M365',
    shortNoteZh: '微软账号弹窗一键登录授权（支持个人 Outlook/Hotmail 与企业 Microsoft 365）',
    shortNoteEn: 'One-click Microsoft Sign-In popup (Outlook.com, Hotmail & Microsoft 365)',
    providers: [
      {
        id: 'outlook_oauth',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        oauthProvider: 'microsoft',
        labelZh: 'Microsoft 账号网页登录授权（云端 24h 只读）',
        labelEn: 'Sign in with Microsoft Popup (Cloud 24/7 Read-Only)',
        summaryZh: '弹出微软官方登录页完成 Mail.Read 只读授权，自动发现所有邮件文件夹并 24h 增量同步，兼容个人邮箱与企业 Microsoft 365。',
        summaryEn: 'Sign in via Microsoft’s official popup with Mail.Read permission. Auto-discovers mail folders and syncs 24/7 for both personal and work accounts.',
        scopeNoteZh: '微软已全面停用基础 IMAP 密码登录，OAuth 网页授权是唯一官方免折腾方案；绝不修改已读状态。',
        scopeNoteEn: 'Official Microsoft Graph OAuth flow (basic IMAP passwords are retired); never modifies read/unread flags.',
        docsUrl: 'https://learn.microsoft.com/en-us/graph/api/resources/mail-api-overview',
      },
    ],
  },
  {
    kind: 'feishu',
    category: 'domestic_im',
    support: 'direct_cloud',
    labelZh: '飞书 / Lark',
    labelEn: 'Feishu / Lark',
    shortNoteZh: '支持飞书/Lark 网页一键登录授权（免拉机器人）及应用 App ID 长连接实时推送',
    shortNoteEn: 'One-click Feishu/Lark popup login or App ID + WebSocket real-time sync',
    providers: [
      {
        id: 'feishu_oauth',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        oauthProvider: 'feishu',
        labelZh: '飞书 / Lark 网页登录授权（推荐 · 免逐群拉机器人）',
        labelEn: 'Sign in with Feishu / Lark Popup (Recommended)',
        summaryZh: '点击按钮弹出飞书官方扫码/账号登录页，授权后以本人视角自动发现所有可见群聊与私聊，云端自动保活续签 24h 同步。',
        summaryEn: 'Sign in via Feishu/Lark popup to discover chats you belong to with automatic background token refresh.',
        scopeNoteZh: '支持国内版飞书与国际版 Lark 切换；不需要把机器人逐一拉进群。群聊消息需要在开放平台「用户身份权限」开通「以用户身份获取群聊消息」(im:message.group_msg:get_as_user) 并发布版本；发布后在 App 里重新登录一次，否则只能读到单聊。',
        scopeNoteEn: 'Supports Feishu (CN) and Lark (Global) without inviting a bot to every group. Group messages require the "read all group messages" permission to be granted and the app republished; otherwise only 1:1 chats sync.',
        docsUrl: 'https://open.feishu.cn/document/authentication-management/access-token/obtain-oauth-code',
      },
      {
        id: 'feishu_app',
        placement: 'cloud',
        connectionMode: 'cloud',
        labelZh: '飞书自建应用凭据（App ID + WebSocket 实时推送）',
        labelEn: 'Feishu App Credentials (App ID + WebSocket Live)',
        summaryZh: '填 App ID 与 App Secret 即可自动发现机器人所在群聊，并建立官方 WebSocket 长连接秒级接收消息（无需公网回调域名）。',
        summaryEn: 'Enter App ID and App Secret to discover joined groups and receive real-time events over Feishu WebSocket.',
        scopeNoteZh: '支持机器人所在群聊（需要「获取群组中所有消息」权限 im:message.group_msg）与机器人单聊；适合需要秒级推送的企业自建应用。',
        scopeNoteEn: 'Reads bot groups (needs the "read all group messages" permission) and bot DMs with real-time WebSocket push.',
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
    shortNoteZh: '支持 Slack 网页一键登录授权（免抄 Token）及 Bot/Socket Mode 实时推送',
    shortNoteEn: 'One-click Slack popup login or Bot/Socket Mode real-time sync',
    providers: [
      {
        id: 'slack_oauth',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        oauthProvider: 'slack',
        labelZh: 'Slack 网页登录授权（推荐 · 自动读取你的全部频道与私聊）',
        labelEn: 'Sign in with Slack Popup (Recommended)',
        summaryZh: '点击按钮弹出 Slack 官方授权页，选定工作区确认后即自动拉取你所在的所有公开/私有频道与私聊，云端 24h 自动同步。',
        summaryEn: 'Authorize your Slack workspace via the official popup to read all channels and DMs you belong to, 24/7 in the cloud.',
        scopeNoteZh: '采用官方只读 User Scopes，不需要把机器人拉进每个私密频道；支持 Token 自动轮换续签。',
        scopeNoteEn: 'Uses read-only user scopes—no need to invite a bot to private channels; supports token rotation.',
        docsUrl: 'https://api.slack.com/authentication/oauth-v2',
      },
      {
        id: 'slack_socket',
        placement: 'cloud',
        connectionMode: 'cloud',
        labelZh: '手动 Token / Socket Mode 实时模式',
        labelEn: 'Manual Token / Socket Mode Live',
        summaryZh: '直接填入 Bot Token (xoxb-) 或 User Token (xoxp-)；可选填 App-Level Token (xapp-) 开启 Socket Mode 秒级实时推送。',
        summaryEn: 'Paste a Bot Token (xoxb-) or User Token (xoxp-); optionally add an App Token (xapp-) for real-time Socket Mode.',
        scopeNoteZh: '适合暂未配置 Slack OAuth 应用或需要 Socket Mode 毫秒级推送的场景。',
        scopeNoteEn: 'Great when using an existing token or requiring Socket Mode real-time events.',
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
    shortNoteZh: '支持官方弹窗一键授权服务器及手动 Bot Token，云端 24h Gateway 实时同步',
    shortNoteEn: 'One-click server authorization popup or manual Bot Token, cloud 24/7 Gateway',
    providers: [
      {
        id: 'discord_oauth',
        placement: 'cloud',
        connectionMode: 'cloud',
        recommended: true,
        oauthProvider: 'discord',
        labelZh: 'Discord 网页一键授权服务器（推荐 · 免抄 Bot Token）',
        labelEn: 'Authorize Discord Server Popup (Recommended)',
        summaryZh: '弹出 Discord 官方授权页，登录并下拉选择要接入的服务器点「授权」，自动发现频道并建立 24h Gateway 实时监听。',
        summaryEn: 'Open the official Discord popup, pick the server to connect, and click Authorize—zero Bot Token copy-pasting.',
        scopeNoteZh: '遵循 Discord 官方条款（严禁用户 self-bot），由中枢配置的官方机器人进入你授权的服务器读取文字频道。',
        scopeNoteEn: 'Compliant official bot authorization (no self-bots); reads text channels in the server you authorize.',
        docsUrl: 'https://discord.com/developers/docs/topics/oauth2',
      },
      {
        id: 'discord_bot',
        placement: 'cloud',
        connectionMode: 'cloud',
        labelZh: '手动填入自建 Discord Bot Token',
        labelEn: 'Manual Custom Discord Bot Token',
        summaryZh: '填入你自己在 Discord Developer Portal 创建的 Bot Token（开启 Message Content Intent），自动发现机器人所在全部服务器与频道。',
        summaryEn: 'Paste your own Discord Bot Token (with Message Content Intent) to sync all guilds your bot belongs to.',
        scopeNoteZh: '适合已拥有自建 Discord 机器人的用户。',
        scopeNoteEn: 'For users bringing an existing Discord bot.',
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
    shortNoteZh: '官方 Bot API 云端 24h 长轮询，仅需 1 个 Bot Token（Telegram 网页登录不授读消息权限）',
    shortNoteEn: 'Official Bot API cloud 24/7 long-polling with 1 Bot Token',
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
        scopeNoteZh: '说明：Telegram 官方 Login Widget 仅用于网站身份登录，不提供读取聊天记录的 OAuth 令牌，因此 Bot Token 是最安全稳定的官方方案。',
        scopeNoteEn: 'Note: Telegram Login Widget does not grant message-read OAuth tokens; Bot Token is the safest official path.',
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
        labelZh: '标准 Ingest API（极简推送 / 外部桥）',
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
