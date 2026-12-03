# AGENTS.md — AnywhereAI 平台仓库（所有 Agent 与协作者必读）

> 本文件同时是**交接文档**和**进度监控文档**。任何人（或 Agent）接手前先读完它。
> **硬性规则：每次 `git commit` 之前，必须先更新本文件的「§3 进度看板」「§4 最近变更」和「§1 状态行」。**
> 提交前钩子 `scripts/check-handoff.mjs` 会检查：本文件是否随本次提交一起被修改。装法见 §7。

## 0. 这是什么

个人 Agent 平台：服务器上一个中枢（core）加常驻总管 Agent，每台设备装同一个 App 作为设备节点，设备上的 Claude Code / Codex / DSH 等 Agent 统一接入、统一调度；文档系统以 Markdown 为事实来源，Agent 经严格校验后编辑。设计见仓库上级目录的 `AnywhereAI_平台方案_v1.3.html`；后端决策见 `docs/backend/architecture.md`。

## 1. 状态行（每次提交前更新）

- **最后更新**：2026-12-03
- **阶段**：合入全栈网络韧性、多模型网关直连、桌面设备去重/离线托管与服务端安装升级等 114 项改动并修复 `e2e.test.ts` Claude fork 契约断言与测试夹具脱敏；全工作区编译与单测（protocol 256 / core 41 / node 58 / agents 204 / desktop 72 / web 276）全通，准备全端本地签名公证出包并更新发布至 `v0.1.0`。
- **一句话**：功能见 `README.md`；架构与决策见 `docs/backend/architecture.md`；开发联调与发布规范见 `docs/DEV_TESTING_WORKFLOW.md`。

## 2. 仓库结构

| 目录 | 内容 | 包名 / 说明 |
|---|---|---|
| `web/` | 界面（Vite + React + TS），默认演示数据，可选「实时模式」连中枢 | 不在根 workspaces；自带 node_modules |
| `desktop/` | Electron 44.7.0 壳：标题栏、托盘、IPC（`aa:device:*`、`aa:storage:*`） | 不在根 workspaces；`node scripts/smoke.mjs` 21/21 |
| `mobile/` | Capacitor 壳（Android/iOS），复用 `web/dist` | 沿用 Capacitor，不改 Expo |
| `packages/protocol/` | 线上协议：帧、握手、事件、错误码、游标恢复、OAR→事件映射 | `@anywhereai/protocol` |
| `packages/docs/` | 文档逻辑：解析/校验/补丁、分片、指南链、导航、待办/日程 | `@anywhereai/docs` |
| `server/core/` | 中枢：设备/配对/令牌、会话与时间线、WebSocket、SSE、文档写入管线、答案接口 | `@anywhereai/core` |
| `node/` | 设备节点：数据位置、中枢连接、Agent 适配、会话发现、写租约、DSH 宿主 | `@anywhereai/node` |
| `docs/` | 规格与设计：`docs/DEV_TESTING_WORKFLOW.md`（开发联调与发布工作流）、`docs/backend/*`（后端）、`docs/*.md`（前端/文档系统/待办/预设包等） | |
| `NOTICE` | 第三方许可与改编声明（引入他人代码必须登记） | |

## 3. 进度看板（每次提交前更新）

状态：✅完成并验证 · 🟡部分/有已知缺口 · ⏳进行中 · ⬜未开始

### 3.1 后端
| 项 | 状态 | 说明 / 验证 |
|---|---|---|
| 协议包 | ✅ | 241 测试（含 MCP 契约 `mcp.test.ts`、斜杠命令与模式 `commands.test.ts`、项目机制 `project.test.ts`、`defaultModeId`/`configDocPath`、Antigravity `turbo` 模式及平台默认权限 `DEFAULT_SESSION_PERMISSION_TIER = 'full'`） |
| 文档共享包 | ✅ | 132 测试（新增 `htmlDoc.ts` 与 `html-doc.test.mjs`，支持 `.html`/`.htm` 文档路径/标题/大纲/纯文本剥离/脚本检测与图片资产扩展名/MIME 映射；含 `projectConfig.ts`、`botOrg.ts`、子项目层级/待办继承、`presets`、`obsidian`、`ics` 与 `W_SHARD_PATH`） |
| 中枢：设备/配对/令牌/scope | ✅ | 令牌哈希、单次配对码、吊销踢 socket、read/write/full、`0042` `agent_device_tiers` 每 Agent × 设备权限覆盖与 `session_action_confirmations` |
| 中枢：会话与时间线 | ✅ | seq 由中枢分配、`asOfSeq` 快照、`after` 补发、慢消费者补发、`0041_session_last_preview` 隐私屏蔽预览 + `OpenBody.privacy` 建聊直设、`0045_sse_replay` Postgres 持久化 SSE 断线重连续传（`reset`/`gap`）；压测 2 万事件约 5 万/秒（内嵌库，关 fsync） |
| 中枢：文档写入管线 `commit()` | ✅ | 五层校验、`W_SHARD_PATH` 非阻断警告、变更集、撤销、指南已读、审批令牌、`doc_written` 进时间线、中文分词（nodejieba，无分词库时诚实回退 `mode: 'substring'`）、Obsidian 25 MiB 原子预览/导入/撤销、`0043` `pgvector` RRF 混合检索与 `backfill-docs.ts`、`_private/`→`sealed/` `agent_access='none'` 隔离、`vault.ts` `inScan` 并发同步修正、`0061_document_assets` Vault 二进制图片资产存储/按需摄入/双向落盘镜像（`GET/POST/DELETE /api/v1/docs/assets*`）与 `.html`/`.htm` 文档全管线（免 frontmatter 校验、纯文本 FTS/摘要、目录结构/移动/撤销、Agent 指南与 `system/` 锁）、`GET /api/v1/search/global`、`POST /api/v1/candidates/batch-decide`、`GET/POST /api/v1/digest/weekly(/export)` |
| 中枢：答案接口 | ✅ | `POST /sessions/:id/answers`，幂等、`E_OUTCOME_UNKNOWN` 不自动重试 |
| 中枢：Web Push 后台推送 | ✅ | 零依赖 `node:crypto` P-256 + RFC 8292 ES256 JWT + RFC 8291 `aes128gcm`、`0039_web_push`、安静时段/订阅过滤/去重/`410` 清理、SSRF 防护（禁凭据+`redirect:'error'`）；`iter2-push.test.ts` PASS |
| 中枢：内容寻址附件存储 | ✅ | `0040_attachments`、SHA-256 原子落盘去重、`pg_advisory_xact_lock` 消除 `save()`/`purgeExpiredAttachments()` TOCTOU、25 MiB 独立插件上传、`anyAuth` 下载（`nosniff`+CSP）、`deliver()` 转正与 GC；`iter2-attachments-preview.test.ts` PASS |
| 中枢测试总数 | ✅ | 434（`typecheck` 0 错，全量 434/434 PASS；含 `mcp-*`、`commands-and-modes`、`projects-m1`/`m3`、`vault-race` `AsyncLocalStorage` 重入、`extract`/`monitor-tools`/`chief-wake-policy` Round-4 回归与全部历史测试） |
| 回合回收（设备运行时重启） | ✅ | `node.hello.meta.bootId` + 离线重连对账：新 bootId 时把 running/waiting 会话 `turn_ended{aborted}` + 取消 pending + notice；同 bootId 不动；core 228、node 102P+1S、e2e 40 |
| 设备节点 | ✅ | 174P+1S（`dsh-host` 跳过）；新增 MCP 探测/同步（`mcp-probe`/`mcp-sync`）、斜杠命令与模式（`commands-and-modes`）、SSH 远程附件暂存；假 CLI 端到端与多适配器附件投递 |
| 桌面 IPC | ✅ | `desktop` 单测 72/72（新增 `model-gateway.test.cjs`、`gateway-keepalive.test.cjs`、`local-bot-host.test.cjs`、`setup-dsh-and-dedupe.test.cjs`，覆盖多模型网关探测/Responses API、网关保活、本机 Bot 宿主、`machineFingerprint` 同机去重与 `dsh` 防误注册、通用 Shell/SSH/SCP 配置助手、桌宠与单架构 PG 瘦身）+ `anywhereai://` Deep Link 协议注册 + 216 MB DMG 深度瘦身 |
| 摘要簿业务逻辑 | ✅ | 每轮仅存最终回复、脱敏、隐私标记、可插拔摘要器、中英检索、新鲜度；`pullFromDevice` 已实现并在设备重连 `onDevice(deviceId, true)` 时自动触发（`chief/service.ts:137`） |
| 总管工具（中枢侧 MCP、账本、看板、唤醒事件、`agent_ask` 降级阶梯） | ✅ | 统一 MCP 注册表/凭据加密/OAuth/SSRF/中继（`0047_mcp_servers.sql`）+ 项目机制工具（`project_*` / 原子 `project_dispatch` / `project_todo_add` / 监控员 13 只读 MCP 工具）+ `pack_*`/`todo_launch`、`commit()` Stage C `E_AGENT_TODO_DONE`、每 Agent × 设备权限校验与确认卡 |
| 总管桥接插件 `anywhere-bridge`（dsh 侧，`agents/`） | ✅ | 161 测试（含 `UnifiedMcpBridge`、`project-bot-policy`、命令/Plan 模式与附件投影、监控员 13 工具策略、`platform-prompt` 契约）；对 dsh/ds-bot 集成点逐条标 CONFIRMED/WRONG/UNVERIFIED（见 `agents/INTEGRATION.md`） |
| 摄入、外部调度、飞书/CalDAV 同步 | 🟡 | 外部日历双向同步已落地（`0044_calendar_sync`：ICS `304` + CalDAV `If-Match`/`412` + 飞书 Calendar v4 + SSRF/默认环回拦截 + 冲突卡）；P2+ 外部任务摄入/调度仍待后续 |
| 真 fork（Claude/Codex） | ✅ | Claude 用持久 JSONL 克隆到新 UUID（等效 `--fork-session` 新身份），Codex `thread/fork`；均走 hub fork + 历史克隆；Claude 已真实 hub fork 验证 |
| 子智能体树渲染 | ✅ | 工具行下可折叠分组，运行中展开；不让子智能体结束根回合 |

