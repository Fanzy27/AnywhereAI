# 信息源接入调研、双放置架构与连接器实现

本文档记录 AnywhereAI 信息源接入优化的平台调研结论、云端/本机双放置架构决策，以及内置连接器的实现与合规边界。

---

## 1. 平台直接读取聊天记录调研矩阵

核心判断标准：平台是否提供**官方、稳定、可从云端服务端直接读取历史与实时消息的 API**，且不触发封号/条款违规。

| 平台 | 能否直接读取聊天记录 | 推荐放置位置 | 最小接入凭据 / 方式 | 边界与说明 |
| --- | --- | --- | --- | --- |
| **Gmail / 通用邮箱** | **可以（官方只读 REST API + 标准 IMAP）** | **云端 24h** (`cloud`) | **首选：Google 网页弹窗一键登录**（OAuth2 + PKCE，`gmail.readonly`）；备选：6 大 IMAP 预设（QQ/163/iCloud/Gmail/Fastmail/自定义）+ 应用专用密码/授权码 | Gmail OAuth 严格只读，自动续期 `refresh_token`，绝不修改未读标记；QQ/163/iCloud 无官方第三方邮件读取 OAuth，诚实保留 IMAP 预设。 |
| **Outlook / Microsoft 365** | **可以（官方 Microsoft Graph API）** | **云端 24h** (`cloud`) | **Microsoft 网页弹窗一键登录**（OAuth2 + PKCE，`Mail.Read` + `offline_access`） | 同时支持个人 Outlook/Hotmail 与企业 M365，严格只读，自动发现收件箱/自定义文件夹并自动续期令牌。 |
| **飞书 / Lark** | **可以（官方直接读）** | **云端 24h** (`cloud`) | **首选：飞书 / Lark 网页弹窗一键登录**（OAuth2 + PKCE，支持中国区/海外版）；备选：`App ID` + `App Secret`（零公网 WebSocket 长连接） | 网页登录后直接读取用户本人所在群聊/私聊，无需把机器人逐一拉进每个群，自动刷新 `refresh_token`。 |
| **微信（路径 A：官方 ClawBot）** | **受限支持（仅限与 ClawBot 的对话）** | **云端 24h** (`cloud`) | **微信扫码登录**（零 Token，腾讯官方 iLink HTTP/JSON API） | 无需安装 OpenClaw；用户把要让 AI 处理的聊天/文本/语音/文件转发或直接发给微信里的 ClawBot 即可 24h 自动入库。无法直接读取普通好友或群聊历史。 |
| **微信（路径 B：开源 WeFlow）** | **不可官方直连 → 引导使用开源第三方工具** | **本机设备** (`local_device`) | 本机运行 WeFlow 并开启 `127.0.0.1:5031` HTTP/SSE API（由桌面 `DeviceNode` 自动桥接），或独立 CLI `bridges/weflow-bridge.mjs` / ChatLab 导出 | 微信个人号无官方历史消息 API，且桌面本地数据库加密。由用户自行下载并控制开源 WeFlow；本平台不内嵌、不二次分发 WeFlow，也不直接触碰微信数据库，严格遵守 WeFlow 的 **CC BY-NC-SA 4.0** 协议边界。 |
| **Slack** | **可以（官方 Web API + OAuth v2 / Socket Mode）** | **云端 24h** (`cloud`) | **首选：Slack 网页弹窗一键登录**（OAuth v2 `user_scope` 只读）；备选：`xoxb-`/`xoxp-` + 可选 `xapp-` 开启免公网实时推送 | 网页登录读取用户加入的全部频道/私聊而无需拉机器人，支持 token rotation 自动刷新。 |
| **Discord** | **可以（官方 Bot OAuth2 安装弹窗 + Gateway）** | **云端 24h** (`cloud`) | **首选：Discord 网页弹窗选择服务器安装**（无需手动复制 Bot Token）；备选：手动填写 Bot Token（开启 `Message Content Intent`） | 仅支持官方 Bot（严禁违反 ToS 的用户 Self-Bot）；网页授权安装后按选中 `guildId` 自动发现频道并走 Gateway 实时接收。 |
| **Telegram** | **可以（官方 Bot API）** | **云端 24h** (`cloud`) | 仅 1 个 `@BotFather` `Bot Token`（Telegram Login Widget 不授予读取消息权限） | 云端 `getUpdates` 长轮询；群内关闭 Privacy Mode 可读全群消息，私聊支持直接转发他人消息（保留原发送者归属）。 |
| **钉钉** | **受限** | 外部桥 (`bridge`) | 仅在群里 `@机器人` 可收消息，无法直接拉取全部私聊/群聊历史 | 引导通过通用 Webhook/Bridge 协议接入。 |
| **企业微信** | **受限** | 外部桥 (`bridge`) | 仅官方「会话内容存档」付费企业版接口开放全量消息 | 引导自建桥接后通过 `anywhere.sources/1` 推送。 |
| **WhatsApp / macOS iMessage / QQ** | **受限 / 本地或独立桥接** | 外部桥 (`bridge`) / 文件导入 | WhatsApp（Baileys 协议桥）/ macOS iMessage（本机 `chat.db` 导出）/ QQ（OneBot 桥） | 统一使用现有 `POST /api/v1/ingest/*` 外部桥接协议与手动文件导入。 |

