# 总管（Super Agent）跨 Agent 工具与会话摘要簿（设计 v0.1）

补充 `AnywhereAI_平台方案_v1.3.html` §6、`platform/docs/sessions.md`、`todo-sessions.md`。本文只是设计，未实现。
标注：【已核实】= 读过源码/文档；【未核实】= 推断或未读到证据。参考库路径前缀 `data/research/`。

## 0. 结论速览

1. **ASK = fork 后问 fork 不能一步做到统一。** 核实结果：
   - DS-Bot 没有 `ask_bot`；`/btw`→`/side`（侧边对话）是**人**对 Bot 的无工具单轮问答，且明确把 Bot 对 Bot 的 `ask_bot` 列为「另行提案、不在本设计内」（`DS-Bot/docs/plans/2026-10-21-btw.md`「不做什么」）。【已核实】
   - 但 side 的机制（取快照→同构请求→不执行工具→不写入会话历史）本身就是「不打扰地问」，只是不 fork 会话（`ds-bot/src/host/side.js`、`btw.js`；grep 无 fork）。【已核实】
   - DSH 有真正的 session fork：`SessionStore.fork(source, boundary?, childSessionId?)`、Remote `fork`（`deepseek-harness/docs/subsystems/session.md` L709-711、L976、L1246），`AgentTeam` 的 `context: 'fresh'|'fork'`（`docs/subsystems/agent-team.md`）。【已核实】
   - **OAR 对各运行时均不暴露 fork**：`oar/docs/runtimes/claude.md` L160「Fork … are not exposed」、L1770「`--fork-session` 在 `launchArgs` 里被拒」；`codex.md` L1444 `thread/fork` 「present upstream but not on OAR's path」；`grok.md` L293「OAR exposes no fork operation」；`kimi.md` L272「OAR exposes none of those」、`pi.md` L263、`runtime-matrix.md` L810「OAR does not … fork a session」。ACP 层 kimi/opencode 的 `initialize` 声明了 `fork` 能力（`kimi.md` L165、`opencode.md` L774），但 OAR 不用。【已核实】
   - Agents-Anywhere 的 ACP 运行时合同列了 `session.fork` 通用操作，但注明「存在请求类型不代表 Agent 已实现」（`Agents-Anywhere/contracts/acp-runtime/1.1/README.md` L18）。【已核实】
   → 所以 `agent_ask` 要做**能力分层**：`fork`（仅 dsh 类 Agent 原生 + 将来 OAR 补 fork）→ `snapshot`（dsh/DS-Bot 的 side 机制）→ `digest`（用摘要簿回答，不碰会话）→ `readonly-resume`（另开只读副本会话，代价高）。见 §5。
2. **SEND = OAR `Session.deliver()` / DS-Bot `message_bot`**，语义已现成（`now`/`after_turn`/`when_idle`/`interrupt`；`oar/docs/spec/conversation.md` L11-55）。【已核实】
3. **摘要簿 = Hub 里的 append-only `session_digest` 表**，捕获 `turn_ended` + 该轮最后一条 assistant 文本，不存中间轨迹。复用 DS-Bot 的 FTS5 索引做法（`chat-index.js`）与交接笔记预算（`handoffs.js`）。
4. **暴露方式：MCP 为主**（平台工具本来就定为 MCP，v1.3 §6），ds-bot 侧只需极小 patch（每轮注入摘要概览、`anywhere-bridge` 的 MCP 挂载与工具白名单）。

## 1. 已核实的现状（复用点）

| 事项 | 位置 | 结论 |
|---|---|---|
| Chief 工具注册 | `DS-Bot/ds-bot/src/host/tools.js`：`rt.teamTools.push(defineTool({name:'message_bot',…}))` L252；运行时经 `agent.ctx.tools.register(def)`（L1001/1035/1093）挂到每个 Agent | ds-bot 工具=`defineTool` + `rt.teamTools`；新增工具即新增一项 |
| `message_bot` | 同上 L252-300 | 参数 `to/message/reply_to('me'\|'user')/when('now'\|'queue')/request_id`；`request_id` 保证重复调用只送一次；先写 pair 账本再送达 |
| `list_bots` | 同上 L124 | 带状态（等批准/在干活/等别的 Bot/空闲）与未读，见 `2026-10-16-bot-handoffs.md` |
| 停止他人回合 | 同上 L390 | 仅 Main Bot；队列消息随之丢弃 |
| 消息账本 | `host/ledger.js`；`2026-11-10-message-ledger.md` | 群：`bot/ledger/group-<id>.jsonl`；Bot 对：`pair-<id>-<id>.jsonl`；只追加、先写账本再送达 |
| 聊天索引 | `host/chat-index.js` | SQLite FTS5 + trigram（中文无需分词），**由 Session 日志派生，可删可重建**；`read_own_chat` 使用 |
| 分段与交接 | `2026-10-09-context-and-memory.md`、`host/parts.js` `steward.js` `handoffs.js` | 旧段保持可读；交接写 note，有 `handoff-note-budget` 预算 |
| Side chat | `host/side.js` `btw.js` | 快照取「工具调用都有结果」边界；无工具；结果存 `<home>/side/<botId>.json`，不进模型历史 |
| 本地 CLI 接入 | `host/local-agents/{adapter,acp}.js`；`rt.localAgentTools` | ACP `session/load`（`acp.js` L324-349）；**无 fork 调用**（grep 无） |
| DSH 工具注册 | `deepseek-harness/docs/cookbook/adding-a-tool.md` | `ctx.tools.register(defineTool({name,description,parameters,output,execute}))`；插件销毁即注销；`exec.agent.inject({content,source})` 给下一次请求追加上下文（**不唤醒**） |
| DSH MCP 客户端 | `docs/subsystems/mcp.md` | 每个 server 一条 `dsh-mcp-client` 配置；stdio 或 Streamable HTTP；工具像普通工具走权限与取消；错误码 `MCP_TOOL_ERROR/MCP_CONNECTION_CLOSED/MCP_TIMEOUT` |
| DSH 提示词 | `docs/subsystems/system-prompt.md` | `PromptSection` 可由插件注册；**DS-Bot 要求系统提示逐字节稳定以保缓存**（`2026-10-16-bot-handoffs.md`「状态不写进系统提示」）→ 摘要概览不能进 system prompt，要走 `agent.inject` 或工具结果 |
| OAR 投递 | `oar/docs/spec/conversation.md` | `deliver(input,{when,origin})`；`origin.kind: user\|notification\|automation` 记录在请求体、不发给运行时；`inputId` 为 UUID，重试同一逻辑输入必须复用；拒绝时 `landed:"rejected"` + `code/reason` |