### 3.2 前端
| 项 | 状态 | 说明 |
|---|---|---|
| 首页（块结构文档 `system/home`，手机 `system/home.mobile`） | ✅ | 只读；设置里「首页」入口让 Agent 定制；Iteration 1 打通实时状态胶囊、`WidgetInbox`、`WidgetAgents`、`WidgetRunning`（`useLiveTasks` + `useExtractionInbox` + `useLiveInbox`）；Iteration 6 新增 `WidgetWeeklyDigest`（本周 AI 沉淀与静默信源提醒、一键导出周复盘、Live 模式动态解析总管 `ses_*` 「让总管写周复盘」） |
| 文档就地编辑（实时预览，`web/src/pages/docs/LiveDoc.tsx`） | ✅ | 点块即编辑（标题/段落/图片/列表/待办/引用/表格/代码），支持标准 Markdown 图片（`![alt](src)`、相对 `./`/`../`、尺寸提示）与 Obsidian 双链图片（`![[path]]`/`![[basename|alias|width]]`）经 Bearer 鉴权 `blob:` LRU 渲染、灯箱缩放（`DocsImageLightbox.tsx`）及粘贴/拖拽/工具栏上传落盘；新增 `.html`/`.htm` 文档全宽隔离沙箱预览与分屏源码编辑（`HtmlDocView.tsx`，默认禁脚本、不组合 `allow-same-origin`、自动内联 Vault 图片为 `data:` URI、保留 `#anchor` 目录、可选启用交互脚本、新建/上传/下载/全屏）；待办渲染态勾选与 `<!-- todo/event/agent -->` 注释保留；800 ms 防抖保存与 Myers `merge3` 自动合并。`live-edit` 15/15、核心文档/资产/HTML 集成测试 33/33、桌面 1280px + 手机 390px 真实中枢 Chromium E2E 全通 |
| 文档系统（子项目嵌套、真实目录、飞书风格侧边栏、原子移动与大纲） | ✅ | 2026-11-28 全面重构 + Iter 4 迁移与检索：项目树单一事实源（最多 3 层子项目、`tasks project=self` 子树聚合、首页「项目推进」仅显示顶层项目）、项目/研究解耦（`projects/` vs `knowledge/papers/`）、`document_folders`/`document_redirects` 与 `POST /api/v1/docs/move`（单事务重写全库双链+一键撤销）、1:1 真实目录飞书风格侧边栏、Obsidian `.zip`/目录一次性迁移导入器（`ObsidianImportModal` + 零依赖 `zipReader` + `DataPrivacy` `sealed` 隔离与只读查看）、混合检索模式标签（Semantic+Keyword / FTS / Exact text match） |
| 待办/日程 Markdown 化 | ✅ | |
| 预设包（4 套）、`AGENTS.md` 常驻指南、`customize-docs`/`docs-structure`/`restore-pack` skill | ✅ | `web/src/{lib/presets,presets/*}.ts` 统一转为 `@anywhereai/docs/presets` 薄 shim（单一事实源）；`check:presets` 59/59 覆盖 4 套预设包 × 中英全文档类型校验 |
| 对话页（事件模型、输入框、斜杠/@/语音、内置 Agent 选模型） | ✅ | 演示与实时模式均已打通：QueueDock 单条编辑/撤回/Steer（不误杀运行中回合）、Composer `after_turn` 排队按钮与 `Alt+Enter`、`/compact` 忙碌/不支持拦截；0-Agent / 未绑定设备 CTA 直达设置 |
| 实时模式（设置 › 服务器/设备、SSE、文档写透、冲突弹窗、重试） | ✅ | `live-api` 123/123、`live-integration` 30/30、`bugfix-browser-qa` 28/28、web 单测 20/20、`docs-ui` 3/3、`live-edit` 11/11、Iteration 4 陌生人冷启动 E2E `12/12 PASS`、Iteration 5 4 画像 E2E `23/23 PASS`、Iteration 6 4 画像 E2E `19/19 PASS`（`Cmd+K` 全局命令面板 + `#/calendar/sync` 深链 + IME 护栏、收件箱低风险批量分诊/逆序撤销/安全键盘流 `j`/`k`/`x`/`a`/`Enter`/`Backspace`/`Escape`、首页每周回顾 `WidgetWeeklyDigest` 与静默信源提醒）；默认演示模式不变 |
| 审批/提问 dock 在实时模式 | ✅ | 幂等键、结果未知须换新键、快照未知类型降级为通用卡；`LiveInbox` 深链防轮询劫持；4 画像 E2E 验证 |
| 附件（演示与实时模式） | ✅ | 内容寻址 + XHR 带进度上传 + `AbortController` 移除/卸载即时取消 + `2 MiB` 粘贴前置拦截 + `>2048px` WebP 压缩 + `blob:` LRU 安全渲染（DOM 零 Token 泄露）+ `Composer`/`DraftSession` 纯附件发送/重试/错误态；4 画像 E2E 验证 |
| 后台 Web Push 推送（浏览器 / PWA） | ✅ | `web/public/sw.js` + `webPush.ts` + `Settings > Notifications` 订阅/类别过滤/测试推送 + `aa:navigate` 点击直达（桌面 Electron 与 Capacitor 原生壳自动屏蔽，iOS Safari 单次安装引导） |
| 手机端 iOS 改版（2026-11-25） | 🟡 | 底部标签：首页/收件箱/对话/文档/更多；大标题、磨砂栏、分组列表；会话页全屏推入（无标签栏）、左边缘右滑返回；输入框 16px + 设置面板；提问/审批为浮动提示 + 底部面板；`visualViewport` 键盘适配；Iteration 1 恢复胶囊底栏与 ≥44px 热区；Iteration 2 补齐 `lastPreview` 会话摘要（四层+前端双层隐私屏蔽）、暗黑模式对比度与 `StatusBar`/`theme-color` 同步、`ScanCode` 守卫/粘贴/`anywhereai://` 深链与 `npx cap sync`，`mobile-ux-qa` 41/41、`bugfix-browser-qa` 28/28、4 画像 E2E 23/23；未测真机与 Xcode/Gradle 原生二进制编译 |
| 品牌与图标（2026-11-26） | 🟡 | 新 logo（丝带 A + i 点）已替换 Web/桌面/iOS/Android 图标，`scripts/make-brand-icons.py` 由母版生成；40 个自有线条图标（`ui/icons.tsx`），星星图标已全部去掉；Iteration 5 修复 Android 自适应图标透明前景安全区（`mdpi`–`xxxhdpi` `out66=0` + `<monochrome>` XML + 移除 Bugdroid）并校验 macOS `.icns` (`iconutil`) + arm64 `.dmg` (`hdiutil verify`)；未测 Android Gradle / iOS Xcode 原生编译 |
| 右侧检查器（Orca 右侧工作台） | ✅ | 纯 Orca 右侧边栏（彻底移除 DSH `dsh-sidebar.cjs` / `DshSidebar.tsx` / `StartTab.tsx` 与双顶栏冲突）；顶部单一活动栏（文件/改动/子智能体/终端/浏览器）；Orca 多级懒加载文件树 + 名称过滤/隐藏文件开关/A·M 会话状态标 + 内联文件预览；Orca 子智能体卡片流/嵌套竖轨 + 详情下拉切换器 + Continuable 续聊；QA 13/13 与浅/深色 2x Retina 截图复核 |
| 素纸极简（Alabaster Atelier）全端 UI 与轻量化排版（2026-11-28） | ✅ | 暖素纸/纯白/暖炭黑双主题 Token、桌面 `56px` 侧轨 + 手机悬浮磨砂胶囊底栏、会话列表 `224px` 左对齐 + `12.5px` 轻墨分层、全站 UI 控件统一 `font-weight: 400` 去加粗；桌面+移动 Retina 实拍核验与构建脚本全通 |

### 3.2b 2026-11-22 缺陷修复轮 + 工作区轮（已入库）
| 项 | 状态 | 说明 / 验证 |
|---|---|---|
| 模型/思考强度（所有 Agent） | ✅ | 协议目录 + 设备适配器真实目录 + `PATCH /sessions/:id` + Web 双下拉；e2e #32、browser-QA #1 |
| 项目目录/新建项目（多设备） | ✅ | 新建会话对话框（设备→Agent→项目→权限）+ 原地 `cwd` PATCH；browser-QA #3 |
| 工具参数不再是空 `{}` | ✅ | `parseToolInput` + 生产端真实参数；e2e #35、browser-QA #2 |
| 非对话事件渲染 | ✅ | session.state/goal/input.state + unknown 兜底 + 子 agent notice/retry；live-api 纯函数 + browser-QA #2 |
| 提问/审批进收件箱 | ✅ | `GET /inbox`（事件重放）+ inbox 页 live 答案；e2e #34、browser-QA #5 |
| 会话标题 | ✅ | 首条消息自动命名/引擎标题采纳/手工重命名；e2e #33、browser-QA #4 |
| 总管可对话（全新/丢会话） | ✅ | ensure + `node.session.list` 核实 + 发送时重开重试；core bugfix 测试、browser-QA #6 |
| 设备离线不再进总管对话 | ✅ | presence 落表 + Chief 事件删除；e2e #36 |
| 总管访问本地电脑 | ✅ | 设备工具（read/act/control）+ MCP `device_*` + tier 门禁；e2e #37 |
| 待答提醒（系统通知 + Dock/导航徽标） | ✅ | 全局 `usePendingNotifications`（每请求一次、7 天/500 条上限）+ Electron `aa:notify`（点击进 inbox）+ 实时待答徽标；**后台可用**：轮询不再受 visibility 限制、桌面壳关掉 Chromium 后台节流、seen 存 userData 文件（`pending-seen.json`，避免随机 loopback origin 导致 localStorage 每次清空）；live-api 检查、bugfix-browser-qa「通知 + 徽标=1」、真机后台验证（Finder 前台时 25s 内写入 seen） |
| 收件箱回答反馈 | ✅ | 回答成功 toast「已回答，已同步给 Agent」；卡片新增「打开会话」；离线/冲突/未知结果 inline 文案 + 重新核对；bugfix-browser-qa 断言 toast；真实链路（dsh + chief 的提问→回答→Agent 继续）已复核 |
| 工作区（DSH 对齐） | ✅ | 新建会话直达设备默认工作区；输入框旁工作区菜单（设备本地 recent）+ 目录浏览器（打开/新建文件夹）；删除「此电脑」与「…」；e2e #38、browser-QA workspace 检查 |
| 新建会话 = 草稿页 | ✅ | `#/chat/new~<agent>` 草稿页（居中 Composer + 工作区/模型/权限），**不创建**任何会话、不进左侧列表、不发 `node.session.open`；该页再点新建无响应；首条消息发送即用客户端 `ses_` id 进入真实会话（乐观行/气泡/工作中计时，无「正在打开」中间页），后台 `POST /sessions` 并入列表；打开失败回退草稿并还原消息，打开成功但投递失败则回填该会话输入框并清除乐观发送；客户端 id 由服务端校验且同 owner 重试幂等；live-api 83、browser-QA 8 PASS；PR #2 合并并补测 e2e 27/27 |

