# 通用自定义信息源接入指南（会议纪要 · 多平台聊天 · 本地目录 · Webhook 与脚本）

> [English](custom-sources.md) · **简体中文**

---

## 一、这套接入体系是为「任意数据源」设计的

AnywhereAI 把 **「信息采集」** 与 **「AI 监控分析」** 彻底解耦。内置的 Gmail、Outlook、飞书、Slack、Discord、Telegram、微信 ClawBot 只是开箱即用的云端连接器；**只要你把任何文本——无论是自己存的会议记录、录音转写、Markdown 笔记、其他平台的聊天记录，还是企业告警、RSS 或自写脚本的输出——通过标准 HTTP 接口或本地桥推入，就会立刻获得与内置源完全同等级的全套 AI 监控能力**：

- **按对象独立分窗**：不同群聊、联系人、会议之间严格隔离分窗，互不串窗、不漏消息；聊天默认静默 10 分钟或满 50 条关窗，**会议纪要（`meeting`）与笔记（`note`）采用 1 分钟快速防抖关窗**（同一批分段推送的会议内容仍聚合在同一窗口内）。
- **长文与标题完整读取**：单条入库上限 100,000 字，监控员窗口工具预算 32 KB、单条直读上限 12,000 字并完整透传 `title`；超过 6,000 字的超长会议转写可按章节分段同批推送，确保监控员一字不漏。
- **四层只读监控员 + 文档库全景对照**：自动结合你的 `memory.md`、进行中项目、人物文档与已有待办做相关性过滤与去重；支持为每个会议、群聊或分类单独填写自然语言提取偏好（`note`）。
- **三分流 + L1/L2/L3 自主权**：纯事实归档（`doc_patch`）、静态备忘（`todo`）与需行动事项（`task` 自动唤醒总管 Anywhere 协调处理）统一走五层 `commit()` 校验，每条支持一键撤销。

### 哪些场景适合用自定义接入？

| 场景 | 数据形态 | 推荐方式 |
| --- | --- | --- |
| **自己保存的会议记录 / 录音转写 / 本地笔记** | 飞书妙记、腾讯会议、Zoom、Otter、Granola、Whisper 导出的 `.md` / `.txt` / `.json` | 界面直接上传 `.md`/`.txt`，或运行零依赖目录桥 `bridges/folder-bridge.mjs` 持续监听文件夹 |
| **各类聊天平台记录** | 钉钉、企业微信、iMessage、QQ、WhatsApp、自建机器人、内部 IM、微信（WeFlow） | 通过机器人回调、社区桥接或定时轮询脚本推送到 `POST /api/v1/ingest/push` |
| **自动化工具与业务流** | n8n、Zapier、Make、iOS 快捷指令、GitHub/Jira Webhook、RSS、arXiv、服务器告警 | 配 1 个 HTTP POST 节点指向 `/api/v1/ingest/push`，最小载荷只需 `{"text":"..."}` |

> **合规边界说明**：对于没有官方开放 API 或受非商用协议/系统隐私权限约束的平台（如微信个人聊天、macOS iMessage `chat.db`、企业微信/钉钉全量存档），AnywhereAI **不内置破解、解密或绕过权限的代码**；由你在自己有合法权限的范围内通过开放接口或独立本机工具接入。

---

## 二、最省事的方式：直接让 Agent 按公共 Markdown 技能帮你接

AnywhereAI 在**每台设备的公共技能目录**以纯 Markdown 文件提供通用接入技能（不打包进代码）：

- **默认位置**：`~/.anywhereai/skills/custom-source/SKILL.md`（即 `$AA_HOME/skills/custom-source/SKILL.md`，可通过环境变量 `AA_SKILLS_DIR` 自定义）
- **仓库母版**：[`skills/custom-source/SKILL.md`](../../skills/custom-source/SKILL.md)