## 2. 数据流总览与统一路由

```
总管(dsh+ds-bot, 服务器)
   │  MCP: anywhere-bridge (Streamable HTTP → Hub /mcp)         ← 唯一入口
   ▼
Hub 工具层  ── 权限/预算/账本/租约 ──┐
   │ 目标 Agent 属于                  │
   ├─ 服务器 dsh Bot ──► 本机直调 ds-bot rt（进程内 RPC / 本机 loopback）
   ├─ 设备 Bot / CLI ──► node.session.* (WebSocket) ──► 设备节点 ──► 适配器(OAR 或 ds-bot local-agents)
   └─ 外部 HTTP Agent ──► HTTP 适配器（收/回/报状态）
```

要点：总管对 Agent 一律说「Hub 工具」，**不关心设备在哪**；Hub 按 `agentId → deviceId/kind` 路由（Agent 卡片见 v1.3 §6.2）。节点端的 `node.session.*` 已在 `sessions.md` §5 定义，本文新增 `node.session.fork`、`node.session.snapshot_ask`、`node.session.stop`、`node.session.transcript`、`node.session.digest_pull`（见 §6.3）。

## 3. 摘要簿（Digest Ledger）

### 3.1 目的与边界
让总管不读任何会话原文也知道：每个 Agent 的每个会话在做什么、做完什么、可能掌握哪些上下文，用于调度（选会话、避免重复开会话、判断可否 `agent_ask`）。

**只存「每个 query 的最终回复」**：一个用户/总管输入（query）→ 若干中间步骤（思考、工具调用、中间 assistant 文本）→ 轮结束；摘要簿只记 query + 该轮**最后一条 assistant 文本**。中间轨迹不入簿（要看走 `agent_transcript`）。

### 3.2 数据模型（Hub 数据库）

```sql
-- 会话级（一行一会话，可更新）
CREATE TABLE session_digest_head (
  session_id      TEXT PRIMARY KEY,   -- 平台会话 id（sessions.md Session.id）
  agent_id        TEXT NOT NULL,
  device_id       TEXT,               -- 服务器 Bot 为 NULL/'server'
  engine_ref      TEXT,
  cwd             TEXT,
  title           TEXT,
  started_by      TEXT,               -- you|chief|device
  task_id         TEXT,
  privacy         TEXT NOT NULL,      -- normal|private|sensitive（继承 Agent 与会话；见 §3.8）
  state           TEXT,               -- running|waiting_user|idle|queued|archived（镜像 Session.state）
  turn_count      INTEGER,
  rolling_summary TEXT,               -- ≤ 600 字：会话整体「在做什么/已做完什么」（见 3.5）
  topics          TEXT,               -- JSON 数组，≤ 8 个关键词
  last_turn_at    INTEGER,            -- 最近一轮结束时间
  last_event_seq  INTEGER,            -- 已摄入的 node.session.event 序号（幂等/补漏）
  digest_state    TEXT                -- fresh|stale|degraded（见 3.6）
);

-- 轮级（只追加）
CREATE TABLE session_digest_entry (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT NOT NULL,
  turn            INTEGER NOT NULL,   -- 会话内轮序号；(session_id, turn) 唯一
  turn_ref        TEXT,               -- 引擎侧 turn id / 事件序号区间，用于 agent_transcript 回溯
  query_origin    TEXT,               -- you|chief|agent:<id>|automation|notification（OAR origin.kind）
  query_text      TEXT,               -- 原文截断 ≤ 400 字
  query_summary   TEXT,               -- ≤ 120 字（见 3.5）
  reply_text      TEXT,               -- 最终回复，截断 ≤ 4,000 字（全文不入簿）
  reply_summary   TEXT,               -- ≤ 300 字
  reply_len       INTEGER,            -- 原始长度
  reply_truncated INTEGER,            -- 0/1
  outcome         TEXT,               -- done|stopped|failed|interrupted|waiting_user
  files_touched   TEXT,               -- JSON：路径 ≤ 20 + 总数；仅路径，不含内容
  tools_used      TEXT,               -- JSON：{bash:3,edit:5,…} 仅计数
  started_at      INTEGER, ended_at INTEGER,
  tokens          TEXT,               -- JSON {in,out}（可空，来自 OAR usage / DS-Bot 用量）
  redacted        INTEGER DEFAULT 0,
  UNIQUE(session_id, turn)
);
-- 全文检索：同 DS-Bot chat-index 做法
CREATE VIRTUAL TABLE session_digest_fts USING fts5(
  query_summary, reply_summary, reply_text, title, cwd, topics,
  content='session_digest_entry', tokenize='trigram');
```
Hub 若是 PostgreSQL：用 `pg_trgm` + GIN 代替（【未核实】Hub 具体 DB，v1.3 未定死；表结构与 DS-Bot 的 FTS5 方案等价）。

### 3.3 捕获：从事件流到摘要条目

事件源：`node.session.event`（设备→中枢，`sessions.md` §5：流式输出、状态变化、审批请求、轮次结束）。服务器 dsh Bot 的事件由 ds-bot 宿主在本进程转成同形事件。