### 3.2c 信息源监控管线（已入库）
| 项 | 状态 | 说明 / 验证 |
|---|---|---|
| 数据模型 | ✅ | `migrations/0019_source_extraction.sql`：windows / runs / candidates / proposals / acceptances / policies / agent_tool_policies / chief_notices，`device_tokens.agent_id`、`pairing_codes.agent_id` |
| 切窗与队列 | ✅ | 静默 10 分钟 / 50 条 / 会议结束即窗；`claimWindow` 原子领取 + 处理超时回收（bot 模式） |
| 窗口独立会话（worker sessions，2026-11-28） | ✅ | 每窗一个独立 DSH 原生会话（平台会话 `worker=true`，仅监控员 `server-bot`）：领取时建会话、完成即归档、并行度 `AA_MONITOR_WORKER_CONCURRENCY`、投递注上窗水位+候选摘要；归档 sweep 幂等、设备离线留待重试；详见 `docs/backend/monitor-worker-sessions-2026-11-28.md`。验证：extract 16/16、bots 10/10、monitor-tools 5/5、migrations 3/3、真实 DSH 运行时探针 PASS（独立回合 / MCP 双挂载 / 墓碑 E_SESSION_ARCHIVED） |
| 文档结构 + 相似提示 | ✅ | `extract/structure.ts` 统一构建「文档库概况」（目录用途 + 文档摘要/状态/章节 + 未完成待办预览，确定性 hash 可缓存）+ FTS 与段落级相似提示（仅作展示/上下文参考，不再按 Bigram 自动抑制候选）；**已彻底移除 `vault_map/vault_search/vault_read` MCP 工具** |
| 候选三分流 + 两段审批 | ✅ | doc_patch/todo → 批准后走唯一 `commit()`（作者 `extract`，变更集可撤销）；**task → 发 `task_candidate` 唤醒 Anywhere → 强制先查 Vault 文档上下文 → 自己直接执行（`candidate_resolve(outcome="done")`）、加入待办（`candidate_to_todo(..., apply=true)` 或直接写 Vault + `candidate_resolve(outcome="todo")`）、高风险/需专职 Agent 时 `proposal_create` 等用户批准、已处理则 `candidate_resolve(outcome="dismissed")`；不再做 Bigram 自动抑制** |
| 分级审批 | ✅ | L1 全部批准（默认）/ L2 只追加自动写 / L3 全部自动写（需显式确认），`system/AGENTS.md` 永不可写 |
| 模型 worker | ✅ | OpenAI 兼容 `/chat/completions`；初筛可关；预算与重试；未配置模型时明确 `E_ANALYSIS_UNAVAILABLE`，不伪造 |
| 监控员 Bot（同源） | ✅ | 与 Anywhere 同一运行时、同一模型/API（无需 core 单独配模型）；**与 Super Agent 统一用原生文件工具（`read`/`glob`/`grep`）读本地 Vault，但通过三重防线强制只读**（`tools.restrict` 仅保留原生只读工具、`setSandboxMode(session,'read-only')`、`tools/pre-execute` 拒绝一切写/执行工具 + 独立 `monitor` 系统契约）；MCP 仅留 `source_window_get`/`source_query`/`source_windows_list`/`candidate_write`/`window_skip`/`notify_anywhere`（6 工具显式白名单 fail-closed）；每窗投递与 `source_window_get` 预带完整文档库概况与相似条目；Super Agent 每轮首步通过 `GET /api/v1/chief/vault-overview`（ETag/304 + `anywhere-vault` 快照）同步感知文档库状态 |
| 一键部署 | ✅ | Chief 宿主启动自动自举「监控员」（`ensureMonitorBot` + `POST /api/v1/chief/monitor-bot` 自签发受限令牌并写入 5 工具策略），同时保留手工脚本 `ops/provision-monitor.mjs` |
| HTTP + UI | ✅ | `/candidates`、`/proposals`、`/acceptances`、`/sources/:id/analysis`、`/sources/:id/policy`、`/agents/:id/tool-policy`、`/monitor`；收件箱三类卡 + 「等 Anywhere 评估」+ 来源分析区；**监控员只在信息源页可见（`auto` 模式正确解析在线状态），对话页按 UI/wire 双 ID 过滤监控员及其会话，设置页与 `DELETE /bots/:id` 禁止误删内置监控员** |
| 测试 | ✅ | `server/core/test/extract.test.ts` 13 项（真实 HTTP + embedded PG + 假模型 HTTP）：含自动自举令牌轮换、`auto` 模式 DS-Bot ID 解析、`candidate_write` Schema 暴露 + 校验失败保窗可重试 + 紧凑微信待办、取消 Bigram 抑制验证、以及 `task_candidate` 先查文档唤醒 + `candidate_resolve` + `candidate_to_todo(apply=true)` + 陈旧唤醒丢弃；`agents` 99/99、`web/scripts/live-api.mjs` 105/105 PASS |

### 3.2d 多 Agent 统一适配与高流畅度全栈重构（2026-11-26，借鉴 `stablyai/orca` MIT，已入库）
| 项 | 状态 | 说明 / 验证 |
|---|---|---|
| 协议收口与边界防护 | ✅ | `@anywhereai/protocol` 补齐 `doc.write`/`server`/`rawTool`/`outputTruncated`/`cancelled`、修 `web-bridge` 丢 `server`、细粒度 `AgentCapabilitiesSchema`、新增 `boundText()` / `ProviderTimelineEvent` / `classifyFailure()`；207/207 PASS |
| Core Hub 缺陷与实时推送 | ✅ | `0032_session_perf_and_ledger.sql` 消除 `last_turn_reason` 相关子查询、修复 `answer_ledger` 失败锁死（`failed` 可同键重试）；全局 SSE 新增 `device_presence` 与 `reset`；264/264 PASS |
| 设备节点运行时基础设施 | ✅ | POSIX 进程组监督器（`spawnSupervisedProcess`）、崩溃所有权日志（`ProviderOwnershipJournal`）、`ProviderTimelineAssembler`（128KiB 输出封顶 + 退出自动取消挂起请求）、`TranscriptReadCache`；5/5 PASS |
| Claude Agent SDK 适配器 | ✅ | 接入 `@anthropic-ai/claude-agent-sdk`，支持 `NEVER_AUTO_APPROVE_TOOLS` 强拦截提问/计划退出、真实动态模型/实时切模型/切权限/`getContextUsage()`、异步 JSONL fork；测试 shim 自动降级流式子进程 |
| Codex 共享 App-Server 池化 | ✅ | `CodexSharedServerPool` 单池复用（60s 空闲回收 / 1.5GiB RSS 排空上限）+ 修复 6 项缺陷（去中文硬编码、子线程安全归属、显式 `E_CODEX_RESUME_FALLBACK`、`steer` origin 透传、`suggestTitle` cwd、有界输出与失败分类）；node 129P+1S |
| 通用 ACP Peer + 17 Agent 注册表 | ✅ | `AcpJsonRpcPeer`（16MiB 超长行定点拒单、32MiB 背压队列、`$/cancel_request`）+ 17 种内置 Dialect（OpenCode/Grok/Cursor/Kimi/Copilot/Hermes/Qwen/CodeBuddy/Kiro/Goose/Cline/Devin/Droid/OMP/Auggie/Kilo）+ `desktop/src/setup.cjs` 自动扫描启用；5/5 PASS |
| 前端 Orca 引擎与流畅 UI | ✅ | 意图感知 Autoscroll、共享 rAF 输入优先 Reveal、`remend` 分块零重解析 Markdown、`@tanstack/react-virtual` Flow Spacers 虚拟化、WeakMap 缓存 Turn Diff Rollup、防误触审批、实时 Steer / QueueDock / 真实 Context Usage / `device_presence` 实时刷新 / Chat↔Terminal 无损接管；web 引擎单测 6/6、`chat-presentation` 17/17、`scroll-stability` 桌面/Bot 各 8/8 |
| Orca 模块化渲染器 + O(1) 增量缓存 + 统一工具映射 + 手机端流畅度大改 | ✅ | `canonicalizeToolStart`/`parsePatchToDiffs`/`boundText` 统一协议/DSH/Claude/Codex/17 ACP；`Timeline.pushDelta` + `TranscriptFolder` COW O(1) 增量投影 + `sessionStore` 静默 5 回合分块与 0ms 热切；`web/src/features/orca-chat/`（`OrcaTranscript`/`OrcaMessageRow`/`OrcaToolRun`/`OrcaRichText`/`OrcaMessageRail`/`OrcaJumpToLatest`/`OrcaDockedTaskList`）替代 835 行单体 `Transcript.tsx`，保留 Bot 个人皮肤；实测：protocol 190/190、agents 87/87、node 适配器 27/27、web `chat-engine` 6/6 + `live-api` 104/104（热切 0.13ms）、真实 Chromium `chat-presentation` 17/17、`scroll-stability` 桌面 8/8 & Bot 8/8、`history-chunk-qa` 5/5、`inspector-browser-qa` 13/13、`mobile-ux-qa` 29/29；已上线 `<your-server>` (`orca-overhaul-nov26`) 与本机 `AnywhereAI.app` |

