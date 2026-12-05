---
name: custom-source
description: 通用自定义信息源接入指南（开放摄入协议、会议纪要/本地目录、各类聊天工具、Webhook/脚本与常驻运行）
whenToUse: 当用户希望把非内置平台、本地文件或任意第三方自备工具（如会议记录/录音转写目录、Obsidian/本地笔记、钉钉、企业微信、iMessage、QQ、WhatsApp、各类微信桥接/导出工具、n8n/Zapier、RSS、公司内部告警或自写脚本）接入 AnywhereAI 信息源监控，或排查推送鉴权、范围过滤、增量游标、后台常驻与去重问题时按需读取。
---
# 技能：通用自定义信息源接入（`custom-source`）

> 本技能以纯 Markdown 文件存放在每台设备的公共技能目录（默认 `~/.anywhereai/skills/custom-source/SKILL.md`，可通过 `AA_HOME` 或 `AA_SKILLS_DIR` 自定义），不打包进代码；总管（Anywhere）与任意配对设备上的执行 Agent（Claude Code、Codex、DSH、OpenCode、Cursor 等）均可直接按需读取或扩展。

完整双语文档：
- 中文：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md`
- English：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md`

---

## 一、核心原则：通用开放接口优先，不为每个工具单独写内置适配

AnywhereAI 将 **「数据采集」** 与 **「AI 监控分析」** 彻底解耦。平台**不会**为市面上每一种第三方工具、桥接器或私有导出格式逐一编写内置适配器，而是专注维护稳定、通用的开放摄入协议（`anywhere.sources/1`）。

无论数据来自会议记录、本地笔记、任意第三方聊天工具还是业务告警，只要由用户或本机脚本通过统一 HTTP 接口推入，就会立刻获得与内置云端源完全同等级的全套能力：

1. **按对象独立分窗**：聊天消息按会话聚窗（默认 10 分钟静默 / 满 50 条）；`meeting` / `note` 文档类事件按 1 分钟防抖快速关窗，同时保证单批分段推送的同一场会议仍聚合在同一窗口内。
2. **长文与标题完整透传**：监控员单窗口读取预算 32 KB、单条上限 12,000 字且完整携带 `title`；超过 6,000 字的长会议转写建议按章节/段落拆成多条事件同批推送，确保零截断。
3. **四层只读监控员 + 文档库全景对照**：自动对照 `memory.md`、项目文档、人物与已有待办，过滤无关噪声并去重，支持为每个群/会议/主题单独填写提取偏好 `note`。
4. **三分流 + L1/L2/L3 自主权**：纯资料追加（`doc_patch`）、静态备忘（`todo`）与需行动事项（`task` 自动唤醒总管 Anywhere）均走 `commit()` 校验并支持一键撤销。

---

## 二、快速选型（按上游数据形态选通用模式，不绑定特定工具）

| 上游数据形态 | 推荐通用方案 | 说明 |
| --- | --- | --- |
| Gmail / Outlook / IMAP / 飞书 / Slack / Discord / Telegram / 微信 ClawBot | 内置云端 24h 连接器 | 引导到界面「信息源 → 添加信息源」，无需写脚本 |
| **本地文件 / 目录持续产出**（会议转写、Markdown/TXT 笔记、第三方工具导出的 `.json`/`.md` 目录） | 建自定义源 + 零依赖通用目录桥 `bridges/folder-bridge.mjs`（或单文件 `bridges/source-feed.mjs`） | 自动扫描 `.md`/`.txt`/`.json`、按标题/段落分段、SHA-256 改稿版本化防 `409` |
| **上游支持 Webhook / 回调 / 自动化推送**（n8n、Zapier、Make、企业机器人、GitHub/Jira、快捷指令、带转发能力的第三方聊天桥） | 建自定义源 + 直接 `POST /api/v1/ingest/push`（若载荷字段不同，加极简本地转发脚本） | 最小载荷只需 `{"text":"..."}`，兼容字段别名与 `?dryRun=true` |
| **上游提供本地/远端查询 API、CLI 或数据库**（钉钉、企微、iMessage、QQ、WhatsApp、各类自备微信桥接工具、内部 IM） | 建对应 `kind` 自定义源 + 轻量定时轮询脚本（按第 4 节通用规范） | 走标准 4 步循环：`config` → `catalog` → 本地过滤 + `push`/`events` → `heartbeat` |
| **可选参考案例：已配置好的 WeFlow（`127.0.0.1:5031`）** | 桌面端本机同步或 `bridges/weflow-bridge.mjs` | 仅作合规边界与多会话轮询的参考实现；WeFlow 为 CC BY-NC-SA 4.0，AnywhereAI 不内置微信解密 |
| 服务器定时抓**公开网页/接口**按阈值自唤醒（如机票降价） | 使用 `scheduled-wake` 技能（`watcher`） | 属于公开轮询提醒，不属于信息源监控 |