```
turn_started{session,turn,origin,query}      → 暂存 query（内存 pending，不落库）
assistant_text{session,turn,text,final?}     → 只保留「最后一条」（覆盖式，丢弃前面的）
tool_started/finished{…, path?}              → 只累计 files_touched / tools_used 计数
turn_ended{session,turn,outcome}             → 组装 entry → 写库（单事务，幂等键 (session,turn)）
state_changed / approval_requested           → 只更新 head.state，不产生 entry
```
- 「最终回复」定义：该轮最后一条**面向用户**的 assistant 文本块。工具轮次结束仍无文本（如被停止）→ `reply_text=''`，`outcome` 标明，`reply_summary` 用「（无文字回复）+ files_touched 概述」。
- **各运行时的差异**：
  - OAR 适配器：来自 `events()` 流的 record（`oar/docs/spec/record-stream.md`、`conversation.md`）；turn 边界为 native turn end。**【未核实】** 各运行时 turn_ended 字段是否齐全；OAR 文档说明 abort kill 回退「is not a native turn end」，此时 `outcome=interrupted`。
  - DS-Bot 宿主：用 `host/turns.js`（回合）与 `parts.js`（分段）的现有回合结束钩子【未核实：具体钩子名，需读 `turns.js`】。
  - 设备上终端里直接打开的会话（`startedBy: device`）：节点扫描引擎会话目录（`sessions.md` §3.5），**只同步元数据+最近消息**。补回历史摘要走 `node.session.digest_pull`：节点批量把已有轮次的 (query, 最后 assistant 文本) 发上来；这是一次性回填，`digest_state=degraded`（可能缺 files_touched）。
- **幂等与断线补漏**：节点本地维护 `last_event_seq`；重连后 `node.session.digest_pull(since_seq)`。Hub 以 `(session_id, turn)` 去重。设备离线期间：head.state=`queued`/`offline`，entry 不丢（节点上线后补发）。

### 3.4 存储位置与保留
- **Hub DB 是权威**（总管与平台工具共用，节点不必在线即可检索）。节点只缓存未确认的待发条目。
- 与 DS-Bot 一致：**不设条数上限、不自动清理**（账本设计「不做什么」），但提供：会话归档后条目保留；用户可「忘记此会话摘要」（物理删除 entry+head）；FTS 索引可由 entry 重建（对应 `chat-index.js`「删文件只是重建成本」）。
- 敏感会话（§3.8）：条目只存 query_summary/outcome，不存 reply_text。

### 3.5 体量上限与摘要化
| 字段 | 上限 | 超限处理 |
|---|---|---|
| query_text | 400 字 | 截断，保留首尾（`…`） |
| reply_text | 4,000 字 | 截断首 3,000 + 尾 800，标 `reply_truncated`；全文用 `agent_transcript` |
| query_summary | 120 字 | 原文 ≤120 字直接用；否则摘要 |
| reply_summary | 300 字 | 回复 ≤300 字直接用；否则摘要 |
| rolling_summary | 600 字 | 每 N 轮（默认 5）或会话变 idle 时重写 |
| 摘要簿总注入 | 见 §3.7 | — |

**谁来摘要**：**不占总管的回合**。Hub 的摘要 worker 直接调便宜模型（v1.3 已定「摘要/初筛 worker 直接调模型 API」，与 `deepseek-v4.1-flash` 一类便宜档，见全局网关说明，【未核实】平台实际配置）。短文本零成本不摘要。摘要失败 → 写截断文本，`digest_state=degraded`，后台重试，不阻塞 turn_ended。
**复用**：DS-Bot 交接笔记 `handoffs.js`（有预算测试 `test/handoff-note-budget.test.js`）与管家 `steward.js` 已有「长对话压缩成笔记」的提示词与预算逻辑，worker 的提示词与预算可直接借用【未核实：是否可直接 import，推荐抄逻辑不抄代码】。

### 3.6 新鲜度
`digest_state`：
- `fresh`：最近一次 turn_ended 已摄入，且 head.state 非 running；
- `stale`：head.state=running（正在做某 query，摘要簿里还没有它）——工具返回时标出「进行中：query 摘要 + 已运行时长」（来自 `turn_started`，**query 在跑时即可显示，回复未出**）；
- `degraded`：回填/摘要失败/设备离线超过阈值（默认 10 分钟）。
每条 `agent_digest` 返回 `as_of`（head.last_turn_at）与 `live`（当前是否在跑），总管据此决定是否 `agent_ask`（见 §5）。

### 3.7 注入总管每轮上下文
不进 system prompt（保缓存稳定，`2026-10-16-bot-handoffs.md`）。做法：
1. **每轮一个「会话看板」块**，通过 `exec.agent.inject({content, source:{kind:'anywhere-digest'}})`（DSH 机制，追加到「下一次请求」，不唤醒；需先在 `MessageSource` 声明该 kind【已核实 adding-a-tool.md】）或在 ds-bot 构造 turn 前缀处拼入。
2. 内容预算 ≤ 2,500 字（可配）：按「活跃（running/waiting_user）→ 最近 24h → 与当前任务/待办 `taskId` 相关」排序，每会话一行：
   `se_cc1 · Mac·Claude Code · ~/code/experiments · running 12m · 「跑交叉实验」· 上轮：已写 run.py，B 组+2.1 · task=tk_2`
3. 超预算只给计数 + 提示「用 agent_digest 查」。**看板块逐字节只在内容变化时变**（不变时不重复注入，避免缓存抖动与重复计费；【未核实】dsh inject 对「同一块内容替换而非追加」的支持，需读 `agent.inject` 实现——若只能追加，则改为 `agent_digest` 工具化，不做每轮注入，仅在事件唤醒消息里带增量）。
4. **事件驱动增量**：Core 唤醒总管的事件（v1.3 §6.4：完成/卡住/离线）消息里直接带本轮 `reply_summary`，省一次工具调用。

### 3.8 隐私
- 继承 Agent/会话隐私标：DS-Bot 的 **Private Bot**（`2026-10-27-private-bots.md`：其他 Bot 读不了它的文件夹、记忆、聊天）→ 对应 `privacy=private`：**总管也不进摘要簿正文**，只有 head 的 state/时间/标题（标题也可由用户设为隐藏）。【规则沿用，具体字段映射未核实】
- v1.3 的「涉密待办不改派到服务器」→ `sensitive` 会话：设备端本地保留 reply_text，Hub 只存 `query_summary`（本地模型/规则生成，不上云）+ outcome。
- 密钥脱敏：入簿前过一遍与 DS-Bot `secrets*.js` 同类的正则（key/token/`sk-…`），命中则 `redacted=1` 并替换为 `[redacted]`。
- 访问控制：`agent_digest` 只对总管和用户开放；普通 Agent 不能读摘要簿（防止横向越权，除非用户授权）。