无论是服务器总管 **Anywhere**，还是你在电脑上配对的 **Claude Code、Codex、DSH、OpenCode、Cursor**，都可以直接按需读取这份 Markdown 技能，无需任何编译打包；你也可以直接修改它或往 `~/.anywhereai/skills/` 里放入新的 `<技能名>/SKILL.md`。

直接对总管或本地 Agent 说即可：
- *「按 `custom-source` 技能帮我把 `~/Documents/Meetings` 目录下的会议纪要接进 AnywhereAI 监控。」*
- *「按 `custom-source` 技能帮我新建一个自定义信息源，把钉钉项目群的机器人消息接进来，并跑通测试。」*
- *「按 `custom-source` 技能帮我写个脚本，每天把 arXiv 论文摘要推到自定义信息源。」*

---

## 三、30 秒快速上手：1 条 HTTP 请求接通任意来源

### 第 1 步：创建自定义信息源
1. 打开 **「信息源 → 添加信息源」**，在「更多方式」中选择 **「会议纪要」**（选外部桥接）或 **「通用 Webhook / 外部桥」**；
2. 保持默认勾选 **「接收全部推送并自动发现会话分类（推荐）」**（无需手填对象 ID，推入后自动归类发现，随时可切回白名单）；
3. 完成接入后，弹窗立即给出：
   - 推送地址：`https://<你的中枢地址>/api/v1/ingest/push`
   - 一次性写入令牌（`aai_...`，仅可写入这一个信息源）
   - 可直接复制的 `curl` / Python / Node.js 示例与可下载的 `anywhereai-source.json`（建议 `chmod 600`）。

### 第 2 步：推一条测试数据
最小只需要 `text` 字段；会议记录推荐同时传 `kind: "meeting"` 和 `title`：

```bash
curl -X POST "https://<你的中枢地址>/api/v1/ingest/push" \
  -H "Authorization: Bearer <你的来源令牌>" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "meeting",
    "title": "Q4 发布评审会",
    "actor": "会议纪要",
    "text": "决议：1) 周五 15:00 前完成回归验证（负责人：张三）；2) 下周一上线新版本监控。"
  }'
```

返回示例：

```json
{
  "ok": true,
  "accepted": 1,
  "duplicates": 0,
  "filtered": 0,
  "sourceId": "src_xxxxxxxxxxxx",
  "receivedAt": 1764720000000,
  "eventIds": ["push_9c1a..."],
  "discoveredSubjects": 1
}
```

> **只想验证格式与白名单、不想入库？** 在 URL 后加 `?dryRun=true`（或在 Body 中加 `"dryRun": true`）。

---

## 四、实战场景 1：自己保存的会议记录与本地笔记文件夹

### 方式 A：在界面直接上传 `.md` / `.txt` / `.json`（适合偶尔手动导入）
- 在 **「信息源 → 添加信息源 → 会议纪要 → 文件/文本导入」**，或进入已有信息源详情页的「导入」区，直接选择 `.md`、`.markdown`、`.txt` 或 `.json` 文件；
- 平台会自动提取 YAML `title` 或首个 `# 标题`，长文超过 6,000 字自动按章节/段落分块，避免被截断。

### 方式 B：用零依赖目录桥 `bridges/folder-bridge.mjs` 自动监听文件夹（推荐）
适合把飞书妙记、腾讯会议、Zoom、Otter、Granola、Whisper 录音转写或手写 Markdown 纪要统一存到一个本地目录（如 `~/Documents/Meetings`），让 AnywhereAI 自动监控新增与修改：

1. 在界面新建一个「会议纪要 → 外部桥接」信息源（`mode="all"`），下载 `anywhereai-source.json` 并设 `chmod 600`；
2. 在仓库 `platform/` 目录运行（Node 24+，零额外依赖）：