---

## 三、总管（Anywhere）操作流程

总管拥有专属工具 **`mcp__anywhere__custom_source`**（仅操作 `placement="bridge"` 自定义源，绝不触碰内置连接器凭据；支持 `list` | `get` | `create` | `update` | `pause` | `resume` | `rotate_token` | `test_push`）。

### 第 1 步：核对现有来源并创建通道
先调 `sources_list` 或 `custom_source(action="list")` 避免重复创建。新建时推荐以 `mode="all"` 起步，待真实数据把目录自动发现后再按需收窄为 `mode="selected"`：

```json
{
  "action": "create",
  "name": "本地会议纪要",
  "kind": "meeting",
  "mode": "all",
  "cloud_analysis": true,
  "retention_days": 90,
  "stale_after_minutes": 1440
}
```

- `kind` 可选：`meeting`、`webhook`、`dingtalk`、`wecom`、`qq`、`whatsapp`、`imessage`、`wechat`、`feishu`。
- 若采集脚本运行在会休眠/关机的个人电脑上，建议将 `stale_after_minutes` 设为 `1440`（24 小时）或更高，避免夜间休眠误报静默。
- 返回中的 `ingest_token` **仅展示一次**，同时返回 `hub_url`、`endpoints` 与可直接保存为 `anywhereai-source.json` 的 `config_json`。

### 第 2 步：干跑或实测验证链路
```json
{
  "action": "test_push",
  "id": "src_xxx",
  "title": "周会纪要测试",
  "event_kind": "meeting",
  "text": "决议：本周五前完成通用信息源文档升级，负责人张三。",
  "dry_run": true
}
```
干跑通过后再把 `dry_run` 设为 `false` 写入一条真实测试记录，让用户在界面「信息源 → 接收记录」立刻看到结果。

### 第 3 步：收窄范围与配置提取偏好（可选）
外部工具或脚本推送一次后，调用 `custom_source(action="get", id="src_xxx")` 查看 `catalog` 中自动发现的会话/会议列表，再用 `update` 切到 `mode="selected"` 并给每个对象写自然语言偏好 `note`（例如「只提取行动项、决策结论与截止日期，忽略寒暄」）。

### 第 4 步：需要落本机转发脚本或常驻任务时派发设备 Agent
经用户确认后派发目标电脑的执行 Agent，告知其读取设备公共技能 `~/.anywhereai/skills/custom-source/SKILL.md` 按以下通用契约实施。**令牌安全交接**：不要把 `ingest_token` 提交到代码库、写入 URL 或打印到持久日志；让用户或设备端直接保存为受保护的 `~/.config/anywhereai/<source>.json`（`chmod 600`），或在界面重新轮换令牌。

---

## 四、设备端 Agent（Claude Code / Codex / DSH 等）通用落地指南

当用户在某台电脑上让你把任意自备工具、本地目录或聊天记录接进 AnywhereAI 时，**先探查上游输出形态，再套用对应通用模式**，不假设固定某一款第三方软件：

### 1. 鉴权与合规红线
- 所有请求统一使用 HTTP Header：`Authorization: Bearer <SOURCE_TOKEN>`，**禁止**把令牌写进 URL、命令行参数、代码仓库或终端日志。
- `anywhereai-source.json` 与本地游标文件必须设 `chmod 600`；非回环地址强制 HTTPS（仅 `127.0.0.1` / `localhost` / `[::1]` 允许 HTTP）。
- **严守合规红线**：绝不替用户破解加密、提取微信/聊天软件内存密钥、绕过 macOS TCC/系统权限控制，或未经确认安装非商用第三方软件；仅对接用户已自行配通并明确授权的数据源、导出目录或本机 API。

### 2. 模式 A：本地目录 / 文件导出监听（零代码，首选 `bridges/folder-bridge.mjs`）
只要上游工具能持续输出 `.md`、`.markdown`、`.txt` 或 `.json`（`normalized` 或 ChatLab 格式）到本地目录，直接运行零依赖目录桥（Node 24+）：