### 3.9 检索工具
`agent_digest` 见 §4.3：按 `agent / device / cwd 前缀 / task / topic(FTS) / state / since` 过滤，返回 head + 最近 K 条 entry；`detail:'head'|'entries'|'full'` 控制体量。FTS 命中返回片段（snippet）而非整条。

## 4. 工具契约（Hub 暴露，统一于设备位置）

通用约定：
- 所有入参带可选 `request_id`（同 `message_bot`：重复调用只执行一次，参数不同则报冲突）。
- 所有返回含 `device:{id,name,online}` 回执（v1.3 §6.5「结果带设备回执」）。
- 错误统一 `{ok:false, code, message, retryable, hint?}`；见 §8。
- 返回体积默认 ≤ 8 KB，超出给 `next_cursor`。

### 4.1 `agent_list`
`agent_list({kind?, device?, state?, skill?, include_offline?:true})` → `[{id,name,kind,device,state,task,since,waiting,skills,workdirs,privacy,fork:'native'|'snapshot'|'none',capabilities}]`
`fork` 字段取自能力协商（§5.2），总管据此选择 ask 策略。

### 4.2 `agent_sessions`
`agent_sessions({agent, active?, cwd?, task?, limit?})` → `[Session + {queued, writes, digest_state, last_turn_at, rolling_summary(≤200字)}]`
沿用 `sessions.md` §4；扩展 `digest` 摘要以省一次调用。设备上直接打开的会话也列出（节点 `node.session.list`）。

### 4.3 `agent_digest`
`agent_digest({session?, agent?, cwd?, task?, topic?, state?, since?, limit?:10, detail?:'head'|'entries'|'full'})`
→ `{items:[{head, entries:[{turn,query_summary,reply_summary,outcome,ended_at,files_touched?}]}], as_of, stale:[session…]}`
只读 Hub DB，**不触达设备**（设备离线也可用）。`detail:'full'` 返回 reply_text（受隐私规则）。

### 4.4 `agent_ask`（旁路只读提问，不打扰）
`agent_ask({agent, session?, question, mode?:'auto'|'fork'|'snapshot'|'digest'|'readonly_resume', timeout_s?:90, max_reply_chars?:2000, allow_tools?:false, fork_point?:'last_turn_end'|'now'})`
→ `{ok, answer, answer_kind, mode_used, requested_mode, available_modes, model_asked, degraded, degradation_reason, degradation_notice, fork_id?, based_on:{turn, as_of, includes_inflight:boolean}, disclaimer}`
- **不写入目标会话的模型可见历史，不取写租约，不入队，不打断进行中回合**。`allow_tools=false`（默认）：只回答，不执行任何工具。
- **降级结构化字段**：
  - `model_asked: boolean`：`true` 表示真的走原生只读通道问到了模型（`fork` / `snapshot`）；`false` 表示**未问任何模型**，仅返回 Hub 历史已完成轮次摘要（`digest`）。
  - `degraded: boolean`：实际模式低于请求意图时为 `true`（如 `mode:'auto'` 降级到 `digest`，或 `fork` 回退到 `snapshot`）。
  - `degradation_reason: 'agent_unsupported' | 'device_offline' | 'fork_failed' | 'timeout' | null` 与 `degradation_notice: string | null`：向调用方和前端对话回执明确说明降级原因，严禁把摘要当成目标 Agent 的现场答复转述。
- **额外云端调用与计费**：走原生只读通道（Claude Code `side_question` / Codex ephemeral `thread/fork` / DSH 只读快照 `llm.stream`）时会额外产生 **1 次只读云端模型调用**及对应 token 费用（Claude Code 与 DSH 通常复用主会话前缀缓存）；降级到 `digest` 时不调用模型、无额外费用。
- 幂等：`request_id` 相同返回同一答案。

### 4.5 `agent_send`（派活，异步）
`agent_send({agent, message, session?:id|'new', cwd?, title?, writes?, task?, when?:'now'|'after_turn'|'when_idle'|'interrupt', reply_to?:'chief'|'user', origin?, request_id, budget?})`
→ `{ok, session_id, input_id, queued:boolean, landed:'prompt'|'steer'|'queue'|'rejected', ledger_id}`
- 在 `sessions.md` §4 基础上补 `when`，直接映射 OAR `deliver(input,{when})`（`conversation.md`）；`origin={kind:'automation', source:'chief'}` 记在请求体，用于界面显示「总管 →」。
- 选会话规则不变：`task` 命中 → 同 cwd 空闲 → 新建；需要写入而目录已有写者 → `E_WRITE_LEASE_TAKEN`，**不抢占**。
- `task` 与待办联动：`task=tk_td_…` 时 Hub 找到待办并 `bind`（`todo-sessions.md` §7.1）；总管不得对 `done/cancelled` 待办的会话发新活（`E_TODO_CLOSED`，新增）。
- 结果**异步**回来：目标回合结束时产生一条 digest entry，并按 v1.3 §6.4 事件唤醒总管（`reply_to:'chief'`），不需要轮询。服务器 dsh Bot 目标：映射 `message_bot` 的 `reply_to:'me'`。
- 消息合并、不循环：沿用 DS-Bot 派活树规则（`2026-10-16-bot-handoffs.md`）——未读消息合成一条、不许向正在等这件活结果的 Agent 发消息（Hub 报 `E_WAITING_LOOP`，新增）。【规则已核实，Hub 实现需新写】
- 长消息 >2 万字：存文件，发路径（沿用 DS-Bot 长消息规则 `2026-10-16-long-messages.md`）。

### 4.6 `agent_transcript`
`agent_transcript({session, range:{turns?:[a,b]|tail?:n|around?:turn, grep?}, include_tools?:false, max_chars?:6000})` → 记录片段。
服务器 Bot：用 `chat-index.js` 的 search/latest/around；设备会话：`node.session.transcript`（节点读引擎会话文件或 OAR `records()`）。私有会话 → `E_PRIVATE`。

### 4.7 `agent_stop`
`agent_stop({agent|session, reason, drop_queue?:false})` → `{stopped, dropped_inputs}`。
映射：DS-Bot `stop_bot`（L390，仅 Main；队列随之丢弃）/ OAR `abort`。被停方会收到「为何被停」的新回合（沿用 DS-Bot 行为）。高风险，需 `agent_stop` 权限档（§7）。

