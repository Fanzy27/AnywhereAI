---
name: custom-source
description: 配置与排查自定义信息源接入（Webhook / HTTP 极简推送、外部桥接脚本、WeFlow 独立桥，以及微信/企微/钉钉/iMessage/QQ/WhatsApp/内部系统/n8n 等来源的合规自配方案）。
whenToUse: 当用户要求接入非内置平台或自定义信息源（如微信 WeFlow、企业微信、钉钉、iMessage、QQ、WhatsApp、RSS、Webhook、n8n/Zapier、公司内部系统或本机脚本），询问「自定义信息源怎么用」，或排查外部推送鉴权/范围过滤/去重问题时加载。
---
# 技能：自定义信息源接入与合规边界（`custom-source`）

本技能指导总管（Anywhere）帮助用户使用平台原生的 **自定义信息源工具（`mcp__anywhere__custom_source`）** 与 **开放摄入协议（`anywhere.sources/1`）**，将任意用户有权获取的外部消息流接入 AnywhereAI 的完整 AI 监控管线。

完整用户手册（可在回复中直接给用户作为参考）：
- 中文：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md`
- English：`https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md`

---

## 一、核心认知：能力上限极高 × 合规边界清晰

在向用户介绍或协助配置时，务必把这两点讲透：

1. **信息源监控管线的能力上限很高**：
   AnywhereAI 的监控引擎并不是只为 Gmail / 飞书 / Slack 这几个内置连接器服务的。**只要任何消息、聊天、通知、纪要或事件流通过一条标准 HTTP 请求推入自定义信息源，就会立刻获得与内置源完全同等级的全套 AI 能力**：
   - **智能对话分窗**：按会话/频道自动聚合成窗口（静默 10 分钟 / 满 50 条 / 会议结束），读完整上下文而非碎片单条消息；
   - **四层只读监控员（Monitor Bot）+ 文档库全景感知**：结合 `memory.md`、项目文档、人物与既有待办过滤噪声、去重、识别真正重要的承诺与截止时间；
   - **三分流 + 分级自主权（L1 保守 / L2 日常自动追加 / L3 放手）**：安全写入走唯一 `commit()` 校验并支持一键撤销；复杂任务自动唤醒你（Anywhere）结合全库上下文直接处理、建待办或发提案卡；
   - **对象级筛选备注（`note`）**：可为每个群聊、联系人或分类写自然语言关注偏好（如「只关注交付日期与阻塞，忽略闲聊」）。

2. **为什么某些平台不直接内置集成（以 WeFlow / 微信为例）**：
   - 不是平台能力做不到，而是出于**合规性、开源许可与第三方平台条款边界**：
     - **微信完整历史（WeFlow）**：微信官方未向个人号开放读取群聊/好友历史消息的 API；社区开源工具 WeFlow 采用非商用限制协议（**CC BY-NC-SA 4.0**），且底层读取/解密组件需用户自行准备。因此 AnywhereAI **绝不内置或捆绑微信解密代码**，但提供了标准本机同步与开放接口——用户自行在本地安装并开启 WeFlow 本地 API 后，几分钟即可接入完整 AI 监控管线。
     - **macOS iMessage**：本地 `chat.db` 受系统 TCC 隐私保护，需用户在自己电脑显式授予完全磁盘访问权限后运行本机脚本推送。
     - **企业微信 / 钉钉全量聊天**：官方机器人仅能收到 `@机器人` 消息，全量群聊依赖企业会话存档授权或用户自建桥接。
     - **WhatsApp / QQ / 公司内网系统**：分别受端到端加密、社区桥接协议（如 mautrix-whatsapp / OneBot v11）或企业内网权限限制。
   - **严守合规红线**：协助用户配置时，**绝不**替用户破解加密、提取微信密钥、绕过权限控制或未经确认自动安装非商用第三方软件；始终由用户自行确认数据授权与第三方工具许可，你只负责帮用户建好 AnywhereAI 侧通道、验证推送链路，或在用户授权下编写/部署标准 HTTP 推送桥接脚本。

---

## 二、快速选型：该用哪个功能？

| 用户需求 | 最佳方案 | 说明 |
| --- | --- | --- |
| Gmail / Outlook / IMAP / 飞书 / Slack / Discord / Telegram / 微信 ClawBot 转发 | 内置云端 24h 连接器 | 引导到界面「信息源 → 添加信息源」，无需自写脚本 |
| 电脑微信完整私聊/群聊（且该电脑已装 AnywhereAI 桌面端） | 内置「微信 → WeFlow 本机同步」 | 用户在本机启动 WeFlow 并开启 `127.0.0.1:5031` API 服务，界面选中该电脑即可自动拉群与增量补拉 |
| 电脑微信完整私聊/群聊（无桌面端 / 需自定义过滤 / 独立进程） | `custom_source` + `bridges/weflow-bridge.mjs` | 用本工具建 `kind="wechat"` 自定义源，下载/写入 `anywhereai-source.json`，运行零依赖 Node 24 桥接脚本 |
| 钉钉 / 企微 / iMessage / QQ / WhatsApp / 会议转写 / n8n / Zapier / iOS 快捷指令 / 公司内网通知 / RSS / 监控告警 | `custom_source` + `POST /api/v1/ingest/push`（或完整桥接协议） | 一条 HTTP POST 即可接入完整 AI 监控管线 |
| 服务器定时抓取**公开网页/接口**并按阈值条件自唤醒（如机票降价、版本发布） | 技能 `scheduled-wake`（`watcher`） | 不是信息源监控；用于公开只读轮询条件提醒 |

---

## 三、总管专属工具：`mcp__anywhere__custom_source`

该工具**仅总管可用**，且**严格限定只操作自定义外部桥接源（`placement="bridge"`）**，不会触碰或泄露内置 OAuth / IMAP / ClawBot 连接器的凭据；不支持直接删除来源（防误删历史记录，删除请由用户在界面操作）。

支持动作：`list` | `get` | `create` | `update` | `pause` | `resume` | `rotate_token` | `test_push`。

### 1. 查看已有自定义信息源
```json
{ "action": "list" }
```

### 2. 创建自定义信息源（推荐先 `mode="all"` 自动发现，跑通后再按需收窄为白名单）
```json
{
  "action": "create",
  "name": "钉钉研发告警与项目群",
  "kind": "dingtalk",
  "mode": "all",
  "cloud_analysis": true,
  "retention_days": 30,
  "stale_after_minutes": 120
}
```
或创建带初始白名单对象与筛选偏好的来源（例如 WeFlow 独立桥或固定分类 Webhook）：
```json
{
  "action": "create",
  "name": "微信 WeFlow 独立桥",
  "kind": "wechat",
  "mode": "selected",
  "cloud_analysis": true,
  "targets": [
    {
      "id": "wechat:group:123456@chatroom",
      "kind": "group",
      "label": "核心产品群",
      "enabled": true,
      "note": "只关注需求变更、交付时间和指派给我的事项，闲聊跳过。"
    }
  ]
}
```
返回值包含：
- `source`：来源状态与监控配置；
- `ingest_token`：**仅此一次返回**的专用写入令牌（`aai_...`，仅可向该单一来源写入，无法读文档或控 Agent）；
- `hub_url` 与 `endpoints`（`/api/v1/ingest/push`、`/events`、`/catalog`、`/config`、`/heartbeat`）；
- `config_json`：可直接保存为 `anywhereai-source.json` 给 `bridges/weflow-bridge.mjs` 或 `bridges/source-feed.mjs` 使用。

### 3. 查看详情与已发现目录（`catalog`）
```json
{ "action": "get", "id": "src_xxx" }
```
当外部脚本/WeFlow 推送或上报目录后，可通过 `get` 查看 `catalog` 中新发现的群聊/频道，再按用户意愿用 `update` 勾选启用并填写每项 `note`！

### 4. 修改监控范围、筛选备注或开关自动整理
```json
{
  "action": "update",
  "id": "src_xxx",
  "mode": "selected",
  "targets": [
    {
      "id": "feed:核心项目群",
      "kind": "feed",
      "label": "核心项目群",
      "enabled": true,
      "note": "重点提取排期、风险和评审结论。"
    }
  ]
}
```

### 5. 发送测试消息 / 干跑验证链路
上线前强烈建议先验证：
- 仅校验格式与范围、不落库：`{ "action": "test_push", "id": "src_xxx", "dry_run": true }`
- 真实写入一条测试记录（用户在界面「信息源 → 接收记录」立即可见）：
  `{ "action": "test_push", "id": "src_xxx", "text": "测试消息：请确认周五 15:00 提交版本清单", "actor": "测试发送者", "conversation": "核心项目群" }`

### 6. 暂停、恢复与轮换令牌
- 暂停 / 恢复：`{ "action": "pause", "id": "src_xxx" }` / `{ "action": "resume", "id": "src_xxx" }`
- 轮换令牌（旧令牌立即失效）：`{ "action": "rotate_token", "id": "src_xxx" }`

---

## 四、开放摄入接口速查（`anywhere.sources/1`）

所有摄入请求统一带请求头 `Authorization: Bearer <INGEST_TOKEN>`（**严禁把令牌放进 URL 查询参数**）；公网必须用 HTTPS，仅本机回环允许 HTTP。

### 路径 A：极简推送 `POST /api/v1/ingest/push`（推荐给 90% 自定义场景）
- 适用：`curl`、Python/Node 脚本、n8n / Zapier / Make、iOS 快捷指令、企业内网告警、钉钉/企微转发、RSS 抓取器。
- **最小请求体只需 1 个字段**：
  ```json
  { "text": "老板在群里说周五 18:00 前把评审稿发他邮箱" }
  ```
- **推荐完整字段**（支持单条对象，也支持 `{ "events": [ ... ] }` 批量最多 500 条；支持 `?dryRun=true` 干跑校验与 `Idempotency-Key` 幂等头）：
  ```json
  {
    "text": "消息正文（必填，也兼容 content/body 别名，上限 100000 字符）",
    "actor": "发送者姓名（可选，兼容 sender）",
    "conversation": "所属群聊/频道/来源名（可选，兼容 channel/chat；mode=all 时自动按此分窗并加入目录）",
    "title": "可选标题（如邮件主题/会议名）",
    "kind": "message | email | meeting | note（默认 message）",
    "occurredAt": "ISO-8601 或 Unix 秒/毫秒（默认服务器当前时间）",
    "externalId": "稳定唯一 ID（可选，用于重放去重；默认自动生成）",
    "subject": { "id": "feed:project-alpha", "kind": "feed", "label": "Alpha 项目群" }
  }
  ```
- **智能容错**：
  - `mode="all"` 且未传 `subject` 时，自动按 `conversation` 生成 `feed:<conversation>`（或 `feed:default`）并写入目录；
  - `mode="selected"` 且仅启用 1 个监控对象时，未传 `subject` 会自动绑定到该唯一对象；启用多个对象且未传 `subject` 时返回明确可选 `validTargets` 列表；
  - 每次推送新出现的 `subject` 都会自动登记到目录（不自动启用），方便用户后续一键勾选。

### 路径 B：完整多会话桥接协议（如 WeFlow 独立桥、大型 IM 桥）
1. `GET /api/v1/ingest/config`：拉取本来源 `monitoring` 范围与 `paused` 状态（同时返回 `endpoints` 与 `limits`）；
2. `POST /api/v1/ingest/catalog`：上报可用会话列表 `{ "subjects": [{ "id", "kind", "label" }] }`（仅作发现，不自动开启接收）；
3. `POST /api/v1/ingest/events`：严格批量提交 `{ "events": [...] }`（必须含 `externalId`、`occurredAt` 带时区 ISO、`kind`、`text`，`selected` 模式必须含匹配 `subject`）；
4. `POST /api/v1/ingest/heartbeat`：定时上报 `{ "status": "ok" }` 或 `{ "status": "error", "errorCode": "E_..." }`，避免长期无新消息时被标为静默。

---

## 五、实战示例：以 WeFlow 独立桥为例帮用户配置

当用户说「帮我用 WeFlow 把电脑微信接入监控，但这台电脑没装桌面客户端（或我想用命令行桥）」时：

1. **先确认合规与前置条件**：告知用户 WeFlow 为独立开源项目（CC BY-NC-SA 4.0 非商用限制），请用户先在运行微信的电脑自行安装、核实许可，并在 WeFlow「设置 → API 服务」开启本地 HTTP API（默认 `http://127.0.0.1:5031`，仅本机回环）。
2. **创建自定义信息源**：调用 `custom_source(action="create", name="微信 (WeFlow 独立桥)", kind="wechat", mode="all", cloud_analysis=true)`（或先 `mode="selected"`，首次跑完目录发现后再让用户挑选具体群聊/联系人）。
3. **保存凭据并启动桥**：
   - 将返回的 `config_json` 安全保存为本机 `anywhereai-source.json`（权限 `chmod 600`，绝不写入公开仓库）；
   - 在仓库 `platform/` 目录运行（Node 24+，零额外依赖）：
     ```bash
     AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
       node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --once
     ```
     （若 WeFlow 开启了鉴权，额外设置 `WEFLOW_API_TOKEN=<令牌>`；单次验证通过后去掉 `--once` 即可持续轮询，加 `--state ~/.anywhereai-weflow.json` 持久化游标）。
   - 若用户要求你直接在其已配对电脑上协助落地配置脚本：可通过 `agent_send` 派给该设备上的执行 Agent 完成脚本编写与测试（注意遵守管理者边界与令牌安全，绝不把明文 token 写入源码或公开日志）。