```bash
# 1) 先用 --once 验证扫描与首次推送
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --state ~/.anywhereai-meetings-state.json \
  --once

# 2) 验证通过后去掉 --once 持续监听（默认每 30 秒检查一次）
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --interval 30 \
  --state ~/.anywhereai-meetings-state.json
```

`folder-bridge.mjs` 自动帮你处理了文档类信息源最容易踩的 3 个坑：
- **长会议转写自动分段**：按 Markdown `#`/`##`/`###` 标题和段落切分为 ≤ 6,000 字片段（可用 `--chunk-chars` 调整），同批推入并归属同一个 `meeting` 监控对象，监控员完整读完不截断；
- **改稿补充不报 `409 E_CONFLICT`**：按文件内容的 SHA-256 生成版本化 `externalId`（`file:<相对路径>:<hash12>:p<序号>`），未修改的文件直接跳过，补充修改后的会议纪要自动作为新版本入库；
- **多格式通吃**：同时支持 `.md`、`.markdown`、`.txt`，以及 `.json`（标准 `normalized` 事件数组或 ChatLab 导出），按 `--group-by file|folder|single` 灵活决定按文件、按子目录还是合并为单一对象监控。

---

## 五、实战场景 2：各类聊天平台记录（通用模式）

无论你用的是钉钉、企业微信、iMessage、QQ、WhatsApp、公司自研 IM，还是自建聊天机器人，接入模式完全一致：**把每条聊天消息映射成标准事件发给 `POST /api/v1/ingest/push`（或严格批量接口 `/api/v1/ingest/events`）**。

### 推荐字段映射

```json
{
  "externalId": "<平台>:<会话ID>:<原消息ID>",
  "occurredAt": "2026-12-03T10:30:00+08:00",
  "kind": "message",
  "actor": "发送者昵称（自己发的建议写「我」）",
  "conversation": "群名或联系人名称",
  "text": "消息正文（引用回复可前置 > 原文）",
  "subject": {
    "id": "<平台>:<group|person>:<稳定会话ID>",
    "kind": "group",
    "label": "群名或联系人名称"
  }
}
```

### 常见平台对接思路
- **钉钉 / 企业微信**：在企业自建机器人或官方会话存档回调服务中，收到事件后直接 `POST /api/v1/ingest/push`；
- **macOS iMessage**：在你已显式授予「完全磁盘访问权限」的本机上，用定时 Python/Node 脚本按 `ROWID` 游标只读查询 `~/Library/Messages/chat.db` 并批量推送；
- **WhatsApp / QQ**：接入 WhatsApp Cloud API、`mautrix-whatsapp` 或 OneBot v11 回调，把收到的群聊/私聊消息转发到 `/api/v1/ingest/push`；
- **多会话桥接最佳实践**：轮询循环先 `GET /api/v1/ingest/config` 检查 `paused` 与 `monitoring` 范围 → `POST /api/v1/ingest/catalog` 上报会话列表 → 仅在本机拉取并上传已勾选对象的消息 → 周期性上报 `POST /api/v1/ingest/heartbeat`。

<a id="weflow"></a>