### 4.8 `session_open` / `session_resume` / `session_archive`
- `session_open({agent, cwd, title?, writes?, task?, mode:'new'|'resume'|'attach', engine_ref?})` → `{session_id, engine_ref, writes}`；映射 `node.session.open`（`sessions.md` §5）。`resume` 用 `engineRef`（Claude Code：`--resume <native id>`，`oar/docs/runtimes/claude.md` L95-105；需 transcript 在激活的配置目录下）。**并发控制器 resume 同一 id 的行为【未核实】**（claude.md L160「unverified」）→ Hub 层强制「同一 engineRef 同时只有一个控制者」。
- `session_archive` 同 `sessions.md`。

### 4.9 `task_*`（触及 `todo-sessions.md`）
`task_create/task_assign/task_update/task_accept/task_reassign/task_board` 见 v1.3 §6.4；与会话的交互点：
- `todo_launch / todo_attach / todo_unbind / todo_mark / session_mark_result` 已在 `todo-sessions.md` §7.1 定义，本文不改。
- 新增：`task_digest(task)` = `agent_digest({task})` 的别名，返回该任务下所有会话的 entry 序列，用于验收（`task_accept(evidence)` 的证据可引用 `session_digest_entry.id`）。
- Agent 只能 `review/blocked`，不能 `done`（`todo_mark` 规则不变）。

## 5. ASK：fork 策略与降级

### 5.1 为什么需要分层（核实事实）
| Agent 类型 | 原生 fork | 现状证据 |
|---|---|---|
| 服务器/设备 dsh Bot（DS-Bot） | ✅ `SessionStore.fork(source, boundary)`（含 Remote `fork`）；但 DS-Bot 目前没有调用它 | `deepseek-harness/docs/subsystems/session.md` L709-711, L976, L1246；DS-Bot `host/side.js` 无 fork 调用 |
| Claude Code（经 OAR） | CLI 有 `--fork-session`/SDK `forkSession`，**OAR 不暴露**且在 `launchArgs` 里拒绝 | `claude.md` L102, L160, L1478, L1671, L1770 |
| Codex（经 OAR） | app-server 有 `thread/fork`，**OAR 不走** | `codex.md` L1444, L650 |
| ACP 类（kimi、opencode、grok…） | 协议声明 `fork`，**OAR 不用**；opencode 的 fork 不写 `parent_id`（L1220） | `kimi.md` L165/L272, `opencode.md` L774/L1220, `grok.md` L293 |
| Agents-Anywhere 的合同 | `session.fork` 在通用操作列表里，不代表实现 | `contracts/acp-runtime/1.1/README.md` L18 |
| Pi | resume 已映射，fork/branch 不暴露 | `pi.md` L263 |
→ 结论：**要对 CLI 类 Agent 做真 fork，需要给 OAR（或 AnywhereAI 节点自己的适配）新增 `fork` 操作**。这是 AnywhereAI 对 OAR 的补丁/上游提案，**不在现有能力内**。能力协商字段 `capabilities.fork ∈ {native, snapshot, none}`。

### 5.2 策略表（`mode:'auto'` 的选择顺序）
```
1. fork      : 目标运行时 capabilities.fork=native（dsh，或 OAR 补了 fork 的运行时）
                 → 在最后完成的轮次边界 fork 出子会话，在子会话问一轮，回收
2. snapshot  : 目标是 dsh/DS-Bot 但不想建会话，或 fork 失败
                 → 用 DS-Bot side 机制（取快照→同构无工具单轮），不建会话 [已核实 side.js/btw.js]
3. digest    : 目标为 CLI 类且不能 fork（Claude Code/Codex 经 OAR 现状）
                 → 用摘要簿 + rolling_summary + 必要时 agent_transcript 片段，由 Hub 的 ask worker
                   （便宜模型）回答，不触碰目标会话。answer 带 mode_used='digest' 与明显的「基于摘要」声明
4. readonly_resume : 仅当总管显式 mode:'readonly_resume' 或用户批准
                 → 用 session_open(mode:'resume', writes:false) 新开一个只读会话（新建引擎会话 id，不是 fork），
                   上下文靠 resume 同一 engineRef 的历史。风险：并发 resume 同一 id 行为未核实(claude.md L160)，
                   且 Claude Code 的 resume 会往原 transcript 追加；因此默认**禁用**，仅在 capabilities.resume_readonly_verified=true 时可用。
```
**无法 fork 时不静默降级**：返回里始终有 `mode_used` 与 `disclaimer`；若总管指定了 `mode:'fork'` 而运行时不支持 → `E_FORK_UNSUPPORTED`，`hint` 列出可用的降级 mode，由总管决定（不自动换，防止悄悄改变成本/准确性）。`mode:'auto'` 才自动沿顺序降级，并在 `based_on` 里写明。

### 5.3 对不同运行时实现 fork 的方案（建议）
- **dsh Bot（优先落地）**：ds-bot 增加 `forkAsk(botId, question, boundary)`：
  - 路径 A（推荐，复用 side）：直接用 `side.js` 的 `snapshotOf` + `callAside`，加 `origin:'chief-ask'`；与 btw 一样不入历史。优点是已核实、已测试、同构复用前缀缓存。
  - 路径 B（真 fork）：`SessionStore.fork(source, boundary)` 起子 Session，在其上 `deliver` 一次提问，结束后销毁。优点是答案可带工具（只读），缺点是子 Session 会产生持久化与工具权限问题（继承 `AgentPreset`），【未核实：DS-Bot 里子 Session 的持久化清理与 `bot.segments` 的交互】。第一期只做路径 A。
- **Claude Code / Codex（经 OAR）**：第一期 `fork=none`，走 digest。第二期给 AnywhereAI 的节点适配器增 `fork`：
  - Claude：`claude --resume <id> --fork-session` 起新进程（OAR 因 session id 报告问题拒绝，`claude.md` L1671；我们自己的适配器可绕过 OAR 的 `launchArgs` 限制，但需自己读取新 session id）【未核实：新 id 如何从 stream-json 拿到】。
  - Codex：app-server `thread/fork`（`codex.md` L1444）；订阅建立于 `thread/fork` 成功时（`Agents-Anywhere/docs/codex-ipc-takeover.md` L77）。
  - ACP：对声明了 `sessionCapabilities.fork` 的运行时用 `session/fork`；注意 kimi 的 `session/fork` **忽略 `mcpServers`**（`kimi.md` L604）→ fork 子会话拿不到我们的 MCP 工具，只能纯问答。
  - 这些需要向 OAR 提 PR 或在适配层自建，**工作量大于总管工具本身**，故第一期降级。