---

## 2. 信息源获取位置设计：云端优先、本机兜底的双放置架构（Dual-Placement）

核心原则：**能放云端就全部放云端 24h 在线监控；仅当平台本身在云端技术上不可达或数据仅存在于用户终端时，才下沉到用户本机设备。**

### 2.1 四种 `placement` 形态

| `placement` | 运行位置 | 在线特性 | 适用平台 |
| --- | --- | --- | --- |
| `cloud` | AnywhereAI Core 服务端 (`SourceConnectorManager`) | **7×24 全天实时在线**，关电脑/合盖不影响监控与 AI 洞察 | 飞书/Lark、微信 ClawBot、Gmail/IMAP 邮箱、Telegram、Slack、Discord |
| `local_device` | 用户桌面端内置 `DeviceNode` (`LocalSourceManager`) | **随本机在线运行**；电脑关机或休眠时转为中性状态 `device_offline`（非报错），重新开机连回中枢后自动按游标增量补抓 | 微信 WeFlow（仅访问本机回环 `127.0.0.1:5031`） |
| `bridge` | 外部独立进程 / 第三方桥（含 `bridges/weflow-bridge.mjs` 与 `bridges/source-feed.mjs`） | 由外部桥进程通过 `anywhere.sources/1` HTTP 推送 | 无桌面端场景的 WeFlow、钉钉/企微/WhatsApp/QQ/iMessage 桥接 |
| `manual` | 浏览器主动导入文件/粘贴文本 | 按需手动导入 | ChatLab JSON、会议纪要、通用文本 |

### 2.2 本机设备离线与自动补抓闭环

1. **配置下发**：用户创建 `placement='local_device'` 信息源并绑定 `deviceId` 后，Core 通过现有已认证的设备 WebSocket 下发 `node.source.watch`（包含启用监控对象列表与服务端保存的最新游标 `cursor`）。
2. **本机监控**：`DeviceNode` 内置 `LocalSourceManager` 仅连接本机回环地址（强制校验 `127.0.0.1` / `localhost` / `[::1]`，拒绝非回环主机防 SSRF），同时维护 WeFlow SSE 实时流与 60s 增量兜底轮询，并通过 `core.source.push` 将新消息和最新游标发回 Core。
3. **优雅离线**：当该设备断开 WS 连接，`SourceConnectorManager.onOnlineChange(deviceId, false)` 立即将其关联的本地源展示为 `device_offline`（灰蓝色冷静提示，不触发红色告警），同时保留最后游标。
4. **上线自动补抓**：设备重新上线后，`onOnlineChange(deviceId, true)` 自动重新推送 `node.source.watch`，本机立即从上次已落库的 `cursor`（`serverId` / 时间戳）拉取离线期间积压的微信记录，服务端通过 `(source_id, external_id)` 唯一约束幂等去重，既不漏消息也不重复入库。