### 3.2e 首页待办与手机会话（2026-11-26，PR #5 已合并入库，未部署）
| 项 | 状态 | 说明 / 验证 |
|---|---|---|
| 首页文档变更秒级同步、不闪屏 | ✅ | 客户端缓存最后一次被中枢接受的整库正文（`docSync.cachedLibraryBodies`），冷启动直接画真实首页，`hydrate()` 只替换变化的文档；文档 SSE 改为中枢每 15 秒发 `event: ping`，客户端 40 秒无流量即重连，联网 / 回到前台立即重连，退避上限 5 秒。`e2e/home-sync-qa.mjs` 14/14：中枢提交后 14–227 ms 出现在首页、部件不重挂载；慢网刷新空列表帧 85→0；断网 12 秒恢复后 3.8 s→0.2 s |
| 待办详情 + 在线派活 | ✅ | 首页点待办标题打开 `TodoDetailSheet`（标题 / 说明 / 验收条件 / 关联文档 / 优先级 / 截止日期 / 由谁来做），沿用已有 `notes` `accept` `links` `launch.agentId` 字段写回 Markdown；实时模式「▶ 开始」不再只弹提示，而是真开设备会话并把详情写进第一条消息（新增优先级一行）。修共享 `Segmented` 按钮缺 `type="button"`（在表单里会提交）。`e2e/todo-detail-qa.mjs` 14/14（桌面 + 390px，真实中枢 + DeviceNode + 假 Claude CLI） |
| 手机会话区 | ✅ | 对话列表去掉标题上方空白栏，新建按钮并入大标题行；输入框外的磨砂色块和顶线去掉；会话视口缩小（键盘弹起、输入框变高）时消息整体上移；Bot 回合在手机上改成单层气泡；会话内间距统一为消息间 12px、消息内 6–8px、时间分隔上 14 下 8；输入时去掉底部安全区留白。手机首页同样去掉问候语上方的空白栏（状态栏遮罩改为滚动区内的粘性块），卡片间距 22→14px、日程行 48→44pt、项目和文档行去掉圆角分隔线，首张卡片上移 48px。会话设置（模型 · 强度 · 权限）从输入框上方单独一行改为输入框内麦克风旁的图标按钮。手机 App 接入 `@capacitor/keyboard`（`resize: none`）：键盘弹起 / 收起时 iOS 不再滚动整个 WebView（原来整页先漂出去再弹回来），外壳按 `keyboardWillShow` 给出的键盘高度随键盘一起变高 / 变矮，并隐藏 iOS 输入框上方的 ↑↓✓ 工具条。`mobile-ux-qa` 39/39（共新增 5 项）；iOS 模拟器录屏逐帧确认开合键盘时导航栏不动、输入框始终贴在键盘上方；iOS 26.5 模拟器（iPhone 17，Capacitor 应用）实测软键盘弹起后最后一条消息在输入框上方 |
| 审批附带回复 | ✅ | 审批卡（收件箱 / 会话内 / 手机抽屉同一组件）加「回复（可选）」；`POST /answers` 新增 `message`。Claude CLI/SDK 拒绝时作为原生拒绝理由，Codex 旧版 `denied{rejection}` 写进 rejection；其余情况中枢在审批后把回复作为该会话下一条用户消息发送（按答复幂等键去重，失败不回滚审批，返回 `reply: native/message/failed`）。原生送达的回复记录在 `app_resolved.message`，会话里显示「你的回复：…」。顺带修收件箱答复状态按 `requestId` 单独计键导致不同会话同号请求互相串状态。core answers 21/21（新增 3）、node 133（132 通过 + 1 跳过）、`e2e/approval-reply-qa.mjs` 6/6 |

### 3.3 待办清单（按优先级）
1. **接线与实时闭环**：Iterations 1–6（首页/急停/队列/收件箱重试、VAPID Web Push 后台推送、实时附件、移动端预览/暗黑/`cap sync`、`Settings > Autonomy`/权限矩阵/`SessionConfirmCard`、`calendar_soon`/`pack_*`/`todo_*`、`LiveDoc` 多段 `merge3`、`W_SHARD_PATH` 警告横幅、Obsidian 导入/撤销、`pgvector` RRF 混合检索/回填、`OpenBody.privacy`、陌生人冷启动全链路审计 `12/12 PASS`、外部日历双向同步 ICS/CalDAV/飞书、Postgres 持久化 SSE 断线重连续传、arm64 DMG 与 Android 自适应图标修复、`Cmd+K` 全局命令面板、收件箱批量分诊与安全键盘导航、每周回顾与静默信源提醒及 4 画像 E2E `19/19 PASS`）均已落地；后续（Iteration 7）聚焦 P2+ 外部任务自动摄入与跨设备调度、`anywhere-bridge` 真实 LLM 联调、跨 OS 原生发行与外部 `pgvector` 运维化。
2. **端到端冒烟**：设备节点（假 CLI）＋中枢＋前端已由 Iteration 1–6 4 画像真浏览器 E2E（17/21/33/12/23/19 PASS）及 `iter3-worker-e2e.test.ts` 全面验证；原生 `pgvector` 扩展实例实跑 `0043` 迁移与跨 OS（Windows/Linux/Android APK/iOS Xcode）原生构建待对应环境就绪时专项核验。
3. （已完成）子智能体分组渲染与重连 `digest_pull` 自动触发（`chief/service.ts:137`）。
4. 桌面钥匙串与多端凭据：`window.aaSecrets` 已基于 Electron `safeStorage` 在 `desktop/src/{main,preload,setup}.cjs` 落地；Web/PWA/Mobile 令牌仍存 `localStorage`。
5. （已完成）`packages/docs` 补齐 `W_SHARD_PATH` 非阻断警告通道与 `scripts/backfill-docs.ts` 回填 CLI；`server/core` 历史 18 条测试 `typecheck` 错误已清零（`0` 错）；Iter 4 目录 `doc-access` 404、`vault.ts` `inScan` 竞态与 CJK 回退诚实汇报均已清零。
6. P2：总管桥接与摘要簿；真 Postgres16＋`pgvector` 扩展环境专项实跑 `0043` 向量检索（`scripts/check-pgvector.ts` 已就位）；Windows/Linux 原生打包与 Android/iOS 原生二进制编译待对应构建宿主核验。

## 4. 最近变更（新的写在最上面；每次提交加一行）