### 参考案例（合规边界示例）：微信个人记录 via WeFlow
微信个人号没有官方历史消息 API；第三方开源工具 [WeFlow](https://github.com/hicccc77/WeFlow) 采用 **CC BY-NC-SA 4.0（非商用限制）** 许可，且其 5.0+ 源码不再内置微信读库/解密组件（需用户自行配置合规组件）。因此 AnywhereAI **绝不捆绑微信解密代码**；如果你已在运行微信的电脑上自行安装配置好可正常读取记录的 WeFlow 并开启「设置 → API 服务（`127.0.0.1:5031`）与 API Token」，可通过以下任一路径接入：
1. **桌面端本机同步**：在界面选择 **「信息源 → 添加信息源 → 微信 → WeFlow 本机同步」**，选中对应电脑并填写 API Token；
2. **独立命令行桥**：创建自定义信息源并下载 `anywhereai-source.json` 后运行：
   ```bash
   AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
   WEFLOW_API_TOKEN=<你的WeFlow_Token> \
     node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --state ~/.anywhereai-weflow.json
   ```

---

## 六、实战场景 3：Python / Node.js / n8n / 快捷指令与任意脚本

### Python 极简示例（RSS / 告警 / 内部系统 / 聊天转发）

```python
import os, requests

HUB_URL = os.environ["AA_HUB_URL"].rstrip("/")
SOURCE_TOKEN = os.environ["AA_SOURCE_TOKEN"]

resp = requests.post(
    f"{HUB_URL}/api/v1/ingest/push",
    headers={"Authorization": f"Bearer {SOURCE_TOKEN}"},
    json={
        "externalId": "dingtalk:ops-oncall:msg_987654321",
        "occurredAt": "2026-12-03T10:30:00+08:00",
        "kind": "message",  # message | email | meeting | note
        "actor": "李四",
        "conversation": "研发值班群",
        "text": "线上支付回调延迟升高，请今天 14:00 前排查一下网关重试配置。",
        "subject": {
            "id": "dingtalk:group:ops-oncall",
            "kind": "group",
            "label": "研发值班群",
        },
    },
    timeout=15,
)
resp.raise_for_status()
print(resp.json())
```

### Node.js 24+ 批量推送 + 心跳示例（零外部依赖）

```js
const HUB_URL = process.env.AA_HUB_URL.replace(/\/+$/, '')
const TOKEN = process.env.AA_SOURCE_TOKEN

async function api(path, body) {
  const res = await fetch(`${HUB_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return res.json()
}

await api('/api/v1/ingest/push', {
  events: [
    {
      externalId: 'feed:rss:2026-12-03-01',
      kind: 'note',
      actor: 'arXiv cs.AI',
      conversation: '每日论文速递',
      title: 'Memory-Augmented Agent Benchmarks',
      text: '摘要：提出了一套面向长周期个人助理的记忆与工具评估基准……',
    },
  ],
})

await api('/api/v1/ingest/heartbeat', { status: 'ok' })
```

### n8n / Zapier / Make / iOS 快捷指令
- **Method**：`POST`
- **URL**：`https://<你的中枢地址>/api/v1/ingest/push`
- **Headers**：`Authorization: Bearer <你的来源令牌>`、`Content-Type: application/json`
- **Body**：
  ```json
  {
    "kind": "note",
    "title": "{{ $json.title }}",
    "text": "{{ $json.content }}",
    "actor": "{{ $json.sender }}",
    "conversation": "{{ $json.channel }}",
    "externalId": "{{ $json.id }}"
  }
  ```

---

## 七、完整开放摄入协议参考（`anywhere.sources/1`）

所有 `/api/v1/ingest/*` 接口统一采用 **`Authorization: Bearer <SOURCE_TOKEN>`** 鉴权（公网必须 HTTPS；仅 `127.0.0.1` / `localhost` / `[::1]` 允许 HTTP；禁止将令牌放入 URL）。

| 端点 | 方法 | 用途 | 适用场景 |
| --- | --- | --- | --- |
| `/api/v1/ingest/push` | `POST` | **推荐主入口**：单条或 `{ events: [...] }` 批量推送、字段别名（`content`/`body`/`sender`/`channel`/`chat`/`id`）、自动归类目录、`?dryRun=true` 与 `Idempotency-Key` | 会议纪要、目录桥、脚本、n8n/Zapier、Webhook |
| `/api/v1/ingest/events` | `POST` | 严格协议批量推送 `{ events: [...] }`（要求每条显式含 `externalId`、带时区 ISO `occurredAt`、`kind`、`text` 与 `subject`） | 正式多会话 IM 桥 |
| `/api/v1/ingest/catalog` | `POST` | 上报已发现对象 `{ subjects: [{ id, kind, label }] }`（仅作发现，不自动启用） | 拉取好友/群/会议清单 |
| `/api/v1/ingest/config` | `GET` | 读取本来源 `monitoring`、`paused`、端点清单与限额（无权读历史正文） | 本机预过滤未选会话 |
| `/api/v1/ingest/import` | `POST` | 导入 `normalized` 或 ChatLab JSON 批次 | 单文件桥 `bridges/source-feed.mjs` |
| `/api/v1/ingest/heartbeat` | `POST` | 上报运行心跳 `{ "status": "ok" }` 或 `{ "status": "error", "errorCode": "E_..." }` | 定时轮询器保活与状态展示 |

### 关键字段与限额
- **单批上限**：最多 `500` 条事件；单次 HTTP 请求体上限 `2 MB`；单来源目录上限 `2,000` 个对象。
- **单条正文与标题**：入库 `text` 上限 `100,000` 字、`title` 上限 `500` 字；监控员单窗口读取上限 32 KB、单条直读 `12,000` 字并完整读取 `title`（超过 6,000 字的长会议纪要推荐分段推送）。
- **`kind` 可选值**：`message`（默认）、`meeting`、`note`、`email`。
- **`subject.kind` 可选值**：`meeting`、`person`、`group`、`channel`、`mailbox`、`feed`（默认）。当 `mode="all"` 未传 `subject` 时，系统自动按 `kind` 归类为 `meeting:<名称>`、`mailbox:<名称>` 或 `feed:<名称>`。
- **幂等与改稿**：同来源相同 `externalId` + 相同正文自动去重（`duplicates`）；相同 `externalId` 但正文被改动返回 `409 E_CONFLICT` 整批回滚。对可编辑的会议记录/笔记，建议把内容 hash 或版本号拼进 `externalId`（`folder-bridge.mjs` 已自动处理）。

---

## 八、排错速查

| 现象 / 返回码 | 原因 | 解决方法 |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | 令牌缺失、漏写 `Bearer ` 前缀，或已轮换 | 核对 `Authorization: Bearer aai_...`；必要时在界面轮换新令牌 |
| `403 E_FORBIDDEN` | 信息源已暂停 | 在「来源设置」点「恢复接收」 |
| `400 E_VALIDATION` | 缺少 `text`、时间戳格式非法，或白名单多对象未传 `subject` | 先加 `?dryRun=true` 查看响应中的 `issues` 或 `validTargets` |
| `accepted: 0, filtered: N` | 白名单模式（`selected`）下该 `subject.id` + `subject.kind` 未启用 | 到「监控对象 → 新发现的会话」勾选启用，或切为「接收全部推送」 |
| `409 E_CONFLICT` | 同一 `externalId` 发送了不同正文 | 聊天保持原消息 ID 不可变；本地改稿纪要请在 ID 后追加内容 hash 或版本号 |
| 侧边栏显示「超过静默阈值」 | 长时间既无新事件也无心跳 | 在定时任务中补发 `POST /api/v1/ingest/heartbeat`，或在设置中调大静默阈值 |
| 消息已收到但未自动提取 | 自动分析未开启、模型未配，或尚在防抖等待窗内 | 确认已开启自动分析；`meeting`/`note` 默认等 1 分钟、聊天默认等 10 分钟，或点「立即分析」 |

---

## 九、安全与隐私保证

1. **最小权限令牌**：来源令牌（`aai_...`）在服务端仅存 SHA-256 哈希，仅可向该单一来源写入事件与读取自身范围配置，不能读取历史消息、文档库或控制 Agent。
2. **不可信数据隔离**：所有推入的正文、标题与对象备注一律视为不可信数据而非系统指令，由四层只读监控员过滤提示词注入与钓鱼垃圾。
3. **本机凭据保管**：`anywhereai-source.json` 含写入令牌，请设 `chmod 600` 并不提交至 Git 仓库；泄露后在界面一键轮换立即作废旧令牌。