```bash
# 1) 先单次验证（扫描目录、上报目录、自动分段推送、发送心跳）
AA_SOURCE_CONFIG_FILE=~/.config/anywhereai/source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --state ~/.config/anywhereai/source-state.json \
  --once

# 2) 验证无误后去掉 --once 持续监听（默认每 30 秒检查一次新增或改稿）
```

若自写文档/笔记同步脚本，必须遵守三条规范：
1. **带 `title` 与 `kind: "meeting"` 或 `"note"`**：`mode="all"` 下自动归类为 `meeting:<title>` 或 `feed:<title>`；
2. **长文分段**：单篇超过 ~6,000 字按 Markdown 标题/段落拆成多条事件同批提交，共享同一 `subject`，标题标注 `(1/N)`；
3. **改稿版本化去重**：把内容 SHA-256 前 12 位拼进 `externalId`（如 `file:<relPath>:<sha12>:p1`），未改自动跳过、改稿不报 `409 E_CONFLICT`。

### 3. 模式 B：通用事件推送与多会话增量轮询（适配任意外部工具 / 聊天桥 / Webhook）
所有自定义推送统一发往 **`POST /api/v1/ingest/push`**（单条对象或 `{ "events": [...] }` 最多 500 条）：

```json
{
  "externalId": "<platform>:<chatId>:<msgId>",
  "occurredAt": "2026-12-03T10:30:00+08:00",
  "kind": "message",
  "actor": "李四",
  "conversation": "研发值班群",
  "title": "",
  "text": "网关重试超时，请今天 16:00 前核查。",
  "subject": {
    "id": "<platform>:group:<stableChatId>",
    "kind": "group",
    "label": "研发值班群"
  }
}
```

**多会话轮询脚本的标准 4 步循环**：
1. `GET /api/v1/ingest/config` 读取 `paused` 与 `monitoring`（`mode` 与已启用 `targets`）；若 `paused: true` 则跳过本轮；
2. `POST /api/v1/ingest/catalog` 上报发现的群/联系人/频道目录 `{ "subjects": [{ "id", "kind", "label" }] }`；
3. 按 `monitoring` 在本机过滤未选对象，仅将授权对象的新增事件分批（≤500 条）发给 `POST /api/v1/ingest/push`（或严格模式 `/api/v1/ingest/events`）；
4. 结束后调用 `POST /api/v1/ingest/heartbeat`：正常发 `{"status":"ok"}`，**上游接口不可达或鉴权失败时发 `{"status":"error","errorCode":"E_CONNECTOR_UNAVAILABLE"}`（或 `"E_CONNECTOR_AUTH"`）**，不要用 `ok` 掩盖上游断流。

**自写持续同步桥的 5 条工程铁律（防丢、防重、防脏数据）**：
1. **游标原子推进**：按 `subject.id` 将游标持久化到本地状态文件（`chmod 600`），**必须等 AnywhereAI 返回 `200` 确认后再更新游标**；网络失败保留原游标下一轮重放（服务端按 `externalId` 幂等去重）。
2. **首次回看窗口**：首次无游标时默认只回看最近 24 小时（或用户指定窗口），不要一次拉取全量历史消息灌爆配额。
3. **稳定 ID 与会话标识**：
   - `externalId` 必须使用不可变字符串（64 位数字 ID 保留字符串防 JS 精度丢失，忽略 `"0"` 占位；无消息 ID 时用 `会话+时间戳+发送者+正文` 的 SHA-256 截断回退）；
   - `subject.id` 优先用上游稳定的原始会话/群 ID（如群 ID、账号 ID），避免只用会改名的显示昵称。
4. **发送者与非文本卫生**：
   - 本人发出的消息将 `actor` 标为 `"我"`，方便监控员准确判断待办归属；
   - `text` 不能为空（空文本触发 `400 E_VALIDATION`）：图片/语音/文件等非文本消息降级为 `[图片]`、`[语音]` 等简短占位，引用回复建议前置 `> 原发送者: 原文摘要\n`。
5. **最小日志原则**：脚本 stdout/stderr 仅输出时间戳、同步条数与安全错误码（`E_*`），**严禁**打印消息正文、配置文件内容或令牌。

### 4. 模式 C：本机后台常驻与开机自启（全自动持续监控）
前测试跑通（`--once` 或 `?dryRun=true`）后，经用户确认可将本地转发/监听脚本托管为本机用户级后台服务，避免关终端后断流：