| 日期 | 提交 | 摘要 |
|---|---|---|
| 2026-12-03 | （本次） | 全栈网络韧性、多模型网关直连、严格手工导入外部会话、设备去重与服务端部署升级：1）多模型网关与配置：`desktop/src/model-gateway.cjs`、`agents/runtime/models.mjs` 与 `web/src/pages/settings/{modelGateways.ts,QuickApiModal.tsx,ModelConfiguration.tsx}` 支持主流 OpenAI/Anthropic/Responses/OpenRouter 网关 URL 归一化、分页拉取模型目录、多模型持久化与向总管全量同步，并在 `bootstrap-agent.cjs` 支持 Responses wireApi；2）网络韧性与流式断线自愈：`server/core/src/hub/{hub,link,fanout}.ts` 与 `config.ts` 新增设备断线宽限期（`AA_DEVICE_OFFLINE_GRACE_MS`、`waitForDevice`/`ensureDeviceOnline` 与 `isOnlineOrReconnecting`）避免瞬时抖动闪断离线，`node/src/link/client.ts`、`web/src/lib/api/{clientStream,documentStream,stream,streamClock,client}.ts` 与 `web/src/features/live/` 强化 SSE/WS 心跳检测、前后台恢复与断隙重连（新增 `network-resilience.test.ts`、`link-resilience.test.ts`、`network-resilience-and-input.test.ts`、`sse-resilience.test.ts`）；3）外部会话严格手工导入与远程 FS 增强：`node/src/discovery/`（`baseline`/`claude`/`codex`/`codex-desktop-sync`/`transcript-import`）、`node/src/remote/ssh-remote-fs.ts` 与 `web/src/features/chat/ImportSession.tsx` 彻底杜绝自动同步未导入外部会话并完善按需导入/标题写回与远程文件系统，同时修正 `node/test/e2e.test.ts` 对 `ClaudeAdapter` 未落盘 fork 返回 `E_NO_ENGINE_REF (fork_not_persisted)` 的断言；4）桌面与部署：`desktop/src/{setup,desktop-pet,server-provisioner,main,preload}.cjs` 落地 `machineFingerprint` 同机离线重复设备自动清理、禁止将内置 `dsh` 注册为普通设备 CLI、已有同服配对复用与本机网关保活（`gateway-keepalive`/`local-bot-host`/`setup-dsh-and-dedupe` 夹具脱敏）；`ops/{install-server.sh,build-server-bundle.mjs,nginx-anywhereai.conf}`、`docs/AGENT_INSTALL.md` 与 `.github/workflows/release.yml` 增强公网 IP/Nginx 反代检测与安装诊断。验证：全工作区 build、`protocol` 256/256、`core` typecheck + PG 41/41、`node` 58/58、`agents` 204/204、`desktop` 72/72、`web` `check:i18n` + `check:presets` 59/59 + 276/276 + `build`、`bash -n ops/install-server.sh` 与隐私扫描全通。 |
| 2026-12-03 | b6776bd | 桌面安装包深度瘦身（DMG 419→216 MB，解包 1.5 GB→696 MB）与全栈最新迭代同步发布：1）桌面瘦身：`desktop/runtime-package.json` `overrides` 统一锁定 `zod@4.6.7`（消除 58 份嵌套 `zod@4.4.3`，省 ~205 MB + 减少 2.2 万个文件）与 `node-pty@1.2.0-beta.15`（消除 63 MB 双份拷贝），`desktop/scripts/runtime.mjs` 裁剪 `node-pty`/CUA/`pi-tui` 跨平台预编译与 73.5 MB Windows `.pdb`、剥离 DSH 废弃浏览器资产（`dsh-experimental-inspector/lib/devtools` 25 MB、`dsh-web-frontend/dist` 5.7 MB、97 个 `lib/client*.js` 2 字节占位省 26.6 MB），`desktop/scripts/pg-dedupe.cjs` 与 `after-pack.cjs` 新增 `thinEmbeddedPgBinaries`（`lipo -thin` 剥离 `@embedded-postgres` 112 个通用二进制无用架构再省 66 MB），`desktop/package.json` 去除冗余 `Resources/node/dist` 并更新 `verify-package.mjs`；2）后端与服务端：`node/src/adapters/{claude-sdk,claude,index,types}.ts` 与 `server/core/src/{hub,store}/` 增强 Claude SDK/stream-json 与真 Fork（含运行中会话已完成回合立刻 fork、`upToAt` 边界与 `parentSessionId` 继承），新增 `agents/runtime/chief-lifecycle.mjs`（早期配对与原子心跳状态）并升级 `agents/runtime/device.mjs`、`server/core/src/chief/routes.ts`、`ops/install-server.sh` 与 `ops/anywhereai-chief.service`；3）桌面与前端：`desktop/src/{bootstrap-agent,server-provisioner,setup,desktop-pet,main,preload}.cjs` 与 `SetupAgentModal.tsx` 新增配置助手实时中止（`stop()` 立即杀子进程并修复历史）与动态进度（`update_setup_progress`）、桌宠 macOS `floating` 窗口层级与失焦收起修复、`setup-chief-sync` 同步测试；`web` 新增非阻断今日页新手清单 `StarterChecklist.tsx`、`projectModelDefaults.ts` 并重构 `ProjectModal.tsx`/`DraftSession.tsx`/`Onboarding.tsx`/`Shell.tsx` 及双语文档与 README。验证：全工作区 build、`protocol` 256/256、`core` typecheck + `chief-model-config`/`fork` 8/8、`node` 18/18、`agents` 203/203、`desktop` 55/55、`web` `check:i18n` + `check:presets` 59/59 + 262/262 + `build`、`bash -n ops/install-server.sh`、单架构 PG 启动、`node-pty` PTY 启动、无头 DSH 真实启动 `/api/bot state 200` 与隐私扫描全通。 |
| 2026-12-03 | 5122560 | 全面升级配置助手 Agent 能力并改为纯对话无表单体验：1）`desktop/src/server-provisioner.cjs` 与 `setup.cjs` 新增通用 `runSshCommand`（支持别名/IP/密码 `SSH_ASKPASS`/私钥文件/粘贴私钥/默认 `ssh-agent` 与 `sudo -S`/`sudo -n`）及 `uploadFileToServer`（`scp -P` 上传并复用同一套认证上下文），并在 `validateServerInput` 支持省略密钥时自动走 `authMode: "agent"`；2）`desktop/src/bootstrap-agent.cjs` 新增 `run_local_shell`（继承 `buildLocalTerminalEnv` 完整 PATH）、`run_ssh_command`、`upload_file_to_server`、`read_local_file`、`write_local_file` 5 项通用工具，移除 `request_secret_card` 与 `request_install_confirm` 弹窗卡片门禁，允许在对话中直接接收密码/私钥/Token，`connect_client_and_sync` 兼容 `deviceCode` 与 `clientToken`，`scan_local_env` 与系统提示词注入真实 `GITHUB_REPO`/`RELEASE_BASE_URL` 并强制要求向用户索要任何信息时说清「要什么 / 用来做什么 / 去哪获取（附具体步骤）」，同时覆盖私有仓库（本机 `gh` 拉包+SCP 离线装 / 服务器生成 Deploy Key / PAT）与 80 端口 nginx 冲突处理，每轮工具步数上限升至 20；3）`web/src/pages/settings/SetupAgentModal.tsx`、`settings.css`、`web/src/lib/setup.ts` 与中英 `settings.ts`/`common.ts` 移除密码与确认弹窗卡片、升级底部输入框为支持多行粘贴（`Shift+Enter` 换行、IME 保护）的自动增高文本框、为 AI 气泡代码块补齐一键复制按钮（并补齐缺失的 `common.copy` 双语键）及展示实时工具命令摘要。验证：`desktop` 46/46 全通、`web` `check:i18n` + 全量单测 + `build` 全通、Chromium 实拍核验代码块与多行输入框渲染正常。 |
| 2026-12-03 | a0e6306 | 修复配置助手与快捷 API 弹窗被外层 `.modal` 裁切的问题并优化对话视觉：1）`web/src/pages/settings/SetupAgentModal.tsx` 与 `QuickApiModal.tsx` 改用 `createPortal(..., document.body)` 脱离任何祖先 `.modal`（含 `transform: translateX(-50%)` 与 `overflow: hidden`）的包含块陷阱，新增捕获阶段 `Escape` 关闭与点击遮罩关闭；2）`web/src/pages/settings/settings.css` 修正 `.setup-modal-backdrop` 顶部避让标题栏、`.setup-modal-card.is-chat` 改为 `height: min(100%, 680px)`（适配任意窗口高度不再溢出裁切）、为 `.setup-modal-head`/`.bs-composer`/`.bs-bubble`/`.bs-card` 补齐 `flex: none` 与 `.bs-feed`/`.setup-modal-body` 补齐 `min-height: 0`；3）`SetupAgentModal.tsx` 为 AI 气泡增加安全行内代码/粗体渲染，`desktop/src/bootstrap-agent.cjs` 中文提示词显式约束全程使用简体中文回复（消除英文过渡句）。验证：`web` `check:i18n`+全量单测+`build`、`desktop` 44/44、Chromium 1080×680 实拍核验零裁切。 |
| 2026-12-03 | d2e24d8 | 修复桌面端首次引导页（方案 1）布局塌陷并完成两项桌面安装包瘦身（-368 MB）：1）`web/src/pages/settings/settings.css` 与 `Onboarding.tsx` 修正 `.onb.is-landing` 误写 `position: relative` 覆盖 `.onb` `position: fixed; inset: 0` 且继承 `flex-direction: column` 导致首屏内容塌陷在左上角、下半窗漏出底色与顶部工具栏未贴右上角的问题，改为全视口固定画布 + 全宽可拖拽顶部栏（`-webkit-app-region: drag` 与 `--strip-inset-left`）+ `.desktop-onb-center` 将灵猫徽标与主操作区水平垂直居中；2）新增 `desktop/scripts/pg-dedupe.cjs`（配单测 `desktop/test/pg-dedupe.test.cjs`）并在 `desktop/scripts/runtime.mjs` 与 `desktop/scripts/after-pack.cjs`（macOS 正式签名前）双保险执行，按 SHA-256 将 `@embedded-postgres/*/native/lib` 下 17 个字节完全一致的重复 `.dylib`/`.so` 副本（如 3×55MB `libicudata*.dylib`）替换为同目录相对软链（省 160 MB）；3）`desktop/scripts/runtime.mjs` 剥离 `@anthropic-ai/claude-agent-sdk-{darwin,linux,win32}-*` 208 MB 内置 `claude` 二进制（`node/src/adapters/claude-sdk.ts` 始终显式传入本机 `pathToClaudeCodeExecutable`）。验证：`web` `check:i18n`+全量单测+`build` 全通、`desktop` 44/44 通过、`desktop/runtime` 由 1.1 GB 降至 784 MB、实测 `@anthropic-ai/claude-agent-sdk` 导入正常且内嵌 PostgreSQL 16.15 初始化/启动/停机全通。 |
| 2026-12-03 | da36839 | 共享技能目录单一事实源与通用文件/会议/WeFlow 信息源升级：1）新增仓库顶层共享技能目录 `skills/`（`README.md`、`custom-source/SKILL.md`、`scheduled-wake/SKILL.md`），统一替换旧散落路径（删除 `agents/runtime/builtin-skills/custom-source/SKILL.md` 与 `web/src/skills/custom-source.md`），通过 `node/src/skills.ts`、`agents/runtime/builtin-skills.mjs`、`desktop/scripts/runtime.mjs`、`ops/build-server-bundle.mjs`、`ops/install-server.sh` 与 `web/src/lib/skills.ts` 实现全端打包与非破坏性设备级共享技能种子分发（保留用户编辑）；2）新增通用目录/笔记/会议监控桥接器 `bridges/folder-bridge.mjs`（含 `folder-bridge.test.mjs`），升级 `bridges/weflow-bridge.mjs` 与 `node/src/sources/weflow.ts`（忽略占位 `serverId: "0"`、保留引用正文、识别群聊）；3）`server/core/src/{sources,extract,chief}/` 支持通用会议/笔记语义 subject、单主题切窗隔离、会议快速防抖与长文本/标题 MCP 钻取，同步升级 `web/src/pages/sources/`（`importScope.ts`、`SourceSetupModal.tsx`、`sourceGuidance.ts`）及中英 README / `docs/guide/custom-sources*.md`。验证：全工作区 build、agents 全量、bridges 10/10、node `shared-skills`+`weflow-source` 3/3、core `custom-sources`+`extract` 26/26、web `check:i18n`+`check:presets`+全量单测+`build`、`install-server.sh` 语法与隐私扫描全通。 |
| 2026-12-03 | e1950ad | 提交最新全栈迭代并新增真实数据开发联调与发布工作流文档：1）新增 [`docs/DEV_TESTING_WORKFLOW.md`](docs/DEV_TESTING_WORKFLOW.md)，系统设计 L0（洁净沙盒）→ L1（开发版代码 + 真实用户数据独立快照 + `AA_CONNECTORS_AUTOSTART=false`/`AA_EXTRACT_ENABLED=false` 副作用静音）→ L2（侧挂多实例 `AA_SHELL_DATA` + `AA_ALLOW_MULTI_INSTANCE=1` 金丝雀自用）→ L3（签名发版与秒级回滚）四级研发工作流、Web `AA_HUB_PROXY` / Desktop 多实例 / Core 快照（避坑 `src/dev.ts` 退出清目录）/ Mobile 真机联调手册及发版门禁清单；2）后端新增 `GET /api/v1/inbox/completed` 已完成审批/提案/验收历史接口与待办候选分级推送（紧急 L1 穿透勿扰、普通 L2 遵守勿扰、文档补丁 L3 静默，见 `server/core/src/{extract,chief,proposals,notifications}/` 与 `inbox-completed-and-todo-push.test.ts`）；3）前端落地移动端双布局（`MobileLayoutStylePicker` 经典/直达对话模式）、`PhoneKeepers` / `PhoneChat` / `MobileOnboarding` / `ScanCode` 交互升级、`CompletedInboxDetail` 与顶部提醒中心模型升级（含 `docs/frontend/mobile-ux-concepts/` 与 `web/test/mobile-ux-layouts.test.ts`）；4）修复 macOS 托盘弹窗 `skipTransformProcessType: true`（`desktop/src/tray-popover.cjs`），更新 `docs/assets/readme/*` 演示素材与 `scripts/readme-demos/*`。验证：`core` typecheck + build + 29 项新增与核心回归（`inbox-completed-and-todo-push`/`extract`/`chief-wake-policy`/`iter2-push`）全通、`desktop` 42/42、`web` `check:i18n` + `check:presets` + 255/255 + `build` 全通、隐私与密钥扫描零残留。 |
| 2026-12-03 | e0f3472 | 桌面首次配置方案 1 全流程重构 + 服务端 `anywhereai-code` 随时取码/取令牌 CLI + AI 助手直填个人服务器与自主 Debug 能力：1）`ops/install-server.sh` 持久化 `AA_ADVERTISE_URL` 并在所有安装模式（systemd 与轻量容器 supervisor）统一安装 `/opt/anywhereai/bin/anywhereai-code` 及 `/usr/local/bin/anywhereai-code`（支持 `desktop|mobile|both|token`、`--ttl`/`--label`/`--url`/`--json`，全程绝不输出 `AA_ADMIN_TOKEN`，JSON 与安装卡同步提示 `sudo anywhereai-code`）；2）`desktop/src/server-provisioner.cjs` 新增只读远端诊断 `diagnoseServer`（服务状态、非敏感 `core.env`、本地 `/healthz`、监听端口、GitHub 连通性及脱敏日志）与 `mintServerCode`（调用 `anywhereai-code` 及旧服回退签发新码/长期令牌），并在 `setup.cjs` 与 `bootstrap-agent.cjs` 接线为 `diagnose_server` / `mint_server_code` 工具，系统提示词显式支持用户跳过 `~/.ssh/config` 直接提供个人服务器 IP/账号/凭证（经加密卡）及完整排障修复闭环；3）`web/src/pages/settings/Onboarding.tsx` 与 `settings.css` 按方案 1（对齐手机端静谧留白视觉）重构：主画布居中静谧灵猫徽标 + 1 主 2 次 1 轻链，点击后以单焦点弹层分别承接「部署 7×24 个人服务器（AI 助手 / 一步步 SSH / 命令行与外部 Agent）」「连接已有服务器（含 `sudo anywhereai-code` 提示）」「使用本地版（彻底去除“试用”措辞，清晰告知完整本地独立版、默认无多端同步需自配 Tailscale/反代、关机或休眠暂停）」，连接后进入 3 步单焦点个性化配置（AI 与本机工具 → 外观与语言 → 日报/桌宠/4 套文档库模板，保持未触碰时不覆盖已有服务器日报且完成直达今日页）；4）同步更新 `AgentSetupChat.tsx`（新增 `view="ssh"` 直出模式与取码提示）、`SetupAgentModal.tsx`、`web/src/lib/setup.ts`、中英 `firstRun.ts`/`settings.ts`、`docs/AGENT_INSTALL.md` 与单测。验证：`install-server.sh` 语法/干跑与提取 `anywhereai-code` 真实 HTTP 端到端通过、`desktop` 42/42、`web` `check:i18n` + 248/248 + `build` 全通、隐私扫描零残留。 |
| 2026-12-03 | bbc9487 | 服务端一键安装与 AI 配置助手全面兼容容器（无 systemd）与公司内网环境，自动探查并安装后明确告知用户：1）`ops/install-server.sh` 新增 `--intranet` / `--port` / `--advertise-host` / `--service-manager auto|systemd|supervisor`，移除硬性 `systemd` 依赖，在 Docker/Podman/WSL/云开发机等无 systemd 容器环境自动生成并启用 PAM-free 轻量后台守护脚本 `/opt/anywhereai/bin/anywhereai-ctl` + `anywhereai-supervise`（`setsid` 脱离 SSH 防止挂起、`setpriv/runuser/su` 降权、崩溃自动重启与优雅停机），并在私有 IP/内网或容器 NAT 环境下自动切至纯内网 HTTP/WebSocket 直连（`0.0.0.0:<port>`，零 `ssh -L`、零 VPN），JSON 与终端卡完整返回 `serviceManager`/`containerType`/`isIntranet`/`manageCommand`/`logPath`/`notices`；2）`desktop/src/server-provisioner.cjs` 探测脚本新增容器与内网拓扑自动识别，移除 `E_NO_SYSTEMD` 阻塞项改为 `W_NO_SYSTEMD_CONTAINER`/`W_NO_SYSTEMD` 与 `W_INTRANET_HOST` 提示、修复远端命令为 POSIX `set -eu` 并缩短下载脚本超时以加速镜像回退，内网端口不可达时设 `intranetPortBlocked: true` 且绝不生成 `ssh -N -L`；3）`desktop/src/bootstrap-agent.cjs`（同时修复 Codex CLI `--sandbox read-only -o` 读取）、`desktop/src/setup.cjs` 内置技能与 `docs/AGENT_INSTALL.md` 同步支持容器/内网合规引导并将安装环境告知自动透传至 `connected_card`；4）`web/src/pages/settings/AgentSetupChat.tsx`、`SetupAgentModal.tsx`、`web/src/lib/setup.ts` 及中英 i18n 新增「服务端口」配置、探测环境展示与安装后显著的环境告知区（含容器重启/管理命令与内网无隧道说明）。验证：`install-server.sh` 语法与双模式 `--dry-run` 通过、`desktop` 40/40、`web` `check:i18n` + 247/247 + `build` 全通、隐私扫描零内网/个人信息残留。 |
| 2026-12-03 | 263b489 | 统一全端版本号至 `0.1.0` 并清理旧版 Android 本地构建产物：`mobile/android/app/build.gradle` 将 `versionCode`/`versionName` 默认值重置为 `1`/`"0.1.0"` 并支持 `-PaaVersionCode`/`-PaaVersionName` 属性注入；`mobile/ios/App/App.xcodeproj/project.pbxproj` 4 处 `MARKETING_VERSION` 统一由 `1.0` 改为 `0.1.0`；`.github/workflows/release.yml` 的 `mobile-android` 任务新增按 Tag/`package.json` 自动同步版本号；更新 `mobile/README.md`、清理 `mobile/dist/` 下 74 个历史 1.2–3.14 旧包，并本机重编/正式签名 `AnywhereAI-android-0.1.0.apk` 替换 `v0.1.0` Release 产物与 `SHA256SUMS.txt`。 |
| 2026-12-03 | 835f00f | 全面优化自定义信息源接入接口、用户引导、GitHub 实战文档与总管内置技能：1）`server/core/src/sources/` 新增极简推送接口 `POST /api/v1/ingest/push`（支持单条或批量、`text` 最小载荷、别名兼容、`Idempotency-Key`、自动目录发现、`?dryRun=true` 干跑与服务端范围强校验）、客户端测试推送 `POST /api/v1/sources/:id/test-push`、开放 `external_bridge` 默认 `mode="all"` 自动发现并补全 `GET /api/v1/ingest/config` 端点/限额；2）`bridges/weflow-bridge.mjs` 支持直接加载界面下载的 `AA_SOURCE_CONFIG_FILE` / `--config` 与 `AA_HUB_URL`/`WEFLOW_API_TOKEN`；3）新增总管专属 MCP 工具 `custom_source`（仅限管理 `placement="bridge"` 源，Chief 工具面 27→28、总 Schema 保持 <40 KB）与按需内置技能 `agents/runtime/builtin-skills/custom-source/SKILL.md`（同步至 `$DSH_HOME/skills/custom-source/SKILL.md` 并注册 Web `/custom-source`）；4）新增双语 GitHub 手册 `docs/guide/custom-sources.zh-CN.md` / `custom-sources.md`（以 WeFlow 为例阐明高能力上限与合规边界）并更新 `README`、`docs/guide/sources.md`、`bridges/README.md`；5）重构 `web/src/pages/sources/` 自定义引导、合规说明横幅、四标签可复制示例弹窗（curl/JSON/Python/Node + WeFlow CLI）、详情页一键「发送一条测试消息」与「让 Anywhere 帮我配置」直达入口，并补齐缺失的 `sources.placementHint.*` 双语键。验证：protocol 256/256、agents 199/199、bridges 5/5 + `source-feed-real`、core `build` + `custom-sources`/`refined-tools`/`sources`/`source-monitoring`/`source-bridge`/`source-connectors` 全通、web `tsc` + `check:i18n` + `check:presets` 59/59 + 239/239 + `build` 全通。 |
| 2026-12-03 | （本次） | 新增单句柄并发受控 macOS 签名器 `desktop/scripts/sign-mac.cjs`（替代 `@electron/osx-sign` 无上限并发扫 4.1 万文件导致的 `EMFILE`，按 8 路受控并发 + 深度优先由内而外签名并自动做 `codesign --verify --deep --strict`），`mobile-ios` 改回快速启动的 `macos-15` 并显式切换其预装的 `/Applications/Xcode_26.3.app`（iOS 26 SDK）。 |
| 2026-12-03 | f5888f1 | 升级 `.github/workflows/release.yml` 的 `mobile-ios` runner 为 `macos-26` 并自动选择最新 `Xcode_2*.app`（满足 Apple App Store Connect 强制要求 iOS 26 SDK 上传校验），同时新增 `workflow_dispatch` `ios_only` 开关与独立并发组，支持 4 分钟单独补发 TestFlight。 |
| 2026-12-03 | b5e4411 | 同步最新功能与体验更新并准备重新发布 `v0.1.0`：新增自定义信源接入框架与技能（`custom-source`、`docs/guide/custom-sources*.md`、`server/core/test/custom-sources.test.ts`、`weflow-bridge` 增强与单测）、迁移 `0066_reminder_reads.sql` 与跨端提醒已读同步（`reminderReadStore.ts`、`reminder-reads-e2e.test.ts`）、桌宠区域截屏与 Markdown 渲染（`pet-markdown.js`、`snip-renderer.js`、`NSScreenCaptureUsageDescription`）、移动端 Android/iOS 小组件异步刷新与防过滚优化、Web 剪贴板/选区/Worker 历史抽屉与性能优化、中英 README 新版演示素材与架构图更新；同步验证 Apple App Store 两个描述文件均已包含 `group.app.anywhereai.mobile`。 |
| 2026-12-03 | b290d89 | 解决第二轮正式签名 CI 定位的最后两项卡点：1）`.github/workflows/release.yml` 的 `desktop-mac` 提高 `ulimit -n 65536` 消除 `electron-builder` 并发签名 `runtime/node_modules` 时的 `EMFILE: too many open files`；2）新增 `mobile/scripts/fetch-ios-profiles.mjs` 通过 App Store Connect REST API 自动拉取/创建并校验含 App Group 的 `IOS_APP_STORE` 描述文件，升级 `prepare-ios-release.mjs` 为仅对 App/Widget 目标启用确定性 Manual App Store 签名，彻底规避 Xcode 16 自动签名无法更新 Bundle ID 问题。 |
| 2026-12-03 | 580c918 | 修复 CI 正式签名首轮日志定位到的两个卡点：1）`desktop/scripts/runtime.mjs` 与 `ops/build-server-bundle.mjs` 瘦身清理时同步删除悬空软链（修复 `node_modules/.bin/dsoffice` 导致 macOS Developer ID 签名 `stat ENOENT`）；2）`mobile/scripts/prepare-ios-release.mjs` 与 `.github/workflows/release.yml` 去除 `CODE_SIGN_STYLE=Automatic` 下冲突的 `CODE_SIGN_IDENTITY=Apple Distribution` 写入，改为无开发证书归档后按 `App.entitlements`/`AnywhereAIWidgetExtension.entitlements` 预签再走 `xcodebuild -exportArchive -allowProvisioningUpdates` 直传 TestFlight。 |
| 2026-12-03 | 3c4bdca | 新增结构化双语发布说明 `ops/release-notes.md` 并在 `.github/workflows/release.yml` 关闭 `generate_release_notes`，避免首个 `v0.1.0` Release 仅自动列出早期合并 PR；完成 8 项 Apple 正式签名与公证/TestFlight Secrets 写入并重打 `v0.1.0` 验证全平台正式出包。 |
| 2026-12-02 | 9cb0241 | 打通 macOS 正式签名公证、Android `.apk` 与 iOS TestFlight 云端全自动发版：1）`desktop/build/entitlements.mac.plist` 补齐 `disable-library-validation`，新增 `desktop/scripts/after-pack.cjs` 为无签名包补齐干净 ad-hoc 签名避免 Gatekeeper 报残缺签名；2）`mobile/ios` 修复 `Info.plist`（`arm64` + `ITSAppUsesNonExemptEncryption=false`）、补齐苹果隐私清单 `PrivacyInfo.xcprivacy`、新增共享 Scheme `App.xcscheme`、`ExportOptions.plist.template` 与 `mobile/scripts/prepare-ios-release.mjs`；3）`.github/workflows/release.yml` 升级 `desktop-mac` 支持复用同一把 App Store Connect API Key（`.p8`）同时公证 `.app`/`.dmg`，新增 `mobile-android`（每版必出可装 `AnywhereAI-android.apk`）与 `mobile-ios`（配齐 Secrets 后自动云端归档并直传 TestFlight）；4）新增本机零 Keychain GUI 辅助脚本 `ops/prepare-apple-secrets.mjs` 并同步更新双语 README。 |
| 2026-12-02 | 8346831 | 修复 GitHub Releases 全平台自动出包卡点：1）`desktop/package.json` 将 `dmg.format` 由非法值 `ULMO` 修正为 `electron-builder` v25 合法值 `ULFO`，并补齐 Linux `.deb` 必需的 `homepage`、`author` 与 `linux.maintainer`；2）`desktop/scripts/runtime.mjs` 与 `desktop/scripts/dist.mjs` 修复 Windows Node 24 下直接执行 `npm`/`.cmd` 触发 `ENOENT`/`EINVAL` 的问题（Windows 走 `cmd.exe` 与 `process.execPath + electron-builder/cli.js`）并保护 `@anywhereai` 目录不被瘦身误删；3）`ops/build-server-bundle.mjs` 增加 `--os=linux --cpu=<arch>` 与 `@embedded-postgres/linux-<arch>` 二进制存在性校验，`.github/workflows/release.yml` 统一在 `ubuntu-latest` 交叉产出 `linux-x64`/`linux-arm64` 服务端包并使 `publish` 在任一平台成功时仍发布可用产物再汇总检查。 |
| 2026-12-02 | 6f5d3d6 | 完成发布级一键安装与服务器配置全链路重构并合入近期本地更新：1）新增统一服务端单包打包器 `ops/build-server-bundle.mjs` + `ops/server-runtime-package.json` 与 `.github/workflows/release.yml` 自动出包流水线（Linux x64/arm64 预编译单包 + macOS/Win/Linux 桌面安装包 + `SHA256SUMS.txt`）；2）升级 `ops/install-server.sh` 支持零参数一键安装、自动合并配对并启用 `anywhereai-chief.service`、无域名公网 IP 自动签发 Let's Encrypt `shortlived` HTTPS + 6 小时自动续期定时器（80/443 受限时降级 `--tunnel tailscale`）及国内镜像自动回退；3）新增迁移 `0065_chief_model_config.sql` 与 `GET/PUT /api/v1/server/chief-model` + `GET /api/v1/chief/runtime-model`，`agents/runtime/device.mjs` 支持待机等待并热加载客户端同步的加密模型 API（消灭手编 `chief.env`），`setup.cjs` 兼容 OpenAI `/chat/completions` 与 `/responses` 自动回退；4）桌面端统一 `release-config.cjs`、注册 `anywhereai://` Deep Link、方案 A 运行时瘦身（`runtime.mjs` + ULMO DMG），新增零 Postgres 轻量 `bootstrap-agent.cjs` 与对话内嵌原生零 LLM 安全凭证卡、就地 30 秒 `QuickApiModal`（支持复用本机已登录 Claude Code / Codex）、`SetupAgentModal`（含手机扫码二维码）及精简引导页与「设置 › 服务器」维护/总管同步入口；5）重写双语 `README` 快速安装区并新增 `docs/AGENT_INSTALL.md` 与 `.claude/skills/install-anywhereai/SKILL.md`；合入近期本地 `0064_acceptance_turn_state`、`tray-popover`、功能引导与移动端微调。验证：core `typecheck` + `chief-model-config.test.ts` 1/1、agents 199/199、desktop 35/35、web `build` + `check:i18n` + `check:presets` 59/59 + `npm test` 232/232、install-server.sh `--dry-run` 全通。 |
| 2026-12-02 | c0166db | 修复桌面端桌宠 `desktop-pet.cjs` 在 Electron `app` 就绪前注册 `screen` 显示器监听导致的启动崩溃，并重新打包验证 macOS 客户端。 |
| 2026-12-02 | d8337c9 | 新增迁移 `0062_attachment_settings.sql` 与 `0063_watchers.sql`；新增 `server/core` 周期/条件自唤醒 `WatchersService`、`WakeDispatcher`、`UserTurnReport` 与 `HubSpeechService`；新增 `agents` `builtin-skills`、`host-side-ask` 与提示词原卡更新铁律（`2026-12-02.1`）；新增 `desktop` 桌宠（`desktop-pet.cjs`）、本地语音（`local-speech.cjs`）、下载器与服务器预配（`server-provisioner.cjs`）；新增 Android/iOS 桌面小组件（Inbox/Schedule/Todo）与语音插件、`web` `AgentLoginModal` 终端登录与认证重检、`VoiceBar`、`MobileInboxView`、通知中心、收件箱 Markdown/双链渲染、Inspector 会话状态持久化，以及 Android 3.14（versionCode 35）打包同步。 |
| 2026-12-02 | 2f8fbd9 | 文档库与收件箱验收卡全面支持内嵌图片与 HTML 文档（`.html`/`.htm`）：`@anywhereai/docs` 新增 `htmlDoc.ts`（HTML 标题/大纲/纯文本剥离/脚本检测与图片资产校验）；`server/core` 新增迁移 `0061_document_assets.sql`、`DocAssetStore` 内容寻址图片资产接口（`GET/POST/DELETE /api/v1/docs/assets*`、相对与 Obsidian 同名解析、Vault 双向同步与按需即时摄入）、HTML 文档全链路读写/检索/结构提取/移动/撤销及 `review_request` HTML 标题提取；`node` `VaultReplica` 与 `agents` `vault-observer.mjs`/`platform-prompt.mjs` 兼容 `.html`/`.htm` 及 Vault 图片 `0o660` 权限同步；`web` 新增 `docMedia.ts`/`docAssets.ts`/`DocsImageLightbox.tsx`/`HtmlDocView.tsx` 并升级 `HtmlViewer.tsx`/`AcceptanceCard`/`inbox/index.tsx`，支持标准 Markdown 与 Obsidian `![[...]]` 图片鉴权渲染/缩放/上传、HTML 安全沙箱全宽预览（文档页与手机/桌面验收卡片均支持原地预览、自动内联 Vault/设备图片、默认禁脚本可按需开启、真全屏切换与分屏/源码编辑），并同步打包 Android 3.13（versionCode 34）。 |
| 2026-12-01 | 2be5ce5 | 继续优化 Web 跨页 CSS 主题 tokens 与暗色/亮色细节样式（`tokens.css`、`base.css`、`shell.css`、`phone.css`、`chat`、`docs`、`inbox`、`inspector`），并同步打包 Android 3.12（versionCode 33）。 |
| 2026-12-01 | e834fbd | 优化桌面端窗口/暗色主题适配（`desktop/src/main.cjs`）、Android 夜间模式系统栏样式（`values-night/styles.xml`）及 Web 跨页主题 CSS tokens/样式一致性（chat/inspector/docs/inbox/phone/lookControls），并同步打包 Android 3.11（versionCode 32）。 |
| 2026-12-01 | ca842d9 | 新增迁移 `0060_session_working_mode.sql`（会话 `working_mode` 与 `background_tasks` 持久字段）；新增 `node` 跨引擎通用 `BackgroundTurnGate`、`packages/protocol` 后台任务与 `turn_yielded` 事件、`agents` `policy-core` 策略核心、`packages/docs/src/botOrg.ts` Bot 组织架构、`server/core` Bot 组织服务与精简 Hub MCP 工具面（`session_list` 统一替代旧检索工具）、Web/移动端 `OrcaBackgroundTasksStrip` 后台任务状态条与暗色主题适配，以及 Android 3.10（versionCode 31）打包同步。 |
| 2026-12-01 | a1b7e1f | 新增迁移 `0058_inbox_cards_and_todos.sql`（统一收件箱验收/阻塞卡片与待办联动完成）、`0059_acceptance_artifacts.sql`（验收交付物文件/链接/图片）；新增 `packages/docs/merge3.ts` 三方合并与并发待办保护、`session-reconcile` 会话终态对账与启动 `eagerResume` 容错、Chief 跨设备附件转发与 `install-server.sh` Linux `@img/sharp` 兼容、Inspector 面板会话/PDF 样式隔离与错误边界、品牌图标及 Android 3.9（versionCode 30）打包同步。 |
| 2026-12-01 | 30fc290 | 新增迁移 `0054_backfill_context_usage.sql`（历史上下文 token 用量回填）、`0055_agent_preferences.sql`（每 Agent/设备权限/模式/模型/思考档位持久偏好）、`0056_inbox_acceptances.sql`（收件箱一等验收卡与多轮回复路由）、`0057_quiet_hours.sql`（免打扰开关、分类放行及 Push 延后投递队列）；补充信源引导与多连接器/OAuth 增强、Nginx 26m 附件体上限及 Android 3.6（versionCode 27）打包同步。 |
| 2026-12-01 | 433d465 | 迁移 `0053_project_default_mode_and_full_perm.sql`：全平台默认权限档位升级为完全访问（`full`），Antigravity 新增 `turbo` 全权模式并修复 `ProjectModal` 原生模型/思考档位/权限选择器；新增 `type: project-config` 项目配置 Markdown 文档（`config.md`）与 Postgres/UI/项目管家双向同步；强化项目管家与 Chief 提示词及 MCP schema 热刷新；新增 Inspector 多标签浏览器工作区、文件/URL 链接跳转与 PDF/Mermaid 查看器、Node/Chief 文件访问与 ripgrep Linux 兼容回退，以及 Android 3.5（versionCode 26）打包同步。 |
| 2026-11-30 | c0ebfd6 | 迁移 `0052_session_last_read.sql` 支持跨端未读红点同步；新增统一权限模式目录与 ACP 权限透传、Chief `turn_done` 轮次防打断延迟、外部会话实时增量同步与断隙自愈、AllTodos/Pickers 与移动端 UI 增强，以及 Android 3.4（versionCode 25）打包同步。 |
| 2026-11-30 | 09a65ea | 外部会话轮次原子导入与项目归因修复、ACP 工具路径与子代理语义映射、Monitor 候选与待办详情拆分布局（notes/acceptance）、Hub/Chief/SSH 远程文件系统增强及 Android 3.3（versionCode 24）打包同步。 |
| 2026-11-30 | 894e04a | 合入近期更新并完成开源前清理：统一原生模式/权限与斜杠命令面板、L1 Digest AI 摘要/向量混合检索迁移 `0051`、MCP 应用与监控抽屉/Projects/SSH Relay/桌面端引导更新、Android 3.2（versionCode 23）构建配置同步，以及去除敏感信息与内部运行报告。 |
| 2026-11-30 | — | 开源前清理：去除服务器地址、个人路径/主机名与雇主相关内容；内部开发日志、带日期的交付报告与 e2e 运行报告移出公开仓库。 |