### 5.4 fork 会话的生命周期与成本
- 每个 ask 产生的 fork：`ttl=answer 后立即销毁`；失败/超时也销毁；总管崩溃时 Hub 定时清理孤儿（`kind=ask-fork` 且 > 10 分钟）。
- 预算：每总管每小时 ask 次数（默认 30）与每次 token 上限；超出 → `E_BUDGET`。
- 缓存：fork/snapshot 用同构请求复用目标前缀缓存（`btw.md` 的做法）；digest 模式零目标成本。
- 目录与租约：fork 子会话 `writes=false`，**不申请租约**。

## 6. 路由：hub → node → adapter

### 6.1 Hub 侧
`ToolRouter.dispatch(tool, args, ctx)`：
1. 鉴权（§7）→ 预算 → 幂等（`request_id`）→ 写账本 `intent` 条目；
2. 解析目标：`agent_id → {kind, device_id}`；`kind=server-dsh` 走本地进程内；`device` 走 `node.*`；
3. 离线处理：`agent_send` → 排队（`sessions.md` §3.4），返回 `queued:true`；`agent_ask`/`agent_transcript`（需要设备的）→ `E_DEVICE_OFFLINE`，**`agent_digest` 不需设备**，总管可自动退到 digest；
4. 结果写账本 `outcome` 条目，返回总管。

### 6.2 设备节点
`node.session.*` 由节点转给适配器：
- 本地 DS-Bot 运行时：节点把 `api/bot`（chat/send/state/feed）映射为 `node.agent.*`（v1.3 §6.2 表）；`node.session.send` ≙ `message_bot`/chat send。
- 本地 CLI（Claude Code/Codex/ACP）：经 OAR 或 ds-bot `local-agents` 适配；`node.session.send` ≙ `Session.deliver(input,{when,origin})`；`stop` ≙ abort。

### 6.3 节点协议增量
| 方法 | 方向 | 说明 |
|---|---|---|
| `node.session.fork` | 中枢→设备 | `{engineRef, boundary, writes:false}` → `{forkRef}`；无 fork 能力返回 `E_FORK_UNSUPPORTED` |
| `node.session.ask` | 中枢→设备 | 在 fork/快照上问一轮并回收；`{engineRef, question, mode, timeout}` → `{answer, based_on}` |
| `node.session.stop` | 中枢→设备 | abort；`{engineRef, drop_queue}` |
| `node.session.transcript` | 中枢→设备 | 范围读取 |
| `node.session.digest_pull` | 中枢→设备 | `{since_seq}` → 条目补发 |
| `node.hello` 扩展 | 设备→中枢 | 声明每个 Agent 的 `capabilities:{fork,steer,withdraw,resume_readonly_verified}`（来源：OAR 的 runtime-matrix 声明【`runtime-matrix.md`】） |

**所有错误码**由节点原样回传，Hub 不重新解释（租约以节点为最终裁决，见 `sessions.md` §5 `node.lease`）。

## 7. 权限、预算、审计

### 7.1 权限档（每个 Agent × 每台设备 分档，沿用 v1.3 §6.5，只有用户能改）
| 工具 | 默认(总管) | 说明 |
|---|---|---|
| `agent_list/sessions/digest` | read | 总是允许（隐私规则外） |
| `agent_ask` | read | 不动手；`allow_tools` 只读工具需 `act` |
| `agent_send` | act | `writes:true` 需设备档 `act`；涉密 Agent 需用户确认 |
| `agent_transcript` | read（私有会话 → 拒绝） | |
| `agent_stop` | act | 仅停总管自己派的会话默认免确认；停用户自己的会话需确认卡 |
| `session_open` | act | 新建/恢复；`writes:true` 取租约 |
| `task_*` | act | `task_accept` 须带证据 |

### 7.2 预算
每总管：`agent_send` 并发在途 ≤ 8；每小时 `agent_ask` ≤ 30；每个目标会话的未读总管消息 ≤ 1（合并，同 DS-Bot）；token 预算随任务（`task.budget`）。用尽 → `E_BUDGET`，总管应问用户。

### 7.3 审计与账本
- 每次跨 Agent 调用写 Hub 账本（对应 `2026-11-10-message-ledger.md`：只追加、先写账本再送达、送达后再写一条「已送达」）。`ledger` 种类：`intent|delivered|answered|failed|stopped`。
- `agent_ask` 同样留痕：问题、`mode_used`、`based_on`、答案、成本；用户在目标会话的「总管追问」里可查（与 side 的「界面留痕」同思路）。
- 发进目标会话的消息界面显示「总管 →」（`sessions.md` §3.3）。

## 8. 错误码
| code | 场景 | 总管应对 |
|---|---|---|
| `E_WRITE_LEASE_TAKEN` | 新建/恢复需写入但目录已有写者（`sessions.md` §4；`todo-sessions.md` §7.1） | 排队、改只读、问用户；不抢占 |
| `E_DEVICE_OFFLINE` | 设备不在线；`agent_send` 默认排队不报此错，除非 `no_queue:true` | 退 digest、改派（隐私允许时）、等待 |
| `E_FORK_UNSUPPORTED` | 指定 `mode:'fork'` 但运行时无 fork | 按 `hint` 改 `snapshot/digest/auto` |
| `E_SESSION_NOT_FOUND` / `E_NO_AGENT` / `E_AGENT_UNAVAILABLE` / `E_NO_ENGINE_REF` / `E_SESSION_BOUND_ELSEWHERE` | 沿用 `todo-sessions.md` | — |
| `E_PRIVATE` | 目标私有，摘要/记录不可读 | 只用 head；问用户 |
| `E_BUDGET` | 超预算 | 问用户或延后 |
| `E_WAITING_LOOP` | 向正在等这件活结果的 Agent 发消息 | 不发；等结果 |
| `E_TODO_CLOSED` | 对 done/cancelled 待办发新活 | 新建待办 |
| `E_ASK_TIMEOUT` | fork 问答超时（子会话已回收） | 重试一次或 digest |
| `E_INPUT_REJECTED` | OAR `landed:'rejected'`（带原 `code/reason`） | 按原因（busy/unsupported）重试或排队 |
| `E_DEVICE_AMBIGUOUS` | 目标含糊（v1.3 §6.5） | 先问用户 |

