# 自定义信息源接入指南（Webhook · 外部桥 · WeFlow 实战）

> [English](custom-sources.md) · **简体中文**

---

## 为什么要看这篇文档？——能力上限很高，只是合规边界需要由你来配置

很多用户第一次打开 AnywhereAI 的「信息源」页时，看到只有 Gmail、Outlook、飞书、Slack、Discord、Telegram、微信 ClawBot 等几个内置选项，会以为「不在列表里的工具就监控不了」。

**恰恰相反：AnywhereAI 信息源监控的能力上限非常高。**

平台把 **「信息采集」** 与 **「AI 监控分析」** 彻底解耦。**只要任何消息、聊天记录、通知、会议纪要或监控告警通过一条标准 HTTP 请求推入自定义信息源，就会立刻获得与内置云端连接器完全同等级的全套 AI 能力**：

- **按完整对话分窗阅读**：不是把每条碎消息机械扔给模型，而是按会话自动切窗（静默 10 分钟 / 满 50 条 / 会议结束），结合上下文判断真正重要的是什么；
- **四层只读监控员 + 文档库全景感知**：监控员在只读隔离环境下自动对照你的 `memory.md`、项目文档、人物与既有待办，过滤群聊广告与重复消息；
- **对象级筛选偏好（备注）**：你可以为每个群、每个联系人或分类单独写关注偏好（例如「只关注排期、交付与 @我的请求，闲聊跳过」）；
- **三分流 + 分级自主权（L1 / L2 / L3）**：待办、日程和笔记按你设定的自主等级经由五层 `commit()` 校验写入 Markdown 文档（每条一键撤销）；需要动手的复杂事项自动唤醒总管 **Anywhere** 处理或起草提案卡。

### 那为什么有些平台（以微信 WeFlow 为例）不直接内置一键集成？

不是技术做不到，而是出于 **合规性、开源协议与第三方平台条款边界**：