---

## 3. 安全与合规设计

- **静态加密**：所有连接器凭据（OAuth2 `accessToken`/`refreshToken`、App Secret、IMAP 授权码、Bot Token、ClawBot `botToken`、WeFlow API Token）以及中枢级 OAuth 应用秘钥（`oauth_app_configs.client_secret_enc` / `extra_secret_enc`）均经 `SecretVault`（AES-256-GCM + 随机 IV + 认证标签）加密存储在 Postgres 中；密钥优先读取环境变量 `AA_SOURCE_SECRET_KEY`，否则在 `${AA_DATA_DIR}/keys/source-secrets.key` 以 `0600` 权限自动生成。
- **OAuth2 弹窗登录零令牌暴露（PKCE + 单次 state + 服务端 claimToken）**：
  - 发起弹窗前服务端生成高熵单次 `state` 与 PKCE `S256` `code_verifier`；公开回调 `GET /api/v1/sources/oauth/:provider/callback` 仅凭单次 `state` 验权并立即消费（防重放）。
  - 回调在服务端完成 `code -> token` 交换与邮箱/会话目录探测，返回双语自动关闭 HTML 页并通过 `window.opener.postMessage` 通知主界面；对新建信息源仅返回 5 分钟有效的一次性不透明 `oaclaim_*` 令牌（续期模式直接覆盖加密写入原 `sourceId`），浏览器全程不接触原始 OAuth Token。
  - 运行期令牌过期时自动用 `refresh_token` 静默换新并通过 `ctx.updateSecret` 加密落盘；若用户吊销授权（如 `invalid_grant` / `401`），自动切为 `auth_required` 并在详情页内联展示一键弹窗重连卡片。
- **不向浏览器暴露长期秘钥**：微信 ClawBot 扫码确认后，服务端仅向前端返回 5 分钟有效的一次性 `claimToken`（或在续期模式直接写入目标 `sourceId`），原始 `botToken` 始终留在服务端内存与加密列中。
- **只读与脱敏**：
  - Gmail OAuth 仅申请 `gmail.readonly`，Outlook OAuth 仅申请 `Mail.Read`，IMAP 客户端严格仅执行 `EXAMINE` 与 `BODY.PEEK[]`，绝不修改邮箱未读状态；
  - 协议与日志脱敏规则已覆盖所有连接器密钥字段、OAuth `claimToken`/`clientSecret` 及 Google `ya29.` / Slack `xox*-` / `xapp-` 令牌前缀；
  - 范围过滤由服务端 `SourceService.ingest` 强制兜底，未启用的监控对象内容会被丢弃。

---

## 4. 关键实现路径

- 协议与脱敏：`packages/protocol/src/sources.ts`, `packages/protocol/src/errors.ts`, `packages/protocol/src/redact.ts`
- 数据库迁移：`server/core/migrations/0031_source_connectors.sql`, `server/core/migrations/0033_source_oauth.sql`
- OAuth2 弹窗登录与中枢应用配置：
  - `server/core/src/sources/oauth.ts`（`OAuthAppConfigStore` 加密存储 + 环境变量预置 + PKCE / 回调交换 / 令牌刷新 / 自动关闭回调页）
  - 环境变量预置：`AA_PUBLIC_URL`、`AA_OAUTH_{GOOGLE,MICROSOFT,SLACK,FEISHU,LARK,DISCORD}_{CLIENT_ID,CLIENT_SECRET}`、`AA_OAUTH_DISCORD_BOT_TOKEN`
  - 路由：`GET/PUT/DELETE /api/v1/sources/oauth/apps/:provider`、`POST /api/v1/sources/oauth/:provider/start`、`GET /api/v1/sources/oauth/sessions/:sessionId`、`GET /api/v1/sources/oauth/:provider/callback`
