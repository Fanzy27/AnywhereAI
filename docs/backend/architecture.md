# 后端总架构（草案 v0.1，待你拍板选型）

日期：2026-11-19。依据：v1.3 §2/§3/§6/§10，以及四份调研：
`reuse-audit.md`、`super-agent-tools.md`、`fluidity-a-oar-aa.md`、`fluidity-b-dsbot-web.md`（同目录）。
原则：先复用调研过的开源项目和协议工具（OAR、DS-Bot、dsh、Agents-Anywhere 的契约），其次联网找，最后才自写。
本文只写结论和分工；细节以四份调研为准，调研里标「未核实」的点这里同样未核实。

## 1. 分层：什么放服务器，什么放你的设备

```
设备（Mac / Windows / Linux 桌面 App）                         手机 App
┌─────────────────────────────────────────────┐          ┌──────────────────┐
│ Electron 壳（fork DS-Bot app）               │          │ 界面 + 轻量节点   │
│  ├ 界面（platform/web，已有）                 │          │ 本地通知/位置/    │
│  ├ 设备节点 node：node.hello/心跳/工具/确认   │          │ 日历/分享；离线副本 │
│  ├ Agent 宿主                                │          └────────┬─────────┘
│  │   ├ OAR（npm 依赖）：Claude Code/Codex/…   │                   │
│  │   ├ DS-Bot local-agents（25+ 路由，参考/备用）│                  │
│  │   └ 本机 DS-Bot Bot（可选）                │                   │
│  ├ 会话发现器：读 CLI 自己的会话文件            │                   │
│  ├ 写入租约仲裁（目录级，设备为最终裁决方）      │                   │
│  └ 离线文档副本 + 本地校验（共享包）            │                   │
└───────────────┬─────────────────────────────┘                   │
                │ 设备主动连出（WSS + 设备令牌，双向调用）             │
                ▼                                                 ▼
┌──────────────────────────── 服务器（你的域名，Docker）──────────────────────────┐
│ caddy        443 证书；app./in. 子域                                        │
│ core         TypeScript + Fastify + Zod：唯一事实来源和全部规则                    │
│              · 文档库：Markdown + 修订 + 变更集 + 五层校验 + 分区权限 + 同步        │
│              · 会话与时间线库：seq 游标、快照、分页、扇出（参考 AA 契约、dsh 快照）   │
│              · 摘要簿：每会话每次提问的最终回复（super-agent-tools §摘要簿）        │
│              · 设备/Agent 注册表、任务、提案、消息账本                              │
│              · 摄入 API、初筛 worker、调度器、推送路由、MCP 服务（总管的工具）       │
│ postgres     16 + pgvector；中文检索 nodejieba 应用层分词 + tsvector               │
│ agents       dsh + ds-bot fork：总管（Chief）和服务器 Bot；anywhere-bridge 插件     │
│              通过 MCP 调 core；不对外暴露端口                                       │
│ ntfy(可选)   web-push(npm) 为默认推送；backup：pg_dump + Markdown 镜像             │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### 1.1 服务器上装什么

| 组件 | 来源 | 方式 | 说明 |
|---|---|---|---|
| core | 自写（TS） | 新建 | 文档库、校验、会话/时间线库、摘要簿、任务/提案、摄入、调度、MCP。约 60% 工作量在这里，没有现成开源后端可替代（reuse-audit §7） |
| 会话/时间线协议 | AA `contracts/protocol/1.1` JSON Schema（Apache-2.0） | 引入契约 + TS 重写 | 不采用 AA 的 Python 服务器：它没有文档库/校验/提案，用 Redis 写缓冲有丢数窗口 |
| agents 容器 | dsh（MIT）+ ds-bot（Apache-2.0） | fork + `anywhere-bridge` 外挂插件 | 总管 = Chief。ds-bot 只补 4 个加法补丁（工具白名单、回合钩子、摘要上报、无 UI 的 askSnapshot） |
| postgres | 官方镜像 | 依赖 | 取代 ds-bot 的 `state.json` 作为任务/提案的事实来源，避免双写 |
| 推送 | web-push（npm）、ntfy（Apache-2.0，可选） | 依赖 | iOS 用标准 Web Push，零配置 |

不放在服务器上：任何读取你文件系统、跑 CLI Agent、控制电脑的东西。服务器不持有设备上的凭据。

### 1.2 设备上装什么（App 内）

| 组件 | 来源 | 方式 | 说明 |
|---|---|---|---|
| Electron 壳 | DS-Bot `app/`（electron-builder 已有 win/mac/linux） | fork | 把 `platform/desktop` 的壳能力并进去，或反过来；需单独评估 |
| 设备节点 | 自写（TS），参照 DS-Bot `mobile.js` 的 CAPABILITIES 映射成 `node.*` | 新建 | node.hello 声明实际能力；**不接受 Hub 下发任意启动命令**（照抄 AA 的原则） |
| Agent 适配 | OAR（npm，Apache-2.0，15 个运行时，v0.119.0，锁版本） | 依赖 | 探测安装/登录、驱动 CLI Agent。DS-Bot local-agents 作参考与备用 |
| 会话发现器 | claude-code-viewer 的 jsonl 解析与 schema（MIT）；codex 用 `thread/list`/读 `~/.codex/sessions` | vendor/依赖 | **OAR 不提供发现**（decisions.md 明确拒绝 readback），必须自己补 |
| 写入租约 | 自写 | 新建 | 目录级单写者，设备是最终裁决方（sessions.md §3） |
| 离线文档副本 | 共享包 `@anywhereai/docs` | 自写 | 本地先校验，冲突以服务器为准 |
| 电脑操控/浏览器 | DS-Bot 已有 | 直接用 | 外加「设备」维度的档位与确认路由 |

手机：Expo（v1.3 与 DS-Bot mobile）还是现有 Capacitor 壳，待评估（见 §3）。手机是轻量节点：本地通知预排、位置、日历、分享，不跑 CLI Agent。

## 2. 总管（Super Agent）的工具与摘要簿

细节见 `super-agent-tools.md`，这里只记决定：

- 运行在服务器 agents 容器，工具以 **MCP 为主**，由 core 实现全部工具；`anywhere-bridge` 外挂插件只负责挂 MCP、注入看板、事件唤醒。
- 工具：`agent_list / agent_sessions / agent_digest / agent_ask / agent_send / agent_transcript / agent_stop`，`session_open/resume/archive`，`task_*`。路由：总管 → core → `node.session.*` → 设备适配器（OAR）。本地、远端设备、服务器 Bot 走同一条路径。
- **agent_ask = 不打扰地问**。能力分档降级（调研已核实现状）：
  1. fork：dsh 有真 fork（`SessionStore.fork`）；**OAR 对所有 CLI 运行时都不暴露 fork**，Claude Code 的 `--fork-session` 被 OAR 明确拒绝，Codex 的 `thread/fork` 不在 OAR 路径上。
  2. 快照：复用 DS-Bot btw/side 机制（取快照→无工具单轮→不写入会话历史）。
  3. 摘要簿 + 便宜模型。
  4. 只读 resume：默认禁用（并发 resume 同一会话的行为官方自称 unverified）。
  `mode:'fork'` 不支持时返回 `E_FORK_UNSUPPORTED`；只有 `mode:'auto'` 才降级，并在返回里写明实际用了哪一档。
- **agent_send**：映射 OAR `deliver(when: now|after_turn|when_idle|interrupt)`，带 `request_id` 幂等；与待办启动流程联动（`task` 参数，todo-sessions.md）。
- **摘要簿**：core 库里两张表（head/entry，只追加，(session, turn) 幂等），只存每次提问的**最终回复**，不存中间轨迹；有字段上限和摘要 worker、新鲜度、隐私处理。每轮用 `agent.inject` 注入 ≤2.5k 字的看板块，**不进系统提示**（DS-Bot 要求系统提示逐字节稳定以保缓存）。

## 3. 已定决策（2026-11-19，你已回复）

| # | 问题 | 决定 | 备注 |
|---|---|---|---|
| 1 | 设备 ↔ 中枢链路 | **每台设备主动用一条 WebSocket 连到服务器，同一连接上双向调用，设备令牌鉴权**（参照 Agents-Anywhere 的连接器）。不采用 DS-Bot link 的加密中转 | 总管在服务器上，任一设备离线都不影响其他设备使用总管。取代之前「设备当主机端」的方案 A |
| 2 | 端到端加密 | 不要求，基本安全即可（HTTPS/WSS + 设备令牌） | 服务器在大厂商机房 |
| 3 | 命令行 Agent 的 fork / ask | 接受降级：快照 → 摘要簿；真 fork 后补。**主路径保留 OAR，fork 与 ask 另起旁路进程**，不整体换 ACP（会丢 steer/queue/withdraw/崩溃恢复/attribution）。详见 `acp-fork-ask.md` | dsh 用宿主 side-chat 快照（需宿主新增工具），Claude Code 用 `--fork-session` 或 claude-agent-acp 的 session/fork，Codex 用 app-server thread/fork（均未实测） |
| 4 | 桌面壳 | **Y：保留 `platform/desktop` 为壳，DSH + ds-bot 作为固定版本的子进程**，经 loopback API 与 `/feed` 调用；以 Z（直接复用库）为演进方向。详见 `desktop-shell-eval.md` | **有前提未验证**：不加载 DSH 页面只用 API 就能驱动 ds-bot。第一件事做 spike，失败则退 X 缩减版 |
| 5 | 手机壳与定位 | 定位：看和批准、远程发消息与管理、日程管理。沿用 **Capacitor + 推送**，不改 Expo | 手机不跑命令行 Agent；若以后要后台执行设备工具再评估 |
| 6 | 许可证 | 开源；依赖只用 Apache-2.0/MIT，AGPL/BSL 项目只读不拷 | 保留 NOTICE，改动文件标注 |
| 7 | 任务与提案 | 由 core 持有，ds-bot 任务板只读镜像 | 避免 state.json 双写 |
| 9 | 数据位置 | 每类数据有默认位置，可在首次启动选择、设置里搬迁，环境变量可覆盖；代码不写死任何个人路径。详见 `data-locations.md` | 参考 DS-Bot first-run/move-data |
| 8 | 手机首页 | 单独文档 `system/home.mobile`，默认无日历卡片与控制台入口 | 已实现 |

连带影响：link-relay 不再需要，服务器组件表去掉它；link 的 Noise 握手、配对流程不用 fork。设备配对改为：已登录设备或 Web 管理页生成一次性配对码，新设备凭码换设备令牌。

## 4. 外部 Agent 流畅性：必补的缺口

来自 `fluidity-a-oar-aa.md`，对应前端 `lib/oarBridge.ts`/`agentEvents.ts` 现状：

- P0：**子智能体树**（现在 `agentPath` 非空的事件被整个丢弃；需要 agent 节点、`session_linked`、`task_*`）；**app_request** 的真实选项与 question 分支（现在写死 allow_once）；**seq 带进事件**（续传锚点）。
- P1：`tool_call_input` 合并与 delta；输入生命周期（撤回）；失败分类（auth/quota 区分）；33ms 同项合并。
- 服务端：快照带 `asOfSeq` 水位、`/events?after=seq:N` 补发、慢消费者被踢后可补发（opencode 的全局 SSE 明说会丢事件，**我们不能照抄**）、历史分页不推进实时游标。
- 恢复会换会话 id：需 id 映射与血缘。进程：每会话一个进程，空闲回收，有后台任务时保活，崩溃只恢复对话不恢复执行。

## 5. 建议的实施顺序（待你确认选型后细化为任务）

1. 协议与事件模型：引入 AA 契约 + OAR 记录流，定 `@anywhereai/protocol`；补 §4 的 P0 缺口；用 OAR 的 testing 运行时做脚本化回归。
2. core 骨架：会话/时间线库 + seq/快照/补发 + 设备注册；先打通「一个设备 + 一个 CLI Agent + 手机/Web 看会话」。
3. 设备节点与 WSS 连接（按 §3 决策）；**先做桌面壳 spike**（见 `desktop-shell-eval.md` §7），结果决定 Y 是否成立。
4. 文档库：共享包解析/校验，提交管线，已有前端的 `system/home`、待办/日程 Markdown 约定直接作为契约。
5. 总管：anywhere-bridge、MCP 工具、摘要簿、事件唤醒；`agent_ask` 先上降级档。
6. 摄入、推送、调度；CLI fork 补齐；备份。

## 6. 未核实 / 风险

- 工作量 28–40 人周为粗估，无实测依据。
- GitHub 被限流：多数项目最近提交日期、Yjs/Loro/AFFiNE 细节、几个许可证文本（Outline、n8n）未核实。
- 四个参考仓都是浅克隆，活跃度不可判断；OAR 接口易变，Windows 部分标「未实测」；Codex 的 ACP 适配层正在迁移。
- ds-bot 依赖 dsh 0.2.2-rc.1 与 Node ≥ 24.9；ds-bot 的回合钩子、`agent.inject` 是否可替换、Claude fork 后如何取新 id、OAR `turn_ended` 字段，均未核实。
- 没有运行任何后端代码。

## 7. 任务 A 暴露的关键事实：OAR 无法让宿主应答审批（2026-11-19，已核对原文）

- `oar/docs/runtimes/codex.md:73`：服务器发来的审批/提问请求被记录后**立即自动应答**（`decline`/`denied`/空授权），「`Session` 不给宿主应答的方法，否则请求会让回合挂起」。`claude.md:86`：Claude 的权限请求「只记录，不应答」，OAR 以 `--dangerously-skip-permissions` 运行（即全放行）。
- DS-Bot 的适配层**能**做真实审批：`local-agents/claude.js:98-103,204` 用 `--permission-prompt-tool stdio` 收 `can_use_tool` 并生成审批卡；`codex.js:156-176` 桥接服务器审批请求；`acp.js` 有 `type:'permission'` 回复通道。
- 因此 v1.3 §6.6 的核心场景（手机上批准 Claude Code 运行训练脚本）**不能只靠 OAR**。

决定（待你确认，见下）：**审批路径走 DS-Bot local-agents 的做法；OAR 仍用于探测安装/登录/模型/用量与只读/无需审批的会话**。具体二选一：
1. 节点内置一层薄适配：Claude 用 `--permission-prompt-tool stdio`、Codex 用 app-server 的审批桥，参照 `ds-bot/src/host/local-agents/{claude,codex,acp}.js`（Apache-2.0，保留 NOTICE）重写为 TS，产出与 OAR 相同的协议事件（`app_request`/`app_answered`）。
2. 给 OAR 提补丁增加宿主应答 API，计入 `upstream-patches.md`。工作量未知、上游接受度未知。

倾向 1。

## 8. 任务 A 后的决策（2026-11-19，用户授权「按流畅度和效果由我决定」）

| # | 决定 | 理由 |
|---|---|---|
| 1 | **审批路径走自建薄适配（选项 1）**：节点内 Claude 用 `--permission-prompt-tool stdio`、Codex 用 app-server 审批桥、ACP 用 `session/request_permission`，参照 DS-Bot `local-agents/*.js`（Apache-2.0）重写为 TS，产出与 OAR 相同的协议事件。OAR 用于探测安装/登录/模型/用量与不需审批的会话 | 手机上批准是核心体验；等 OAR 上游补丁不可控 |
| 2 | 事件 `seq` 由**中枢分配**，节点产出 draft 并带 `source`（OAR streamId/seq/index）用于重连去重 | OAR 的 seq 每次 resume 归零，不能做游标 |
| 3 | HTTP 状态：`E_FORK_UNSUPPORTED` 422、`E_GUIDE_UNREAD` 428、`E_UNSUPPORTED_VERSION` 426 | 采纳 |
| 4 | 保留任务 A 自加的 7 个错误码 | 均有用 |
| 5 | 许可证：目标 **Apache-2.0**（与 DS-Bot、OAR 一致，便于合并上游）；包保持 `private:true`，开源发布阶段（v1.3 P5）再加 LICENSE | 开源按 v1.3 单独阶段 |
| 6 | 事件原文（OAR native）不进协议事件；另存 `event_raw` 侧表，保留 30 天（与原始消息保留期一致），仅调试/回放用 | 协议保持精简，同时不丢排障信息 |
| 7 | 本机无 Docker/Postgres：开发测试用 B 评估后选的内嵌方案；生产用官方 pgvector 镜像 | 不要求用户装系统软件 |

## 9. 任务 F 后的决策（2026-11-19，按「流畅度与效果」由 lead 定）

| # | 问题 | 决定 | 理由 |
|---|---|---|---|
| 1 | 核心目录对 agent 是否只能写 doc_scope | **改为：核心目录的「结构」锁定（不可删/改名/改 type、不可写 `AGENTS.md` 与 `system/*`），「内容」对 agent 可写**（日记、项目、人物、收件箱可直接写）；`system/*` 与各级 `AGENTS.md` 仍对 agent 只读，改动走 `/customize-docs` 与审批 | 否则 agent 连日记都写不了，体验断裂；与 custom-modules §1.3 一致。F2 实现 |
| 2 | 新增 8 个错误码进协议 | 已加入（origin:'own'），协议 148 测试、core 77 测试通过 | |
| 3 | `doc_written` 是否成为协议 SessionEvent kind | **是**：文档写入要进时间线并带 seq，客户端才能按游标补发；目前 SSE 额外事件无 seq，断线会丢。F2 实现 | 与「事件必须可补发」原则一致 |
| 4 | device token 的 write/full scope | **要**：auth 加 scope（`read`/`write`/`full`），配对时由已登录设备或管理员选定，默认 `write`。F2 实现 | 设备越权写文档是安全底线 |
| 5 | 相同正文再写 | **跳过**，返回 `unchanged:true`，不产生新 revision | 避免历史噪音与无谓的同步事件 |

F2 待办：上述 1/3/4/5；X 步（`_module.md`）、`E_SHARD_PATH`（日记分片）；commit 限速测试；nodejieba 分词。