## 5. 必须遵守的规范（摘要；全文见 `docs/backend/dev-standards.md`）

1. **先复用后自写**：参考仓库（DS-Bot、deepseek-harness、Agents-Anywhere、OAR，克隆在 `data/research/`，只读）；每个模块在交付里写明来源。引入他人代码必须登记 `NOTICE` 并在文件头标注。
2. **已定决策不得擅改**：设备↔中枢一条 WebSocket 双向；事件 `seq` 由中枢分配；core 是任务/提案/文档/会话唯一事实来源；审批走自建薄适配（OAR 无法应答审批）；AGPL/BSL 项目只读不拷。
3. **通用性**：代码、夹具、示例里不得出现个人路径、用户名、域名、密钥；数据位置走 `docs/backend/data-locations.md`；测试只用隔离目录和 mock，**绝不读写真实 `~/.dsh`、`~/.claude`、`~/.codex`**。
4. **质量门槛**：strict TS、Zod 入口校验、令牌只存哈希、文件原子写、结构化日志；有副作用的调用断线后标「待核对」、不自动重试。
5. **诚实汇报**：交付分「已验证（命令＋输出）/未验证/偏离设计/需要决策」。没跑过的不写成通过。
6. **Node 24**：`engines >= 24.9`。本机系统 Node 是 22，用独立 Node 24（通过 npm 包 `node@24` 装到任意目录，把它的 `node_modules/.bin` 放到 PATH 前面）。本机无 Docker/Postgres，数据库测试用内嵌 Postgres。
7. **路径占位符**：文档里的 `<REPO>`（仓库根）、`<SPIKE_DIR>`（本地验证用的隔离目录，不入库）、`<SPIKE_NODE24_BIN>`（独立 Node 24 的 bin 目录）、`<REFERENCE_REPOS>`（参考仓库克隆目录，不入库）、`<HOME>` 都是占位，按自己的环境替换，**不要把真实绝对路径写回仓库**。
8. **不得改全局 Git 配置/钩子**：安装钩子只写本仓库 `.git/hooks`，不碰 `core.hooksPath` 指向的全局目录。

