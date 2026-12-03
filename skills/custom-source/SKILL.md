---
name: custom-source
description: 通用自定义信息源接入指南（会议纪要/本地笔记、各类聊天记录、Webhook/脚本与合规桥接）
whenToUse: 当用户希望把非内置平台或本地文件接入 AnywhereAI 信息源监控（如自己保存的会议记录/录音转写文件夹、Obsidian/本地笔记、钉钉、企业微信、iMessage、QQ、WhatsApp、微信 WeFlow、n8n/Zapier、RSS、公司内部告警或自写脚本），或排查外部推送鉴权、范围过滤、长文本分段与去重问题时按需读取。
---
# 技能：通用自定义信息源接入（`custom-source`）

> 本技能以纯 Markdown 文件存放在每台设备的公共技能目录（默认 `~/.anywhereai/skills/custom-source/SKILL.md`，可通过 `AA_HOME` 或 `AA_SKILLS_DIR` 自定义），不打包进代码；总管（Anywhere）与任意配对设备上的执行 Agent（Claude Code、Codex、DSH、OpenCode、Cursor 等）均可直接按需读取或扩展。

完整双语文档：
- 中文：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md`
- English：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md`

---

## 一、核心原则：完全通用的信息源监控管线

AnywhereAI 将 **「数据采集」** 与 **「AI 监控分析」** 彻底解耦。无论是会议记录、个人笔记、任意平台的聊天记录、还是业务告警，只要进入统一开放摄入接口（`anywhere.sources/1`），就会立刻获得与内置云端源完全同等级的全套能力：

1. **按对象独立分窗**：聊天消息按会话聚窗（默认 10 分钟静默 / 满 50 条）；`meeting` / `note` 文档类事件按 1 分钟防抖快速关窗，同时保证单批分段推送的同一场会议仍聚合在同一窗口内。
2. **长文与标题完整透传**：监控员单窗口读取预算 32 KB、单条上限 12,000 字且完整携带 `title`；超过 6,000 字的长会议转写建议按章节/段落拆成多条事件同批推送，确保零截断。
3. **四层只读监控员 + 文档库全景对照**：自动对照 `memory.md`、项目文档、人物与已有待办，过滤无关噪声并去重，支持为每个群/会议/主题单独填写提取偏好 `note`。
4. **三分流 + L1/L2/L3 自主权**：纯资料追加（`doc_patch`）、静态备忘（`todo`）与需行动事项（`task` 自动唤醒总管 Anywhere）均走 `commit()` 校验并支持一键撤销。

---

## 二、快速选型（先看用户数据在哪）

| 用户场景 | 推荐方案 | 关键参数 / 脚本 |
| --- | --- | --- |
| Gmail / Outlook / IMAP / 飞书 / Slack / Discord / Telegram / 微信 ClawBot | 内置云端 24h 连接器 | 引导到界面「信息源 → 添加信息源」，无需写脚本 |
| **本地保存的会议记录 / 录音转写 / Markdown / TXT 文件夹**（如飞书妙记导出、腾讯会议/Zoom/Otter/Granola/Whisper 转写、个人笔记目录） | 建 `kind="meeting"`（或 `webhook`）源 + 零依赖目录桥 `bridges/folder-bridge.mjs` | 自动扫描 `.md`/`.txt`/`.json`、按标题/段落分段、SHA-256 改稿版本化防 `409` |
| **各类聊天平台记录**（钉钉、企微、iMessage、QQ、WhatsApp、自建机器人、内部 IM） | 建对应 `kind` 自定义源 + `POST /api/v1/ingest/push`（或定时轮询脚本） | 传 `conversation`、`actor`、`externalId`、`occurredAt`，`mode="all"` 自动发现群/联系人 |
| **自动化工具 / Webhook / RSS / 告警 / 快捷指令**（n8n、Zapier、Make、GitHub、Jira、arXiv） | 建 `kind="webhook"` 源 + 单条 HTTP `POST /api/v1/ingest/push` | 最小载荷只需 `{"text":"..."}`，建议补充 `title`/`conversation`/`kind` |
| **电脑微信完整私聊 / 群聊**（合规边界示例） | 用户自行安装开源工具 WeFlow 并开启本机 `127.0.0.1:5031` API 后，用桌面端内置同步或 `bridges/weflow-bridge.mjs` | AnywhereAI 不内置微信解密代码；WeFlow 为 CC BY-NC-SA 4.0，由用户自行确认许可与授权 |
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
外部脚本或目录桥推送一次后，调用 `custom_source(action="get", id="src_xxx")` 查看 `catalog` 中自动发现的会议/群聊列表，再用 `update` 切到 `mode="selected"` 并给每个对象写自然语言偏好 `note`（例如「只提取行动项、决策结论与截止日期，忽略寒暄」）。

### 第 4 步：需要落本地采集脚本时派发设备 Agent
如用户希望在某台配对电脑上部署本地桥接脚本（例如监听 `~/Documents/Meetings` 或定时读取本机数据），经用户确认后派发该设备的执行 Agent，并告知其参考设备公共技能 `~/.anywhereai/skills/custom-source/SKILL.md` 和以下接口契约。

---

## 四、设备端 Agent（Claude Code / Codex / DSH 等）落地指南

当用户在某台电脑上让你帮忙写采集脚本或部署桥接进程时，按以下规范实施：

### 1. 鉴权与安全底线
- 所有请求统一使用 HTTP Header：`Authorization: Bearer <SOURCE_TOKEN>`，**禁止**把令牌写进 URL、代码仓库或终端日志。
- 下载或生成的 `anywhereai-source.json` 必须设 `chmod 600`；非回环地址强制 HTTPS（仅 `127.0.0.1` / `localhost` / `[::1]` 允许 HTTP）。
- **严守合规红线**：绝不替用户破解加密、提取微信/聊天软件内存密钥、绕过 macOS TCC/系统权限控制，或未经确认安装非商用第三方软件；仅对接用户明确授权的数据源或本机文件。