- 云端连接器与调度：
  - `server/core/src/sources/secrets.ts`（AES-256-GCM 凭据库）
  - `server/core/src/sources/catalog.ts`（能力目录、5 大 OAuth 推荐模式与 IMAP 预设）
  - `server/core/src/sources/manager.ts`（云端 24h 调度 + OAuth 弹窗/续期生命周期 + 设备推送编排 + ClawBot QR 生命周期）
  - `server/core/src/sources/connectors/{gmail-oauth,outlook-oauth,wechat-clawbot,feishu,imap,telegram,slack,discord}.ts`
- 本机连接器与独立 CLI 桥：
  - `node/src/sources/{weflow,manager}.ts`（集成进 `DeviceNode`）
  - `bridges/weflow-bridge.mjs`（无桌面端时的零依赖命令行桥）
- Web 前端：`web/src/lib/api/sources.ts`, `web/src/pages/sources/{index,SourceSetup,OAuthConnectCard,ClawbotQrCard,TargetEditor}.tsx`

---

## 5. 监控员与主助理的文档库访问统一与概况预注入

- **彻底移除 `vault_map` / `vault_search` / `vault_read` MCP 工具**：主助理（Anywhere / Chief）和监控员（`监控员` Bot）运行在同一宿主机，均直接通过 DSH 原生文件工具（`read` / `glob` / `grep`）查阅本机 Markdown Vault；唯一差异是主助理可读可写，监控员严格只读。
- **监控员原生只读四层硬隔离（`agents/runtime/monitor-policy.mjs` + `host.mjs`）**：
  1. `agent.ctx.get('tools').restrict({ allow })`：在监控员作用域内只暴露原生只读工具（`read`、`read_image`、`glob`、`grep` 等），隐藏 `write`、`edit`、`apply_patch`、`bash`、`subagent`、`web_fetch`、`message_bot` 等全部写/执行/外发工具，同时保留监控员自己的 `mcp__anywhere__*` 作用域工具；
  2. `setSandboxMode(agent.session, 'read-only')`：将监控员 DSH 会话沙箱锁为只读；
  3. `agent.ctx.on('tools/pre-execute', ...)`：执行前终极白名单门禁，拒绝一切非原生只读且非 `mcp__anywhere__*` 的工具调用；
  4. `agent.ctx.systemPrompt.section` 覆盖 `anywhere-platform-contract` 为独立 `monitor` 契约，并在 `host.mjs` 首次发现监控员时即刻锁定，永不回退使用 Chief 的全权 Token。
- **文档库概况预注入（`server/core/src/extract/structure.ts`）**：
  - `loadStructure` / `vaultOverviewText` / `buildVaultOverview` 统一抽取：每个目录的用途（优先读取 `AGENTS.md`/`_module.md`）与文档数、待办文档与未完成 `- [ ]` 事项预览、已有项目/人物/知识/近期日记与日程的 `status`、一两句摘要（正在做什么/记录过什么）与 `##` 章节清单；按稳定规则排序并计算 SHA-256 哈希，确保文档未变时命中提示词前缀缓存。
  - **Super Agent**：新增 `GET /api/v1/chief/vault-overview`（支持 `ETag`/`304`，长度上限 `AA_CHIEF_VAULT_CHARS` 默认 2400）；`AnywhereBridge` 在每轮第一步与团队看板并行拉取，独立按变更注入隐藏上下文 `anywhere-vault`（`agents/src/vault.ts`，不污染用户聊天记录）。
  - **监控员**：`ExtractionWorker.handToBot` 与 `source_window_get` 提前附上文档库概况、待办清单与本窗口相似文档，指导监控员先建立全局认知、按需用原生 `read`/`glob`/`grep` 查全文、只经 `candidate_write` / `window_skip` 输出结果。