## 6. 如何验证（提交前至少跑相关项）

```bash
# 在 platform/ 下，PATH 前置 Node 24
npm run build && npm test                          # protocol / docs / core / node
cd web && npx tsc -p . --noEmit && npm run check:i18n && npm run build
cd web && for s in workbench-doc md-roundtrip check-guides check-presets nav-doc live-api live-edit; do node scripts/$s.mjs | tail -1; done
cd web && node scripts/live-integration.mjs       # 起内嵌 Postgres 中枢，约 90 秒；结束后确认无残留 postgres 进程
cd desktop && node scripts/smoke.mjs               # 21/21
```
期望基线：protocol 158、docs 88、core 150、node 48、agents 21、web 脚本 27/31/38✓/51/35/51、live-integration 22、smoke 21/21。

## 7. 提交流程与「每次提交前更新本文档」的强制方式

1. 改完代码 → 更新本文件：§1 状态行、§3 看板、§4 最近变更（加一行，写本次要做的摘要，提交号可写「（本次）」，下次再补真实号）。
2. 安装一次性钩子：`sh scripts/install-hooks.sh`（把 `scripts/check-handoff.mjs` 接到 `.git/hooks/pre-commit`）。之后若本次提交的暂存区里没有 `AGENTS.md`，提交会被拒绝并提示。
3. 紧急绕过只允许人工使用 `git commit --no-verify`，并在 §4 注明原因；**Agent 不得使用 `--no-verify`**。
4. 提交信息末尾加 `Co-Authored-By: Claude <noreply@anthropic.com>`（由 Agent 提交时）。