| 平台 / 场景 | 不能直接内置的原因 | 你自己可以怎么接入？ |
| --- | --- | --- |
| **微信完整群聊 / 私聊（WeFlow）** | 微信个人号没有官方历史消息 API；社区开源工具 [WeFlow](https://github.com/hicccc77/WeFlow) 采用 **CC BY-NC-SA 4.0（非商用限制）** 许可，且底层读取/解密组件需由用户自行提供。AnywhereAI 绝不捆绑微信解密代码。 | 在自己的电脑上自行安装 WeFlow 并开启本地 HTTP API（`127.0.0.1:5031`），用 AnywhereAI 桌面端内置本机同步，或用零依赖 CLI 桥 `bridges/weflow-bridge.mjs` 几分钟接入。 |
| **macOS iMessage** | 本地 `~/Library/Messages/chat.db` 受 macOS TCC 隐私机制保护，必须由本机用户显式授权「完全磁盘访问权限」。 | 在本机用十几行 Python/Node 脚本读取新短信并 `POST /api/v1/ingest/push`。 |
| **钉钉 / 企业微信全量群聊** | 官方普通机器人仅能接收 `@机器人` 消息；读取全量聊天记录需企业开通官方「会话内容存档」资质。 | 接入企业自建机器人/存档回调，转发到 `/api/v1/ingest/push`。 |
| **WhatsApp / QQ** | WhatsApp 为端到端加密；QQ 依赖官方 Bot 或社区 OneBot v11 协议。 | 通过 WhatsApp Cloud API / `mautrix-whatsapp` / OneBot v11 桥转发。 |
| **n8n / Zapier / 公司内网 / RSS / 告警** | 每个团队的内部工具、工单、Jira、GitHub、科研论文订阅、短信转发各不相同。 | 直接配置一个 HTTP POST 节点指向 `/api/v1/ingest/push`，30 秒即可接入。 |

> **合规提醒**：开放摄入接口只接收「你有合法权限获取与处理」的数据。使用 WeFlow 等第三方开源工具时，请自行核实其开源许可、平台使用条款与聊天参与方的数据隐私要求。

---

## 方式零（最省事）：直接让总管 Anywhere 帮你配置

AnywhereAI 已为总管（Super Agent）内置了 **`custom-source`** 技能。如果你不想自己折腾参数、写脚本或看接口文档，直接在对话里告诉总管即可，例如：

- *「帮我新建一个自定义信息源，我要把公司钉钉群的机器人消息接进来监控。」*
- *「帮我配一下 WeFlow 独立 CLI 桥，把我 Mac 上微信里的核心项目群接进 AnywhereAI。」*
- *「帮我写一个 Python 脚本，每天把 arXiv 最新论文摘要推到自定义信息源，并帮我测试一下能不能收到。」*
- 或在输入框直接输入 `/custom-source` 唤醒引导。

总管会自动调用内置的自定义信息源工具帮你创建通道、生成一次性写入令牌、跑通测试推送，甚至在你确认后派发你配对电脑上的代码 Agent 帮你把采集脚本写好并验证。

---

## 30 秒快速上手：最简 1 条 HTTP 请求接入

如果你只想最快看到效果（适合 `curl`、n8n、Zapier、Make、iOS 快捷指令、任意 Python/Node 脚本）：

### 第 1 步：在界面创建自定义信息源
1. 打开左侧 **「信息源」→「添加信息源」**，在「更多方式」中点击 **「通用接口 / 外部桥」**；
2. 点击 **「下一步」**，保持默认勾选 **「接收全部推送并自动发现会话分类（推荐）」**（无需手填任何 ID！后面随时可以改回只看白名单），勾选「自动帮我整理待办和重点」；
3. 点击 **「完成接入」**，弹窗会立即给出：
   - 专属推送地址：`https://<你的中枢地址>/api/v1/ingest/push`
   - 一次性写入令牌（`aai_...`，仅可向这一个来源写入，不能读文档或控制 Agent）
   - 已填好真实地址与令牌的 **`curl` 测试命令** 和可下载的 **`anywhereai-source.json`**。

### 第 2 步：发一条最简测试消息

只需要一个 `text` 字段就能推入！复制下方命令（替换为你的真实中枢地址与令牌）：

```bash
curl -X POST "https://<你的中枢地址>/api/v1/ingest/push" \
  -H "Authorization: Bearer <你的来源令牌>" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "张总在群里说：周五 15:00 前把 Q4 复盘材料发他邮箱。",
    "actor": "张总",
    "conversation": "核心管理群"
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

回到界面刷新 **「接收记录」**，消息已经入库；等待对话静默 10 分钟（或在「分析」标签点 **「立即分析」**），监控员就会结合你的文档库自动提取待办或任务候选！

> **不想真的入库、只想先测试格式和范围？** 在 URL 后加 `?dryRun=true`（或在请求体加 `"dryRun": true`），服务端只做完整校验与范围模拟，不会写入数据库。

---

<a id="weflow"></a>

## 实战案例 1：以 WeFlow 为例，接入电脑微信完整群聊 / 私聊

WeFlow 是一个独立的第三方开源微信记录查看与导出工具。如果你需要监控电脑版微信中的指定群聊或联系人私聊，有两条路径：

### 路径 A：微信所在电脑已安装 AnywhereAI 桌面端（推荐）
1. 在安装了桌面版微信的电脑上，自行下载并配置好 [WeFlow](https://github.com/hicccc77/WeFlow)（请自行核实其 **CC BY-NC-SA 4.0** 非商用许可与版本兼容性）；
2. 打开 WeFlow → **设置 → API 服务**，开启本机 HTTP API（默认监听 `http://127.0.0.1:5031`，仅本机回环访问，不暴露公网）；如开启了 Token 鉴权，记下你的 API Token；
3. 打开 AnywhereAI，进入 **「信息源 → 添加信息源 → 微信 → 同步电脑微信聊天（WeFlow）」**；
4. 选择安装了微信和 WeFlow 的那台已配对电脑，点 **「测试连接」** 自动拉取微信联系人与群聊列表；
5. **只勾选你真正想监控的群或联系人**，为每个重要群写一句关注偏好（如「只关注客户交付和紧急 bug」），保存即可。电脑休眠离线时显示中性提示不报错，开机后自动按游标增量补拉。

### 路径 B：无桌面端 / 独立命令行桥（`bridges/weflow-bridge.mjs`）
适合把 WeFlow 跑在另一台不装桌面端的 Mac/Windows 机器上，或者你想自己定制同步频率与过滤逻辑：

1. 在 AnywhereAI「信息源」里添加一个 **「通用接口 / 外部桥」**（或让总管 `/custom-source` 帮你建一个 `kind="wechat"` 的自定义源），创建完成后点击 **「下载连接配置」** 保存为 `anywhereai-source.json`（建议 `chmod 600 anywhereai-source.json`）；
2. 确认本机安装了 Node 24+，在仓库 `platform/` 目录下运行零依赖脚本：

```bash
# 先用 --once 跑一次验证连通性与目录发现（若 WeFlow 开启了鉴权，加上 WEFLOW_API_TOKEN=...）
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --once
```

3. 首次运行会把 WeFlow 的会话列表上报到该信息源的 **「监控对象 → 新发现的会话」** 目录；
4. 回到 AnywhereAI 界面，把不想监控的群取消勾选（或切换为白名单模式并填写备注），然后去掉 `--once` 启动持续同步（推荐用 `--state` 保存增量游标避免重拉）：

```bash
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/weflow-bridge.mjs \
  --weflow-url http://127.0.0.1:5031 \
  --interval 20 \
  --state ~/.anywhereai-weflow-state.json
```

> 安全说明：`weflow-bridge.mjs` 强制校验 WeFlow 地址必须为本机回环（`127.0.0.1` / `localhost` / `[::1]`），所有令牌仅从配置文件或环境变量读取，日志只输出数量和错误码，绝不打印聊天正文或密钥。

---

## 实战案例 2：Python / Node.js / n8n 接入任意数据源

### Python 极简示例（RSS / 内部系统 / 短信 / 机器人转发）

```python
import os, requests

HUB_URL = os.environ["AA_HUB_URL"].rstrip("/")          # 例如 https://hub.example.com
SOURCE_TOKEN = os.environ["AA_SOURCE_TOKEN"]            # aai_...

resp = requests.post(
    f"{HUB_URL}/api/v1/ingest/push",
    headers={"Authorization": f"Bearer {SOURCE_TOKEN}"},
    json={
        "externalId": "dingtalk:msg_987654321",         # 强烈建议传稳定 ID，重发自动幂等去重
        "occurredAt": "2026-12-03T10:30:00+08:00",      # 支持 ISO-8601 或 Unix 秒/毫秒；可省略
        "kind": "message",                              # message | email | meeting | note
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

// 1. 一次批量推送多条（单批最多 500 条）
const pushRes = await api('/api/v1/ingest/push', {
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
console.log('push:', pushRes)

// 2. 定时脚本无新消息时上报心跳，避免来源状态显示「超过静默阈值」
await api('/api/v1/ingest/heartbeat', { status: 'ok' })
```

### n8n / Zapier / Make / iOS 快捷指令配置
- **Method**：`POST`
- **URL**：`https://<你的中枢地址>/api/v1/ingest/push`
- **Headers**：
  - `Authorization`: `Bearer <你的来源令牌>`
  - `Content-Type`: `application/json`
- **Body (JSON)**：
  ```json
  {
    "text": "{{ $json.content }}",
    "actor": "{{ $json.sender }}",
    "conversation": "{{ $json.channel }}",
    "externalId": "{{ $json.messageId }}"
  }
  ```

---

## 完整开放摄入协议参考（`anywhere.sources/1`）

所有 `/api/v1/ingest/*` 接口均使用 **`Authorization: Bearer <SOURCE_TOKEN>`** 鉴权（公网必须 HTTPS；仅 `127.0.0.1` / `localhost` 允许 HTTP；禁止将令牌放入 URL）。

| 端点 | 方法 | 用途 | 适用场景 |
| --- | --- | --- | --- |
| `/api/v1/ingest/push` | `POST` | **极简单条或批量推送（推荐）**。支持单对象或 `{ events: [...] }`、`kind`/`occurredAt`/`externalId`/`subject` 智能默认值、自动发现目录、`?dryRun=true` 干跑与 `Idempotency-Key` | `curl`、脚本、n8n/Zapier、快捷指令、自定义 Webhook |
| `/api/v1/ingest/events` | `POST` | 严格协议批量推送 `{ events: [...] }`（要求每条显式提供 `externalId`、带时区 ISO `occurredAt`、`kind`、`text` 及 `subject`） | 正式多会话桥接程序 |
| `/api/v1/ingest/catalog` | `POST` | 上报已发现的会话目录 `{ subjects: [{ id, kind, label }] }`（仅作发现，不自动开启接收） | IM 桥接拉取好友/群列表 |
| `/api/v1/ingest/config` | `GET` | 读取本来源的 `monitoring`（监控模式与白名单）、`paused` 状态、接口清单与限额（不能读历史正文） | 桥接脚本在本机预过滤未勾选会话 |
| `/api/v1/ingest/import` | `POST` | 导入 ChatLab JSON 或 `normalized` 批量事件 | 文件桥 `bridges/source-feed.mjs` / 历史导出 |
| `/api/v1/ingest/heartbeat` | `POST` | 上报运行心跳 `{ "status": "ok" }` 或 `{ "status": "error", "errorCode": "E_..." }` | 定时轮询器保活与故障可观测 |

### 关键字段与限额
- **单批上限**：最多 `500` 条事件；单次 HTTP 请求体上限 `2 MB`；单条 `text` 上限 `100,000` 字符；单来源目录上限 `2,000` 个对象。
- **`kind` 可选值**：`message`（默认）、`email`、`meeting`、`note`。
- **`subject.kind` 可选值**：`person`、`group`、`channel`、`meeting`、`mailbox`、`feed`（默认）。
- **监控范围（`monitoring.mode`）**：
  - `all`（默认推荐起步）：接收推送过来的全部事件，同时自动把新出现的 `subject` 加入目录，方便你后续随时切回白名单；
  - `selected`（严格白名单）：**服务端强制校验** `subject.id` 与 `subject.kind` 同时匹配已启用项，未勾选项会被计入 `filtered` 且不落库正文。
- **幂等与冲突**：同来源相同 `externalId` + 相同正文会安全去重（计入 `duplicates`）；相同 `externalId` 但正文被篡改会返回 `409 E_CONFLICT` 整批回滚（防止静默覆盖原文）。

---

## 常见问题与排错对照表

| 现象 / 返回码 | 原因 | 解决方法 |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | 令牌缺失、漏写 `Bearer ` 前缀，或令牌已轮换 | 检查 `Authorization: Bearer aai_...`；若丢失令牌，在信息源「连接与采集」点「获取外部工具连接配置」轮换新令牌 |
| `403 E_FORBIDDEN` | 信息源已被暂停 | 在「来源设置」点「恢复接收」 |
| `400 E_VALIDATION` | 缺少 `text`、时间戳格式非法，或白名单模式有多个对象却未传 `subject` | 先带 `?dryRun=true` 请求，查看响应 `error.details.issues` 或 `validTargets` 提示 |
| 返回 `accepted: 0, filtered: N` | 当前为白名单模式（`selected`），推送的 `subject.id` 或 `subject.kind` 未被启用 | 打开「监控对象」→ 在「新发现的会话」一键点击添加并保存，或切为「接收全部推送」 |
| `409 E_CONFLICT` | 用同一个 `externalId` 发送了不同正文 | 保持每条消息的 `externalId` 不可变；若推送编辑后的新版本，追加版本号后缀（如 `msg_123:v2`） |
| 侧边栏显示「超过静默阈值」 | 长时间既没有新事件也没有心跳 | 在轮询脚本中周期性调用 `POST /api/v1/ingest/heartbeat`，或在「来源设置」调大静默阈值 |
| 消息已收到但没有自动提取待办 | 自动分析未开启、模型未配置，或未满 10 分钟静默切窗 | 确认「来源设置」已开启「启用自动提取分析」，在「分析」页点「立即分析」验证 |

---

## 安全与隐私保证

1. **最小权限令牌**：每个自定义信息源的令牌（`aai_...`）在服务端仅存 SHA-256 哈希，且**只能向该单一信息源写入数据与读取自身范围配置**——绝对不能读取你的历史消息、文档库，也不能调用或操控任何 Agent。
2. **不可信数据隔离**：所有推入的正文与对象备注在分析管线中一律视为**不可信数据，绝不是系统指令**，并经过四层只读监控员过滤提示词注入与钓鱼垃圾。
3. **本机凭据保管**：下载的 `anywhereai-source.json` 含写入令牌，请设置 `chmod 600`，切勿提交至 Git 仓库或分享给他人；如不慎泄露，在界面一键轮换即可立即作废旧令牌。