## 9. 暴露给 dsh：MCP vs 插件工具

### 9.1 选择：MCP 为主，极小插件为辅
| 方案 | 优点 | 缺点 |
|---|---|---|
| **MCP（推荐）** | v1.3 §6 已定「平台工具通过 MCP 挂到总管和其他服务器 Bot」；Hub 是单一事实来源；工具在 Hub 实现，不 fork DS-Bot；dsh MCP 客户端已有取消/权限/重连/错误码（`mcp.md`）；其他服务器 Bot（专职 Bot）可复用 | 每次调用多一跳（本机 loopback，延迟可忽略）；MCP 工具无法直接 `agent.inject`，需 Hub 事件另走 `message_bot`/唤醒通道 |
| dsh 插件工具（`ctx.tools.register`） | 可访问 `exec.agent`，能 `inject` 上下文 | 与 ds-bot 同进程耦合，升级合并成本 |
| ds-bot `rt.teamTools.push` | 与 `message_bot` 同风格 | 必须改 ds-bot，违背「DS-Bot 上游更新更容易合并」 |

### 9.2 `anywhere-bridge`（最小方案）
**A. 一个 dsh 插件（可作为 ds-bot 的外挂插件，不改 ds-bot 源码）**
```ts
export const name = 'anywhere-bridge'
export const inject = ['tools']
export function apply(ctx) {
  // 1) 通过 dsh-mcp-client 声明 hub MCP（配置层，非代码）：
  //    server "anywhere" → http://127.0.0.1:<hub>/mcp , Authorization: Bearer <agent token>
  // 2) 每轮 digest 看板：订阅「回合开始」钩子，agent.inject({content: board, source:{kind:'anywhere-digest'}})
  // 3) 事件唤醒：Hub → 总管消息走 ds-bot 现有入口（message_bot 的反向：Hub 作为「发件人」）
}
```
- 工具定义**全部在 Hub 的 MCP server**（`agent_*` `session_*` `task_*` `device_*` 等）；插件只做 (2)(3)。
- 工具命名：MCP 工具在 dsh 里的前缀规则【未核实，读 `packages/mcp/mcp-client/README.md`】；总管系统提示用不带前缀的语义名，具体名由客户端生成。

**B. 必须是 ds-bot 补丁的部分（越少越好）**
1. **Chief → Super Agent 的工具白名单/改名**：`tools.js` 里 `list_bots/message_bot` 对 Super Agent 要保留（服务器本地 Bot 的轻量派活）还是被 `agent_*` 替代，需决定；建议**保留 `message_bot` 给服务器 Bot，`agent_*` 覆盖设备/外部 Agent**，并在提示词里说明区别（单行补丁，`rt.teamTools` 过滤）。
2. **回合开始钩子**（若 dsh 钩子不足以让插件拿到「每个 Bot 回合开始」）：在 `host/turns.js` 暴露一个事件，供 `anywhere-bridge` 注入看板与上报 `turn_started/turn_ended/assistant_text`。【未核实：现有钩子是否足够，需读 `turns.js`/`parts.js`】
3. **服务器 Bot 的摘要上报**：ds-bot 回合结束处向 Hub 推 `node.session.event` 等价事件（本机直写 Hub DB 或 HTTP）。
4. **`forkAsk`（路径 A）**：`side.js`/`btw.js` 导出一个无 UI 的 `askSnapshot(botId, question, {origin})`，供 Hub 经本机 RPC 调用。目前 `callAside/snapshotOf/locatePrivate` 是 `btw.js` 的导出（`side.js` 已 import），但**私有 Bot 的拒绝、群聊拒绝**的逻辑在 side.js 内【已核实 GROUP_REFUSAL】，需保持。
5. 上述四项都是**加法**，不改既有行为；放在 `anywhere/` 子目录，减少与上游的合并冲突（遵循 v1.3 「平台核心与 Agent 运行时分离」）。

**C. 不是 ds-bot 补丁、是 OAR/适配层工作**：CLI 类 fork（§5.3），第二期。

## 10. 时序图

### 10.1 ask-by-fork（含降级）
```
总管            Hub 工具层            Hub DB(摘要簿)       设备节点            适配器(OAR/dsh)
 │ agent_ask(agent,q,auto) │                │                   │                    │
 │───────────────►│ 鉴权/预算/幂等 → 账本 intent                 │                    │
 │                │ 解析 Agent.capabilities.fork                  │                    │
 │                │──(fork=native)──────────────────────────────►│ node.session.fork  │
 │                │                │                              │───────────────────►│ fork@last_turn_end
 │                │                │                              │◄── forkRef ────────│  (不取租约, writes=false)
 │                │──────────────────────────────────────────────►│ node.session.ask   │
 │                │                │                              │───────────────────►│ 子会话问一轮(无工具)
 │                │                │                              │◄── answer ─────────│
 │                │◄─────────────────── answer, based_on ──────────│ 销毁 fork          │
 │                │ 账本 answered                                  │                    │
 │◄── {answer, mode_used:'fork', based_on} ──│                    │                    │
 ─ ─ 降级分支 ─ ─
 │                │ fork=none 或 E_FORK_UNSUPPORTED（auto）        │                    │
 │                │──读 head+entries+rolling_summary──►│           │                    │
 │                │ ask worker(便宜模型) 基于摘要回答              │                    │
 │◄── {answer, mode_used:'digest', disclaimer:'基于摘要，可能落后'} ──│
 ─ ─ 离线 ─ ─
 │                │ 设备离线 → E_DEVICE_OFFLINE(fork/snapshot) → auto 自动退 digest
```
目标会话全程不经历新的输入：`node.session.ask` 不走 `deliver`，不进入目标的输入队列/回合。