## 8. 已知风险与未验证项（保持诚实，随进度增删）

- Claude 适配器已用真实 CLI（2.1.330）验证普通回合与审批回合（`app_request allow_once → app_resolved`，工具真实执行）；仍未验证 fork 的模型回合、Windows/Linux。Codex 已对照真实协议类型并有真实提问/审批回合。
- `agents/` 没有 workspace 入口（根 `package.json` 的 workspaces 不含 `agents`，需要时追加）；未用真实模型和真实 MCP 客户端联调。
- 中枢只在内嵌 Postgres 16 上测过；pgvector 路径（`AA_PGVECTOR=1`）未验证；生产需官方 pgvector 镜像。
- 单实例：事件扇出和 `/chief/events` 的 ring 都在进程内存里；重启后 `Last-Event-ID` 会收到 gap；多实例未做。
- 总管工具：`agent_stop`/`session_archive` 只允许停归档 chief 发起的会话（用户会话需确认卡，前端未做）；LLM 摘要器未做；默认设备权限档 `AA_CHIEF_DEFAULT_TIER=act` 偏宽松，待你定。（注：`pullFromDevice` 已在 `chief/service.ts:137` 重连时自动触发。）
- Windows/Linux 未测；nodejieba 原生构建仅验证 macOS arm64（缺失时回退子串匹配）。
- 前端冲突对话框、连接徽标、审批弹窗、子智能体分组未在浏览器里连真实中枢目视验证。
- 提问回答在实时模式发「选项 id」，适配器是否按 id 处理未核对（协议里 `answers` 只是字符串映射）。
- 文档就地编辑：键盘弹起时的光标可见只在 Chromium 里用模拟的 `visualViewport` 验证过，未在 iOS 真机上测；不支持跨块选中和跨块撤销（Cmd+Z 只在当前块内有效）；按行三方合并只把每一方的改动看成一个连续区域，同时改动多处的远端修改更容易落到冲突弹窗。
- 桌面冒烟前必须关掉已运行的桌面应用（单实例锁会让测试实例立即退出）。
- DSH 宿主在 Electron 44 下的完整 API 流程、打包后的 asar/签名路径未验证。
- Electron 钥匙串（`window.aaSecrets`）已基于 `safeStorage` 在 `desktop/src/{main,preload,setup}.cjs` 实现；Web/PWA/Mobile 令牌仍存 `localStorage`。
- `npm audit`：nodejieba 的传递依赖（tar）有已知漏洞，只影响安装期；`ws` 告警在引入前已存在。
- **离线设备残留会显示成离线 Agent**：每次用 `ops/live-device.mjs`（真机验收）配对都会在 hub 留一条设备记录（设备名现在由 `AA_DEVICE_NAME` 控制，默认 “AnywhereAI live test device”），脚本退出后它永远离线；换 App 数据目录（`AA_SHELL_DATA`）重新配对也会多一条同名离线设备。这些旧设备的 agent 会在对话页 Agent 列表里显示为「离线」。清理：设置 › 设备 里撤销，或用 admin token `POST /devices/:id/revoke`（需要 full scope，client token 只有 write）。2026-11-22 已清理 `本机 Codex` 与旧 `my-mac` 两条。

- **信息源监控管线**：`AA_MONITOR_MODE=auto`（默认）在有监控员 Bot 时用 Bot（模型/API 与总管相同，无需 core 配模型），否则回落到 Core worker；Core worker 模式已用真实 HTTP+PG+假模型测过；task 候选唤醒 Anywhere、它用 MCP 写提案/转待办、验收再唤醒都有单测（真实事件），但**真实运行时里 Anywhere 被唤醒后的模型回合未验**；`AA_MONITOR_MODE=bot` 的监控员真实模型回合也未验。监控员 Bot 必须用**自己的 agent token**（`ANYWHERE_BOT_AGENT_ID`/`ANYWHERE_BOT_TOKEN`）挂 MCP，否则它会拿到 Chief 的全量工具；未配策略行时 fail-closed（0 工具）。`notify_anywhere` 只进 Chief 看板，不主动唤醒。自动验收按「副作用仅 doc_write + risk=low + 结果非空」近似，未逐条比对 doneWhen。候选评估失败进 needs_review，有 `POST /candidates/:id/retry` 但没有收件箱入口（task 类不显示）。

## 9. 给接手者的第一小时

1. 读本文件 → `docs/backend/architecture.md`（决策）→ `docs/backend/dev-standards.md`（规范）→ `docs/backend/phase1-plan.md`。
2. 跑 §6 的验证，确认基线数字一致。
3. 从 §3.3 的第 1 项开始。每做完一个单元：更新本文件、跑验证、提交。