4. **收窄监控范围与设置关注偏好**：同步发现目录后，调用 `custom_source(action="get", id="src_xxx")` 列出发现的群聊与联系人，帮用户把不关心的群关闭（切为 `mode="selected"`），并为重点群填好 `note`。

---

## 六、常见排错速查

| 现象 / 状态码 | 常见原因 | 排查动作 |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | 令牌填错、未带 `Bearer ` 前缀，或已轮换失效 | 核对 `Authorization: Bearer aai_...`；必要时 `rotate_token` |
| `403 E_FORBIDDEN` | 信息源处于暂停状态 | 调用 `custom_source(action="resume", id="...")` |
| `400 E_VALIDATION` | 缺少 `text`、`occurredAt` 格式不对，或 `selected` 模式多对象未指明 `subject` | 先用 `?dryRun=true` 校验并查看报错 `issues` / `validTargets` |
| `accepted: 0, filtered: N` | 处于 `mode="selected"` 白名单，推送的 `subject.id` 或 `subject.kind` 未启用 | 调 `get` 查看 `catalog` 与 `monitoring.targets`，用 `update` 启用对应对象或切 `mode="all"` |
| `409 E_CONFLICT` | 重复使用同一 `externalId` 但正文内容被改过 | 保持每条不可变消息的 `externalId` 稳定，编辑版请使用新 ID 或明确版本后缀 |
| 状态显示 `超过静默阈值` (`stale`) | 长时间既无新消息也无心跳 | 在轮询脚本中定期调用 `POST /api/v1/ingest/heartbeat`（`{"status":"ok"}`），或调大 `stale_after_minutes` |

---

## 七、向用户回复的检查清单
- 讲清**能力上限与合规边界**（尤其当用户问为什么没内置微信/企微/iMessage 时，用 WeFlow 作为正向例子说明开放接口的强大与合规分工）。
- 若刚创建/轮换了 `ingest_token`，只提供给用户本人安全保存，并提醒 `chmod 600`、勿提交仓库、勿放入 URL；若已帮用户直接写入设备配置文件，无需在聊天正文重复刷屏明文密钥。
- 用自然语言告知在界面「**信息源**」页可随时查看接收记录、勾选监控对象、调整自动整理审批级别（L1/L2/L3），并附上 GitHub 完整接入文档链接供随时查阅。