### 10.2 send-dispatch（含任务联动与回流）
```
总管         Hub 工具层                    节点                适配器            Hub DB / 事件总线
 │ agent_send(agent,msg,task=tk_td_1,when='now',request_id) │
 │──────────►│ 鉴权/预算/幂等(request_id)；账本 intent
 │           │ 选会话: task→同cwd空闲→新建；写需租约?
 │           │──── node.lease.acquire ───►│ (被占用 → E_WRITE_LEASE_TAKEN ──► 总管: 排队/问你)
 │           │──── node.session.open/send(inputId, when, origin=automation:chief) ─►│ deliver()
 │           │                            │◄ landed: prompt|steer|queue ──────────│
 │◄── {session_id, input_id, queued, landed, ledger_id} ──│ 账本 delivered；todo bind(state=launching)
 │  (总管本轮结束，不等待)
 │           │                            │ …… 回合运行 …… node.session.event(turn_ended)
 │           │◄────────────────────────── │                                       │
 │           │ 写 digest_entry(turn, query_summary, reply_summary) ; head.state     │
 │           │ todo.state_changed(running→review) ; 事件唤醒总管 (含 reply_summary)
 │◄──────────│ 总管收到「完成」事件 → agent_digest/task_accept(evidence=entry.id)
```

## 11. 验收测试

### 摘要簿
1. 一轮含 5 次工具调用与 3 段中间 assistant 文本、最后一段文本 X：库里只出现 1 条 entry，`reply_text=X`，不含中间文本；`tools_used` 计数正确。
2. 回复 20,000 字：`reply_text` ≤ 4,000，`reply_truncated=1`，`reply_len=20000`。
3. 轮被停止且无文字：entry `outcome=stopped`、`reply_text=''`。
4. 重放同一 `turn_ended`（重连）：不产生重复行（`UNIQUE(session_id,turn)`）。
5. 设备离线 30 分钟后上线并 `digest_pull`：缺失轮次补齐，顺序正确，`digest_state` 先 degraded 后 fresh。
6. 私有 Agent：`agent_digest` 只返回 head，`detail:'full'` → `E_PRIVATE`；密钥串被 `[redacted]`。
7. FTS：中文 2 字词（LIKE 回退）与 ≥3 字词（trigram）均能按 `topic` 命中；按 `cwd` 前缀、`agent`、`task` 过滤正确。
8. 看板注入 ≤ 2,500 字；内容不变时不重复注入（若 `inject` 支持替换；否则验证只通过工具查询）。
9. 摘要 worker 失败：条目仍写入（截断文本），`digest_state=degraded`，turn_ended 路径耗时不受影响（< 50ms 写库）。

### ask
10. dsh 目标、运行中：`agent_ask(mode=snapshot)` 返回答案；**目标会话事件日志无新增 user 消息**、目标回合不被中断、无工具被执行；`based_on.includes_inflight=false`。
11. 目标未跑过模型（无路由快照）：返回拒绝并提示（对应 side 的「Bot 从未跑过模型」）。
12. 群聊会话 / 私有 Bot：拒绝（沿用 side 规则）。
13. Claude Code（OAR，fork=none）+ `mode:'fork'` → `E_FORK_UNSUPPORTED` 且 `hint` 含 `digest`；`mode:'auto'` → 自动 `digest`，`mode_used='digest'` 且带 disclaimer。
14. 设备离线：`agent_ask(auto)` 退 digest 成功；`mode:'snapshot'` → `E_DEVICE_OFFLINE`。
15. fork 超时：子会话被销毁，无残留 `ask-fork` 会话；孤儿清理任务能回收崩溃遗留。
16. ask 不取写租约：目录已有写者时 `agent_ask` 仍成功。
17. 预算：第 31 次/小时 → `E_BUDGET`。

### send
18. 目标空闲 `when:'now'` → `landed:'prompt'`；运行中 → `landed:'steer'`（支持 steer 的运行时）或 `queue`。
19. 相同 `request_id` + 相同参数 → 只投递一次，第二次返回首次回执；参数不同 → 冲突错误。
20. 需写入且目录已有写者 → `E_WRITE_LEASE_TAKEN`，没有任何消息被送出。
21. 设备离线：`queued:true`；上线后补发；超时上限后总管收到「改派/继续等」提案（`todo-sessions.md` 离线流程）。
22. 带 `task=tk_td_x`：待办自动 bind，`todo.state_changed` 发出；对 `done` 待办 → `E_TODO_CLOSED`。
23. 向正在等本任务结果的 Agent 发消息 → `E_WAITING_LOOP`。
24. 回合结束后 Hub 事件唤醒总管，且唤醒消息含该轮 `reply_summary`；总管不需轮询。
25. 界面：目标会话中该消息显示「总管 →」、origin=`automation`；账本有 intent/delivered/answered 三条。

### 统一性（c）
26. 同一组用例（10、18、19、24）分别对「服务器 dsh Bot」「Mac 本地 DS-Bot」「Mac Claude Code（OAR）」跑：返回结构字段一致（仅 `mode_used`、`device` 不同）。
27. MCP 断线重连：dsh MCP 客户端恢复后工具可用；断线期间调用 → `MCP_CONNECTION_CLOSED` 映射为 `retryable:true`。

## 12. 分期
- **P1**：摘要簿（服务器 Bot + 设备事件）、`agent_list/sessions/digest/send/transcript/stop`、`agent_ask` 的 snapshot（dsh）与 digest 降级、`anywhere-bridge` MCP。
- **P2**：看板注入、设备端回填、`task_digest`、预算与账本完善。
- **P3**：CLI 类真 fork（OAR 补丁或自建适配层）、`readonly_resume` 验证后开放。

## 13. 未核实清单
- Hub 实际数据库类型（SQLite vs PostgreSQL）。
- ds-bot `turns.js`/`parts.js` 的回合结束与 assistant 文本钩子是否足以支撑捕获。
- dsh `agent.inject` 是否支持同一块内容替换（影响看板注入方案）。
- MCP 工具在 dsh 内的命名前缀。
- OAR 各运行时 `turn_ended`/最终文本字段完整度；Claude `--fork-session` 新 id 的获取方式；并发 resume 同一 id 的行为（`claude.md` L160 自称 unverified）。
- DS-Bot 子 Session（路径 B 真 fork）的持久化清理。
- 摘要 worker 的实际模型与密钥配置。