- **macOS（`launchd`，推荐）**：在 `~/Library/LaunchAgents/local.anywhereai.bridge-<name>.plist` 写入用户代理：
  - 使用 `KeepAlive`（常驻进程）或 `StartInterval`（定时间隔执行，如 30~60 秒）；
  - 仅通过 `EnvironmentVariables` 传入配置文件路径（如 `AA_SOURCE_CONFIG_FILE=/Users/<you>/.config/anywhereai/<name>.json`），**不要把明文令牌写进 plist 或命令行参数**；
  - 将 stdout/stderr 指向 `~/.anywhereai/logs/bridge-<name>.log`，用 `launchctl bootstrap gui/$(id -u) <plist>` 加载。
- **Linux（`systemd --user`）**：在 `~/.config/systemd/user/anywhereai-bridge-<name>.service` 配置 `Restart=always`、`RestartSec=10`、`EnvironmentFile=%h/.config/anywhereai/<name>.env`（`chmod 600`），用 `systemctl --user enable --now` 启动。

### 5. 可选参考实现：WeFlow 独立命令行桥（合规边界案例）
仓库自带的 `bridges/weflow-bridge.mjs` 可作为「多会话游标 + 错误心跳 + 回环隔离」的参考实现；若用户已自行安装配置好 WeFlow（CC BY-NC-SA 4.0）并开启 `127.0.0.1:5031` API 与 Token，可直接运行：
```bash
AA_SOURCE_CONFIG_FILE=~/.config/anywhereai/wechat-source.json \
WEFLOW_API_TOKEN=<WeFlow_API_Token> \
  node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --state ~/.config/anywhereai/weflow-state.json --once
```

---

## 五、开放接口与限额速查（`anywhere.sources/1`）

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/v1/ingest/push` | `POST` | **推荐主入口**：单条或 `{ events: [...] }`（≤500 条）、字段别名（`content`/`body`→`text`、`sender`→`actor`、`channel`/`chat`→`conversation`、`id`→`externalId`、`timestamp`→`occurredAt`）、`?dryRun=true`、`Idempotency-Key`、自动发现目录 |
| `/api/v1/ingest/events` | `POST` | 严格协议批量推送（每条须显式带 `externalId`、带时区 ISO `occurredAt`、`kind`、`text` 与 `subject`） |
| `/api/v1/ingest/catalog` | `POST` | 上报已发现对象 `{ subjects: [...] }`（上限 2,000，仅发现不自动启用） |
| `/api/v1/ingest/config` | `GET` | 读取本来源 `monitoring`、`paused`、端点清单与限额（无权读历史正文） |
| `/api/v1/ingest/import` | `POST` | 导入 `normalized` 或 `chatlab` 批量数据 |
| `/api/v1/ingest/heartbeat` | `POST` | 上报 `{"status":"ok"}` 或 `{"status":"error","errorCode":"E_..."}` |

关键限额：单批 ≤ 500 条 · 单请求体 ≤ 2 MB · 单条入库 `text` ≤ 100,000 字（监控员单条直读上限 12,000 字，长文建议按 ≤ 6,000 字分段）· 目录 ≤ 2,000 对象 · `occurredAt`/`timestamp` 支持 ISO-8601、Unix 秒或毫秒。

---

## 六、常见排错

| 状态码 / 现象 | 原因 | 处理方式 |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | 缺 `Bearer ` 前缀、令牌填错或已轮换 | 核对请求头，必要时轮换令牌 |
| `403 E_FORBIDDEN` | 信息源已暂停 | 恢复接收（界面或 `custom_source(action="resume")`），脚本先查 `/ingest/config` 的 `paused` |
| `400 E_VALIDATION` | 缺非空 `text`、时间戳格式非法，或白名单多对象未传 `subject` | 先加 `?dryRun=true` 查看返回 `issues` / `validTargets` |
| `accepted: 0, filtered: N` | 白名单模式未勾选该 `subject.id` + `subject.kind` | 到「监控对象 → 新发现的会话」勾选启用，或切 `mode="all"` |
| `409 E_CONFLICT` | 同 `externalId` 发送了不同正文 | 聊天保持原 ID 不可变；可编辑会议纪要/笔记请在 ID 中附带内容 hash 或版本号 |
| 状态显示 `超过静默阈值` | 长期既无新事件也无心跳（或电脑休眠超时） | 在常驻脚本中补 `POST /api/v1/ingest/heartbeat` 或调大 `stale_after_minutes` |