### 2. 场景 A：本地会议记录 / Markdown / TXT 文件夹（首选零依赖 `bridges/folder-bridge.mjs`）
若仓库的 `bridges/folder-bridge.mjs` 可用，直接运行即可（Node 24+，零 npm 依赖）：

```bash
# 先单次验证（扫描目录、上报目录、自动分段推送、发送心跳）
AA_SOURCE_CONFIG_FILE=~/.config/anywhereai/meeting-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --state ~/.config/anywhereai/meeting-state.json \
  --once

# 验证无误后去掉 --once 持续监听（默认每 30 秒检查一次新增或改稿）
```

如需自写脚本接入会议记录，必须遵守三条最佳实践：
1. **带 `title` 与 `kind: "meeting"`**：`mode="all"` 下平台会自动归类为 `meeting:<title>` 对象；
2. **长文分段**：单篇超过 ~6,000 字时按 Markdown 标题/段落拆成多条事件并在同一次 `POST /api/v1/ingest/push` 的 `events` 数组里提交，共享同一 `subject`，标题标注 `(1/N)`；
3. **改稿版本化去重**：对文件内容做 SHA-256，把前 12 位拼进 `externalId`（如 `file:<relPath>:<sha12>:p1`），这样原文件未改动时自动跳过/幂等去重，修改补充后不会触发 `409 E_CONFLICT`。

### 3. 场景 B：各类聊天平台记录 / Webhook / 自写脚本
直接调用 **`POST /api/v1/ingest/push`**（单条对象或 `{ "events": [...] }` 最多 500 条）：

```json
{
  "externalId": "dingtalk:chat_01:msg_987654321",
  "occurredAt": "2026-12-03T10:30:00+08:00",
  "kind": "message",
  "actor": "李四",
  "conversation": "研发值班群",
  "title": "",
  "text": "网关重试超时，请今天 16:00 前核查。",
  "subject": {
    "id": "dingtalk:group:chat_01",
    "kind": "group",
    "label": "研发值班群"
  }
}
```

多会话轮询桥的标准循环：
1. `GET /api/v1/ingest/config` 读取 `paused` 与 `monitoring`（`mode` 与已启用 `targets`）；
2. `POST /api/v1/ingest/catalog` 上报发现的群/联系人/会议目录 `{ "subjects": [{ "id", "kind", "label" }] }`；
3. 在本机先过滤未选对象，仅将授权对象的事件批量发给 `POST /api/v1/ingest/push`（或严格模式 `POST /api/v1/ingest/events`）；
4. 无论本轮有无新消息，结束后调用 `POST /api/v1/ingest/heartbeat`（`{"status":"ok"}`），防止来源状态显示静默。

### 4. 场景 C：微信 WeFlow 独立命令行桥（可选合规案例）
仅当用户已在运行微信的电脑上自行安装配置好 WeFlow（CC BY-NC-SA 4.0）并开启「设置 → API 服务（`127.0.0.1:5031`）与 API Token」时：
```bash
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
WEFLOW_API_TOKEN=<WeFlow_API_Token> \
  node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --state ~/.anywhereai-weflow.json --once
```

---

## 五、开放接口与限额速查（`anywhere.sources/1`）

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/v1/ingest/push` | `POST` | 推荐主入口：单条或 `{ events: [...] }`（≤500 条）、别名兼容、`?dryRun=true`、`Idempotency-Key`、自动发现目录 |
| `/api/v1/ingest/events` | `POST` | 严格协议批量推送（每条须显式带 `externalId`、带时区 ISO `occurredAt`、`kind`、`text` 与 `subject`） |
| `/api/v1/ingest/catalog` | `POST` | 上报已发现对象 `{ subjects: [...] }`（上限 2,000，仅发现不自动启用） |
| `/api/v1/ingest/config` | `GET` | 读取本来源 `monitoring`、`paused`、端点清单与限额（无权读历史正文） |
| `/api/v1/ingest/import` | `POST` | 导入 `normalized` 或 `chatlab` 批量数据 |
| `/api/v1/ingest/heartbeat` | `POST` | 上报 `{"status":"ok"}` 或 `{"status":"error","errorCode":"E_..."}` |

关键限额：单批 ≤ 500 条 · 单请求体 ≤ 2 MB · 单条入库 `text` ≤ 100,000 字（监控员单条直读上限 12,000 字，长文建议按 ≤ 6,000 字分段）· 目录 ≤ 2,000 对象。

---

## 六、常见排错

| 状态码 / 现象 | 原因 | 处理方式 |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | 缺 `Bearer ` 前缀、令牌填错或已轮换 | 核对请求头，必要时轮换令牌 |
| `403 E_FORBIDDEN` | 信息源已暂停 | 恢复接收（界面或 `custom_source(action="resume")`） |
| `400 E_VALIDATION` | 缺 `text`、时间戳格式非法，或白名单多对象未传 `subject` | 先加 `?dryRun=true` 查看返回 `issues` / `validTargets` |
| `accepted: 0, filtered: N` | 白名单模式未勾选该 `subject.id` + `subject.kind` | 到「监控对象 → 新发现的会话」勾选启用，或切 `mode="all"` |
| `409 E_CONFLICT` | 同 `externalId` 发送了不同正文 | 聊天保持原 ID 不可变；可编辑会议纪要/笔记请在 ID 中附带内容 hash 或版本号 |
| 状态显示 `超过静默阈值` | 长期既无新事件也无心跳 | 在定时脚本中补 `POST /api/v1/ingest/heartbeat` 或调大 `stale_after_minutes` |
