# 后端复用审计（reuse-audit）

> 只读调研，日期以仓库快照为准（各参考仓 HEAD 提交时间 2026-11-16 ~ 11-18，均为 `git log` 仅 1 个提交的浅克隆，**无法从本地判断提交活跃度**）。
> 标注规则：**[已核实]** = 我读了代码/文档；**[未核实]** = 未读到或只靠页面摘要。工作量为我的**估算**（人·周），非仓库数据。
> 路径前缀：`AA=/Users/alice/data/AnywhereAI/data/research/Agents-Anywhere`、`DB=.../DS-Bot`、`DSH=.../deepseek-harness`、`OAR=.../oar`。

## 0. 总结论（先看这个）

| 域 | 结论 |
|---|---|
| Hub 服务端 | **不整体采用 AA Python server**；只复用其**契约/文档/算法思路**（序号游标恢复、WS ticket、附件流式上传、connector 租约），在 TS Core 里重写。AA server 是"会话+时间线"产品，没有文档库/校验/提案，贴合度约 30% |
| 设备节点 | 以 **DS-Bot app（Electron）+ link（TS）** 为底座；AA connector（Python）不用；OAR 作为**依赖库**嵌入设备节点驱动外部 CLI Agent |
| link/E2E | **fork DS-Bot link**（Apache-2.0，2416 行 TS，有测试）；但它的 RPC 是**单向**（client→host），中枢→设备调用方向要改，是此项最大改造点 |
| Super Agent | 按 v1.3：dsh + ds-bot fork；ds-bot 的 Chief/message_bot/群/goal/任务板全是现成的，**但状态在单个 `state.json`**，需要做存储适配 |
| Agent 适配 | **OAR（TS，Apache-2.0，15 个 runtime）为首选**；DS-Bot local-agents 作为已绑定在 ds-bot 里的内置路径；AA runtime_protocol 仅作契约参考 |
| 文档库 | **自写** commit()/校验/修订/变更集；积木：remark/unified、yaml、postgres。**不上 CRDT**；Yjs/Loro 留作后续编辑器级协同选项 |
| 推送/摄入/搜索 | `web-push`(npm) + 可选 ntfy；摄入自写（小）；中文检索 nodejieba 应用层分词 + PG tsvector，**不装 pg_jieba** |

---

## 1. 参考仓概况（已核实）

| 仓库 | 许可证 | 语言/规模 | 备注 |
|---|---|---|---|
| Agents-Anywhere (`AA`) | Apache-2.0；`NOTICE` 说明早期曾标 MIT，该期代码仍适用 MIT 通知 | server 342 .py / connector 469 .py（python 总计约 22 万行，含测试）；web-next 468 TS(X)；android 279；ios 516；desktop-next(Electron) | 版本 2.0.3（README），Alembic 迁移到 `v2_35`（`docker/README.md`） |
| DS-Bot (`DB`) | Apache-2.0；NOTICE 列出借用 DSH 的 MIT 代码 | ds-bot 插件 `src/host` 72 文件约 2.6 万行 JS；`link/` 2416 行 TS；`app/` Electron；`mobile/` Expo 58 | v0.3 preview（README 徽章） |
| deepseek-harness (`DSH`) | **MIT** | pnpm monorepo，`packages/*` 约 50 个包；要求 Node ≥24.9（`package.json:engines`） | Cordis 插件框架；自带 llm-pi-ai（OpenAI/Anthropic/自建网关）、mcp-client、team、schedule、goal 等包 |
| oar (`OAR`) | Apache-2.0 | `packages/oar/src` 约 5 万行 TS；v0.119.0 | 15 个 runtime 目录（antigravity、claude、codebuddy、codex、cursor、devin、dsh、factory、grok、kimi、opencode、pi、pi-durable、qoder、qwen） |

**注意**：四仓都是本地浅克隆（`git rev-list --count HEAD` = 1），star/活跃度需在线核实；README 的"Projects using OAR"列出 Raft、Kaze、DSH `subagent-oar`、ducter 等使用者（[已核实] `OAR/README.md`），可作为活跃信号但不是提交数据。

---

## 2. Hub / Server 层

### 2.1 AA server 实际有什么 [已核实]

- 技术栈：FastAPI + SQLAlchemy(asyncio)/asyncpg + Alembic + Redis；Python ≥3.12（`AA/server/pyproject.toml`）。约 5.1 万行（含测试）。
- 分层强约束：`core → services → infra → api`，有 `tests/test_architecture_boundaries.py` 强制（`AA/docs/server-architecture.md`）。
- 表（`AA/server/agent_server/infra/db/schema.py`）：connectors、device_runtimes、users、oauth_*、projects、sessions、timeline_items、session_shares、usage_*、pairing_codes、runtime_workflows、planning/goal/message_queue、model_profiles/channels……**没有**文档/修订/变更集/校验器/提案/任务调度对应表（grep 表名确认）。
- 账号：邮箱验证码、OAuth（作为 OAuth provider 也有 `oauth_clients/authorization_codes`）、PBKDF2-SHA256 密码、HS256 JWT（`core/auth.py`），移动端扫码登录（`mobile_login_tokens`）。
- 时间线与实时：`timeline_items` upsert-only，会话序号 `seq`；游标格式 `seq:{n}`；`GET /sessions/{id}/events?after=seq:123` 做恢复，`snapshotRequired` 才回快照；WS 用一次性 ticket（`POST /ws-ticket` → `WS …/ws?ticket=`）（`AA/docs/api/realtime.md`）。写缓冲 + Redis 序号头 + PG 区间租约（`timeline_write_buffer.py` 1126 行、`session_revision_allocator.py`），文档自述有"AOF everysec 窗口内可能丢未落库 upsert"的权衡。
- 附件：`infra/files/{base,local,s3}.py` 的 `FileStorage` 抽象；流式上传限长、MIME 策略有测试（`test_attachment_streaming.py`、`test_attachment_mime_policy.py`）。
- connector RPC：WS `/connector/ws`，Redis 租约 + Pub/Sub 跨实例路由（`infra/connector_rpc.py` 777 行、`redis_coordinator.py`）。
- **没有** E2E 加密：grep `noise|e2ee|end-to-end` 在 server/connector/docs 无命中 [已核实]。服务器可读全部内容（PG 明文），这与 v1.3 的 "Noise IK + 中转只见密文" 冲突。
- **没有**推送：grep `webpush|apns|fcm|ntfy|vapid` 在 server 无命中 [已核实]。
- 会话缓存规则（`AA/docs/session-cache.md`，40 行）：客户端缓存最多 5 个会话、~16MiB、按服务器/账号隔离、游标与历史分页水位分离——**可直接作为我们客户端缓存的规格借鉴**。

### 2.2 AA server 子组件评估

| 组件 | 候选 | 许可证 | 成熟度 | 适配度 | 集成方式 | 风险 | 估算 | 建议 |
|---|---|---|---|---|---|---|---|---|
| 账号/鉴权 | AA `api/auth.py`(723行)、`core/auth.py`、`infra/repositories/users.py` | Apache-2.0 | 有测试(`test_auth.py`)，已在生产（README 说有 Cloud） | 我们是**单主人**自托管（v1.3 §11）；AA 是多用户+邮箱验证码+OAuth server，过重 | **reimplement from spec**：借鉴 PBKDF2 参数、签名 token 结构、ws-ticket；TS 侧用 `jose`/`@fastify/jwt` | 低 | 0.5–1 周 | 自写简版：主人密码/Passkey + 设备令牌 + WS ticket |
| 会话/时间线存储 | AA `core/timeline.py`、`infra/timeline_store.py`、`repositories/timeline.py`、`timeline_write_buffer.py` | Apache-2.0 | 高度打磨（多个 bench/loadtest 脚本） | 我们的"事实来源"是**文档库**，Agent 会话时间线次要（Agent 会话主要存在 ds-bot/dsh 里）。若要在 Hub 保存设备 Agent 会话，只需轻量 upsert+seq | **reimplement from spec**，复用"upsert-only + 单调 seq + 游标恢复 + snapshotRequired"语义；**不要**抄 Redis 写缓冲（个人规模不需要，且引入丢数据窗口） | 中：若照搬会背上复杂度 | 1–1.5 周（简化版，PG 直写） | 取契约，不取实现 |
| 实时（WS+游标恢复） | AA `docs/api/realtime.md` + `services/event_recovery.py` | Apache-2.0 | 文档详尽 | 与 v1.3 §4.3 同步的 `since=seq` 模型一致 | **reimplement from spec**：Fastify + `ws`(或 `@fastify/websocket`)；PG `LISTEN/NOTIFY` 做 fan-out（v1.3 已定） | 低 | 1 周 | 采用其事件命名/恢复规则 |
| 文件/附件 | AA `FileStorage` 抽象 + local/s3 | Apache-2.0 | 有测试 | v1.3 要求内容哈希寻址、WebP 压缩 | **reimplement**（接口形状借鉴）；S3 用 `@aws-sdk/client-s3`，压缩 `sharp` | 低 | 0.5 周 | 自写 |
| connector RPC（设备路由） | AA `infra/connector_rpc.py` + 租约 | Apache-2.0 | 高 | v1.3 的设备通道走 **link（Noise）**而不是明文 WS；单实例部署不需要 Redis 租约 | 仅借鉴"请求-响应 + 超时 + 在线状态由连接推导而非存库"原则 | 低 | — | 不复用代码 |
| 部署 | AA `docker/*`（含 compose.postgres） | Apache-2.0 | — | 需要 Redis；我们 v1.3 栈为 Caddy+PG+core+link-relay+agents | 参考 | — | — | 不复用 |

### 2.3 决策：AA Python server —— as-is / port / 仅契约？

- **as-is 采用**：不推荐。理由：(a) 语言不一致（v1.3 §10.1 已定 TS，且协议类型/文档解析器要与客户端共享）；(b) 缺文档库/校验/提案/E2E/推送，要新增的部分占我们工作量大头，反而要在两种语言间划边界；(c) 依赖 Redis 且用自带 fork 的 `httpx-s3-client`（git 依赖，`pyproject.toml`）；(d) 2.x 版本 schema 迁移频繁（`v2_35`，且 `v2.24` 起"不兼容滚动升级"），上游变动大，fork 后合并成本高。
- **port 到 TS**：不推荐整体移植（server 约 5 万行，30%+ 与我们无关：usage 统计、model_channels 1597 行、tokens_link、email_accounts 等）。
- **仅复用 contracts/ 与 docs/api**：**推荐**。可直接用的规格材料：`AA/contracts/protocol/1.1/schemas/*.json`（event-envelope、event-recovery-response、ws-ticket、session-snapshot 等，JSON Schema 可直接生成 Zod/TS 类型）；`contracts/runtime-control/2.x`；`docs/api/realtime.md`、`session-cache.md`、`session-message-queue.md`、`goals.md`。`contracts/` 目录下共 7 个契约族，**许可证同仓库 Apache-2.0**，可 vendor 拷贝并保留 NOTICE。
- 注：`contracts/protocol/1.1/README.md` 明说 Web/Electron 类型由该目录生成——说明 JSON Schema → 类型的流水线已被作者验证。

---

## 3. 设备节点 / Connector

### 3.1 三条路线对比 [已核实]

| 方案 | 语言/运行时 | 在设备上跑什么 | 三平台 | 打包 |
|---|---|---|---|---|
| AA connector (`AA/connector`) | Python ≥3.12，依赖 `agent-client-protocol`、`claude-agent-sdk`、`openai-codex`、`meshcall`(含一个 **Go Router** 本地进程)、`pexpect`/`pywinpty`、`psutil` 等（`connector/pyproject.toml`） | `anywhere-cli`：HTTP/WS 连 server，本地 RPC，托管 Codex/Claude/DSH/ACP(Pi, Hermes) runtime | Mac/Win/Linux 均有（pexpect vs pywinpty 分平台） | **Desktop 不冻结 Python**：Electron 内置 `uv` 二进制 + connector 源码，首启 `uv sync` 装环境（`desktop-next/package.json` 的 `bundle:uv`；`docs/desktop-connector-environment.md` 描述环境指纹/恢复/镜像切换）。需联网下依赖，有大量"环境损坏→清理重下"的运维面 |
| DS-Bot app+engine (`DB/app`,`DB/ds-bot`) | Electron + Node；engine 为 DSH；自带 Python/Node 运行时（`app/scripts/prepare-runtime.mjs` 移植自 DSH，固定版本+校验和） | 完整 ds-bot（Bots、群聊、记忆、local-agents、computer-use、浏览器） | `electron-builder.yml` 有 win / mac(zip) / linux 三段 [已核实]；README 说三平台安装包 | electron-builder；mac 未签名需用户"仍要打开"（README） |
| OAR (`OAR/packages/oar`) | TS 库（Node），无守护进程；`spawn` 外部 CLI | 作为库嵌入我们的设备节点，`defaultRuntimes.require("claude").session(...)` | 文档对 Windows 有若干注记（如 Codex 在 Windows 上 `abort` 行为、`taskkill /T`），部分标 "not run"（`OAR/docs/spec/runtime-matrix.md`）→ **Windows 覆盖不均** | npm 包；CLI `@botiverse/oar-cli` |

### 3.2 评估与建议

| 项 | 内容 |
|---|---|
| 候选 | ① DS-Bot app 作壳（v1.3 已定） ② AA connector ③ OAR 嵌入 |
| 适配 | 设备节点要 = "link 终端 + 本机工具 + Agent 宿主"。DS-Bot app 已有前两者的基础（`host/computer`、`host/browser`、`host/local-agents`、`mobile.js` 即 link 上暴露的 API 面，658 行）；AA connector 的强项是**多 runtime 状态同步到服务器**，但它的上行协议绑 AA server |
| 集成方式 | DS-Bot app：**fork**（v1.3 已定，私有）；OAR：**depend**（npm）；AA connector：**不采用**（语言栈+Go Router+uv 首启安装与"Electron 单语言"冲突） |
| 风险 | (1) DS-Bot 是 v0.3 preview、单作者主导，fork 后要维护 `docs/upstream-patches.md` 记账（v1.3 已写）；(2) Electron mac 签名/公证由我们自己做；(3) 把 "设备节点" 做成 ds-bot 插件（`anywhere-bridge`）依赖其内部 `rt/ctx` 结构，上游大改会断 |
| 估算 | 节点协议实现(node.hello/tool.call/…)+工具集首版：3–4 周；Win/Linux 打包与验证：1–2 周（DS-Bot 已有基础） |
| 推荐 | **以 DS-Bot app 为壳；OAR 用来驱动外部 CLI；AA connector 仅作"如何把 runtime 状态归一"的参考** |

---

## 4. link / relay / E2E

### 4.1 DS-Bot link 事实 [已核实]（`DB/link`）

- Apache-2.0（`link/package.json` license 字段 + 仓库 LICENSE）；Node 24；2416 行 TS；依赖：`@lukeburns/clatterjs 1.0.0`(Noise)、`@noble/{ciphers,curves,hashes}`、`ws`。
- 协议：`Noise_IK_25519_ChaChaPoly_SHA256`（`src/noise.ts`），设备 id 由公钥派生（`keys.ts`），一次性配对码在**加密握手内**传输（`pairing.ts`，`DeviceRegistry.authorize`，5 次失败作废），QR/URI 配对 `pairingUri`。
- 中继 `server/gateway.ts`(338)：只转发密文，带限速（每地址 socket 数、每小时新设备数、每小时字节、帧率/帧大小），`DSBOT_LINK_DATA` 文件持久化设备表（`store.ts`），测试 4 个（`link/test`）。
- 拓扑：**HostLink**（电脑，主动连出到 relay）↔ **SecureTransport/RpcClient**（手机）。消息类型仅 `rpc.request | rpc.response | rpc.error | event`（`frames.ts:31`）；`HostLink.handle(method, params)` 处理 `rpc.request`，`emit()` 向所有 ready 隧道广播 `event`；**client 侧只发请求、收事件**（`host.ts:361` 只处理 request；`rpc-client.ts` 有 `onEvent`）。→ **目前是单向 RPC**（client→host），与 v1.3 要求的"双向 RPC"不符。

### 4.2 拓扑改造分析

v1.3 §3.1：星形，Hub 固定对端，设备 → Hub 的 `core.*` 与 Hub → 设备的 `node.*` 都要有。两种映射：

| 方案 | 做法 | 改动量 | 评价 |
|---|---|---|---|
| A. **设备 = HostLink，Hub = client（每设备一条）** | 设备像"电脑"一样连出到 relay 并等待；Hub 作为 client 向每台设备发 `node.*` RPC（现成方向），设备 `emit` 事件上报心跳/Agent 状态（现成）。设备→Hub 的 `core.*` **不走 link**，改走设备直接 HTTPS 调 Hub REST（设备令牌）或另加反向 RPC | 小：不动 Noise；配对方向与 v1.3 描述相反（设备出示二维码/配对码，Hub 扫或输入）；需 Hub 持有每设备 client 身份 | **推荐起步**，90% 复用 |
| B. 设备 = client，Hub = HostLink（一个 host 多隧道） | `HostLink` 已有 `maxTunnels` 和 `tunnels` Map，天然多 client；缺的是 **host→client 的 rpc.request** 与 client 侧 handler | 中：在 `frames/host/secure-transport/rpc-client` 增加反向请求处理（约数百行，我的估算），并保证 `calls`/超时/取消/ready 状态对称 | 更贴 v1.3 原文；二次开发量大于 A，且 `host.ts` 把"手机"的假设（`onReadyCount`、`admits/authorize` 语义）写死 |
| C. 仅 A 的变体：两条单向通道叠加 | 每设备同时是 host（收 node.*）与 client（调 core.*）→ 两条隧道 | 小但连接数翻倍 | 不推荐 |

- **其他需改项**：Hub 长期身份（设备首次连接记住 Hub 公钥，TOFU）——Noise IK 本身要求发起方事先知道对方静态公钥，这点 DS-Bot 通过配对 URI 带入（`PairingOffer`），设备侧存 `PairedHost`（`secure-transport.ts`）[已核实结构，细节 未核实]；"新设备需已信任设备批准"是**新逻辑**（DS-Bot 无此项）；设备属性/能力清单挂在 `node.hello`（应用层，不需改 link）。
- 限制：`MAX_RELAY_FRAME_BYTES` / 每小时字节限（默认 512MiB/h/地址）对自用要调；文档同步大批量要分块（有 `relay-download.test.ts`，说明大下载有处理，细节 未核实）。
- 许可证：Apache-2.0，fork 需保留 NOTICE/版权，修改处注明；`@lukeburns/clatterjs` 许可证 [未核实]（需查 npm）。
- 估算：方案 A 1–1.5 周（含 Hub 侧 client 池、设备表、撤销、重连）；方案 B 2.5–3.5 周。
- **推荐**：**fork link，先走方案 A**（中枢作 client、设备作 host），`core.*` 走 HTTPS+设备令牌；之后若要再统一，补反向 RPC。需要拍板：这是对 v1.3 §3.1 文字的改动（配对方向相反），建议在方案里明说。
- 另一选项（备忘）：不使用 Noise，直接 TLS(Caddy)+设备令牌，与 AA 同类。代价：Hub 可读明文——而 Hub 本来就持有全部文档，E2E 对"设备↔中枢"的收益主要是**中转机不可信时**防窥；v1.3 把 relay 与 Hub 同机部署（§10.2 `link-relay` 在同一 compose），此时 E2E 的实际增益较小。属于产品决策，提示给你。

---

## 5. Agent 运行时与 Super Agent（dsh + ds-bot）

### 5.1 已核实的现成能力（`DB/ds-bot/src/host/*`，约 2.6 万行 JS）

| 能力 | 位置/证据 | 对 Super Agent 的意义 |
|---|---|---|
| Chief 主 Bot | README "Main bot … Chief"；`mainBotIds` 在 state | 直接改名/改提示词 |
| `message_bot` 派活 | `tools.js:252`；`handoffs.js`(454)；`delivery.js`；`ledger.js`（消息账本 plan `2026-11-10-message-ledger.md`） | 与 v1.3 "跨 Agent 消息记入消息账本"同向 |
| 群聊/管理员/成员 | `groups.js`(2046)、`roster.js`(1029) | 可直接用 |
| 群目标 Goal | `goals.js`(809)；`2026-11-01-group-goal.md` | v1.3 §6.4 的"完成标准"可参考 |
| 群任务板 | `docs/plans/2026-11-12-group-task-board.md`：`group_task` 工具，状态 active/review/blocked/done/cancelled，存 `room.tasks`，**随 `state.json` 保存**，"不解析聊天猜状态" | 与 v1.3 任务模型接近，但存储位置是 state.json，需改为写 Core |
| 记忆三层 | `memory*.js`(合计约 3000 行) | 直接用 |
| 定时 | `schedules.js`；DSH 另有 `packages/schedule` | 总管定时任务 |
| 本地 Agent CLI | `host/local-agents/*`（acp/claude/codex/engines/mcp…）；plan 列了 25+ 个 `local-*` 路由 | 见 §6 |
| 手机 API 面 | `mobile.js`：`API_VERSION=1` + `CAPABILITIES` 能力名列表，已含 state/chat/send/feed/notices/questions/approvals/memory/usage… | **这正是 node.agent.* 的现成映射表** |
| 模型提供方 | `providers.js` 走 DSH `llm-pi-ai`，协议 `openai-completions / openai-responses / anthropic-messages` | 满足 "自建网关" 与 ccgw |
| 平台工具经 MCP 挂载 | DSH 有 `packages/mcp/mcp-client`；ds-bot `capabilities.js` 管 mcp/skill/pack 能力项（每 Agent 对账） | 平台 MCP（doc_*/task_*…）可作为 mcp 能力挂给 Chief |

### 5.2 风险点 [已核实]

- **状态存 `state.json` 整体重写**（`store.js`、`constants.js:24` 注释"written whole on every save"）：bots、rooms、tasks、works、requests 都在一个 JSON 里。这和 v1.3 "平台数据不放在 Agent 插件状态里" 一致——意味着**任务/提案必须由 Core 持有**，ds-bot 的 `group_task` 需要改为薄代理（写 Core）或保持"群内任务"与"平台任务"双轨并由总管桥接。
- **依赖 DSH 版本**：README 写明 "Tested with dsh 0.2.2-rc.1"，并有 `ds-bot doctor` 处理 profile 里固定旧版 DSH 包的问题——升级摩擦已被作者承认。
- **DSH 要求 Node ≥24.9**；Cordis 插件模型学习成本高（`DSH/docs/cordis-primer.md`）。
- **"让步总账"** `docs/plans/2026-10-13-dsh-concessions.md` 记录了因 DSH 限制所做妥协，fork 前必读 [未读全文，未核实内容]。
- 服务器侧运行形态：`DB/docker/`、README "Docker (NAS, Linux server)" [已核实存在，未跑过]，与 v1.3 `agents` 容器一致。
- 单用户假设：ds-bot 的"你/Main Bot/群管理员/成员"权限体系是单主人的，与 v1.3 单主人实例吻合。

### 5.3 决策

| 项 | 内容 |
|---|---|
| 候选 | ds-bot（fork 插件）作总管运行时；备选：直接用 DSH 的 `team`/`subagent`/`schedule` 包自搭（不推荐：失去群聊/记忆/IM/UI） |
| 集成方式 | **fork + 外挂插件 `anywhere-bridge`**（v1.3 已定）；对 ds-bot 本体只打少量补丁并记账 |
| 估算 | 总管改造（提示词、平台上下文注入、MCP 工具挂载、任务表桥接、事件唤醒）：3–4 周；设备 Bot 映射 `node.agent.*`：1–2 周（复用 `mobile.js` 能力面） |
| 风险 | 上游合并；`state.json` 与 Core 双写一致性；DSH rc 版本 API 变动 |
| 推荐 | 同 v1.3；但**第一周先做一个"空转验证"**：ds-bot 以 Docker 在服务器启动 + 挂一个最小 MCP（`doc_read`）+ 由 Core 事件唤醒 Chief，验证三个核心假设（MCP 挂载、事件注入、无头运行） |

---

## 6. Agent 适配器

### 6.1 对比 [已核实]

| 维度 | OAR | DS-Bot local-agents | AA runtime_protocol/ACP |
|---|---|---|---|
| 语言/形态 | TS 库，`@botiverse/oar` 0.119.0；另有 `@botiverse/oar-cli`，`oar mcp` 可把"派活给其他 runtime"暴露为 MCP | JS，嵌在 ds-bot：把 CLI 注册成 DSH 的一个 LLM adapter 路由（`local-claude-code` 等），CLI 会话映射到 DSH Session；通过 loopback MCP(`mcp.js`，随机端口+bearer) 把团队工具暴露给 CLI | Python，`AgentRuntime/RuntimeProvider/RuntimeHostClient` 契约；runtimes: codex, claude, dsh, acp(Pi, Hermes) |
| 覆盖 | 15 个 runtime 目录 | 25+ 内置路由（plan 列表）+ 自定义 ACP | 4 类（codex/claude/dsh/acp） |
| 抽象层次 | **会话级**：`prompt/steer/queue/withdraw/abort/compact`，带类型化 accepted/rejected；事件统一为 `seq + agentPath` 记录流（`docs/spec/record-stream.md`），保留原生帧 verbatim | **模型级**：CLI 当作"一个模型"，把其 thoughts/tools 渲染成 Bot 的思考行；权限弹窗→`approve_agent_action` 卡 | Timeline 条目 + 审批/表单 interaction + 目标/计划 |
| 额外能力 | installation/version、login/logout/status、usage 配额、models、inventory(skills/MCP)、config-form、orientation；`serveMcpTools` 给任意 runtime 挂宿主工具；子 Agent 图/游标；崩溃恢复（`docs/runtimes/crash-resume.md`） | 与 ds-bot 群聊/记忆/任务一体 | 与 AA server 的 Timeline/事件游标一体 |
| 与 DSH 关系 | 通过 `dsh --profile acp --patch` 起子进程接入（`OAR/docs/runtimes/dsh.md`） | 原生在 DSH 内 | connector 内的 `runtimes/dsh` + `dsh-bridge-next` 插件 |
| 平台 | 注记显示 Windows 部分未实测 | 随 Electron 三平台 | 三平台 |
| 许可证 | Apache-2.0 | Apache-2.0 | Apache-2.0 |

### 6.2 建议

- 在 v1.3 里，"设备 Bot（DS-Bot 本机运行时）"和"本地 CLI Agent"的**状态统一为 idle/working/waiting_user/blocked/offline**。DS-Bot 路线直接得到这些状态（审批卡、blocked 记录），不需要 OAR。
- **OAR 的价值在 v1.3 当前未覆盖的场景**：(a) 设备上要让总管**直接**驱动 Claude Code/Codex/Cursor 等而**不经 ds-bot Bot 包装**（会话级 steer/queue/abort 更精确，且有"诚实应答"的 rejected 码）；(b) 查询安装/登录/用量/模型（设备页要显示"这台 Mac 上 Claude Code 剩余额度"）；(c) 外部 Agent 联邦的 TS 适配器接口可借鉴。
- **推荐**：**两层并存**：默认内置走 DS-Bot local-agents（零额外工作，v1.3 已选）；设备节点里**加 `@botiverse/oar` 作依赖**用于 installation/usage/models 查询与"纯 CLI Agent"卡片（`kind: acp-cli`）。OAR 的 record-stream 概念可作 Hub 侧 Agent 卡片 `transcript` 的格式参考。
- AA runtime_protocol：**不作依赖**，其 ACP 统一接入方案文档（`docs/runtime-protocol/acp-unified-integration-proposal.md`）可参考"类型化 Agent 定义 + 方言钩子"的设计；"不允许 Server 下发启动命令"这条安全原则（该文档第 2 节非目标）建议我们**照抄**：Hub 不得下发设备上的启动命令/环境变量。
- 工作量：OAR 嵌入设备节点 1–1.5 周（仅 installation/models/usage + 一两个 runtime 会话）；风险：0.x 版本接口频变（版本号 0.119.0）→ 锁定版本、薄封装。
- 另见已有笔记：`/Users/alice/data/AnywhereAI/platform/docs/backend/fluidity-a-oar-aa.md`（OAR/AA 的 record/timeline 细节调研，该文件仅写到第 6 节标题，后半段为空）。

---

## 7. 文档库：修订 / 同步 / 冲突 / Markdown 解析

### 7.1 事实前提（来自 v1.3 §4）

存储模型 Doc/Revision/Changeset/Attachment/Index；服务器权威、单调 `seq`、`base_rev` 提交、**段落级三方合并**、真冲突保留服务器版本并存"冲突修订"；**明确不做**协同实时编辑；每日导出只读 Markdown 镜像到 Git。

### 7.2 候选（许可证/活跃度；GitHub 页面检查结果，API 被限流，故仅部分数据）

| 候选 | 许可证 | 规模/活跃度（本次核实情况） | 适合做什么 | 对我们的适配 |
|---|---|---|---|---|
| **Yjs** | MIT [已核实：GitHub 页面] | ~23.1k stars，2309 commits；最近提交日期 未核实 | 若将来要"打开中文档实时协同编辑" | v1.3 已说"以后可对正在打开的文档引入 Yjs"。**现在不引入**：CRDT 与"文档=Markdown 文本+校验器+修订链"模型冲突（校验器要在确定文本上跑，CRDT 合并出的文本可能违反不变量，需合并后再校验）。 |
| **Loro** | MIT [已核实] | ~6.3k stars；支持 Rich Text(Fugue)、可移动树、版本控制/时间旅行、浅快照；JS(WASM)/Rust/Swift；提交日期 未核实 | 同上，且自带历史 | 同 Yjs 理由；亮点是 Swift 绑定（iOS）。**待办备选，不进首版** |
| **Automerge** | MIT；pushed 2026-11-17；~6.7k stars [已核实：GitHub API 返回] | 活跃 | 同上 | JSON 文档 CRDT，对"Markdown 文本 + frontmatter"不如 Yjs/Loro 自然 |
| **Obsidian LiveSync** (vrtmrz) | MIT；pushed 2026-11-18；~13k stars [已核实：API] | 活跃 | 参考其"离线编辑+冲突提示"体验；实现基于 CouchDB 复制 | 不能直接用（绑 Obsidian 插件+CouchDB）。我们的模型是服务端权威 |
| **SiYuan** | **AGPL-3.0** [已核实] | ~47.3k stars | 文档存 `.sy` JSON，非 Markdown；云同步为付费特性 | **不可 fork**（AGPL 与"开源但可闭源/宽松发布"目标冲突；v1.3 §11 未写目标许可证，待你定）；仅借鉴 |
| **Outline** | 许可证 `NOASSERTION`（GitHub API；实际为 BSL 1.1，**该点未在页面核实**）；pushed 2026-11-18；~41k stars | 活跃 | 团队知识库，Yjs 协同 | 体量大、多用户；BSL 限制商用托管。不 fork |
| **AFFiNE** | 页面显示 MIT（社区版）；~74.7k stars；Yjs + y-octo(Rust) + OctoBase 为上游；ee 目录 未核实 | 活跃（具体日期未核实） | 块编辑器+本地优先 | 产品形态是自有块模型，非 Markdown。不 fork |
| **Logseq** | 未核实 | — | — | 未检查，不评估 |
| **Git 类**（isomorphic-git / simple-git / libgit2 绑定） | isomorphic-git 未核实 | — | 修订链、三方合并、diff | v1.3 明确"不依赖 Git 工作区"；**可只用于每日镜像导出**（`git` CLI 即可）。段落级三方合并**可用 `node-diff3` 之类**（具体包名/许可 未核实，需在实现前核对） |
| **remark/unified + mdast + yaml** | 均 MIT（unified 生态惯例，未逐包核实） | 事实标准 | Markdown AST、frontmatter、行号定位 | v1.3 已选；用 `remark-parse` + `remark-frontmatter` + `yaml` + `unist-util-position`；模块语法（Tasks emoji 等）自写行解析器 |

### 7.3 结论

- **不存在**能直接承载"Markdown 文本 + 类型化模块 + 五层校验 + 变更集 + 分区权限"的开源后端 → **自写 Core 文档层**（v1.3 的核心价值）。
- 自写部分所需积木：`unified/remark`、`yaml`、`ulid`、`pg`/`postgres.js`/`drizzle|kysely`、`zod`、三方合并库（待选）、`sharp`。
- 同步协议**参考 AA 的游标恢复语义**（`since=seq` ↔ `after=seq:n`）与 `session-cache.md` 的"游标与分页水位分离"规则；离线队列、冲突卡自写。
- CRDT：首版不用。如果之后要做"同一段同时打字"，**优先 Yjs（生态最大、有 hocuspocus 等服务端，未核实其许可证/活跃度）**，只对"当前打开的文档"启用，并在合并后重新走 commit() 校验。
- 估算：commit()/revision/changeset/索引/校验器框架 4–6 周；同步服务+离线客户端层 3–4 周；Obsidian 导入器 1–2 周。

---

## 8. 推送、摄入、搜索

| 项 | 候选 | 许可证/活跃度 | 适配 | 集成 | 估算 | 建议 |
|---|---|---|---|---|---|---|
| Web Push | npm `web-push`（web-push-libs/web-push） | 页面未显示许可证类型（通常为 MPL-2.0，**未核实**）；~3.6k stars，1079 commits；支持 `generateVAPIDKeys/setVapidDetails`；README 警告 Apple Push 可能对 localhost 的 VAPID subject 返回 `403 BadJwtToken` | 满足 v1.3"服务器首启自动生成 VAPID" | depend | 0.5 周 | 采用；VAPID subject 用真实 `mailto:`/https URL（对应上述 Apple 报错） |
| 自建推送中转 | **ntfy**（binwiederhier/ntfy） | Apache-2.0；pushed 2026-11-17；~35.6k stars [已核实：API] | Android UnifiedPush、iOS 可选 | 外部服务（compose 一个容器），Core 通过 HTTP 发布 | 0.5 周 | 采用为可选项（v1.3 已定） |
| Android FCM | `firebase-admin` | 未核实 | v1.3 把 FCM 作为选项 | depend | 0.5 周 | 低优先 |
| 摄入/Webhook 映射 | Huginn(MIT, pushed 2026-11-18, ~50.6k★ [API])、n8n(许可证 NOASSERTION=Sustainable Use，未核实文本) | — | 它们是通用自动化平台，体量与我们"统一事件格式+幂等摄入"不匹配 | **不 fork**；仅借鉴"来源令牌+限流+健康监控"。字段映射用 **JSONPath**（`jsonpath-plus` 等，许可 未核实）+ zod | 摄入 API+来源监控+Webhook 映射 1.5–2 周 | 自写；v0.2 的摄入/幂等/心跳逻辑（`/Users/alice/data/AnywhereAI/backend/anywhereai/pipeline.py` 等，Python，未逐行读）按 v1.3 §10.3 迁移 |
| 全文检索（中文） | **nodejieba**（yanyiwu/nodejieba） | MIT；pushed 2026-10-12；~3.2k★ [API] | v1.3 已选"应用层分词写入 tsvector" | depend；原生 addon，需要跨平台预编译 [未核实预编译覆盖] | 0.5–1 周 | 采用；备选纯 WASM/JS 分词（`@node-rs/jieba` 未核实）避免 node-gyp |
| PG 扩展中文分词 | pg_jieba | BSD-3-Clause；页面仅列 PG 9.x–11.x 支持，57 commits，**活跃度存疑** [已核实：页面] | 需编译扩展，与 v1.3"避免依赖需编译扩展"相反 | — | — | **不用** |
| 向量 | pgvector | 未单独核实 | v1.3 已选 | depend | — | 沿用 |
| 解析 | remark/unified | 见 §7 | | | | |

---

## 9. 后端整体栈决策矩阵

| 组件 | 选择 | 来源 | 集成方式 | 自写比例 | 估算 |
|---|---|---|---|---|---|
| Core 框架 | Fastify + Zod + MCP 官方 TS SDK | 新 | — | 100% | 基础 1 周 |
| 账号/设备令牌/ws-ticket | 自写简版（参考 AA `core/auth.py`） | AA（思路） | reimplement | 90% | 1 周 |
| 文档库 + commit() + 校验器 + 变更集 + 索引 | 自写 | — | — | 100% | 6–8 周 |
| 解析 | remark/unified + yaml + 自写行解析 | OSS | depend | 30% | 含上 |
| 同步协议 + 离线队列 + 冲突卡 | 自写；协议语义参考 AA realtime/session-cache | AA（规格） | reimplement | 85% | 3–4 周 |
| 实时 | Fastify WS + PG LISTEN/NOTIFY | OSS | depend | 60% | 1 周 |
| 附件 | 自写 + sharp + 可选 S3 | OSS | depend | 70% | 0.5 周 |
| 协议类型 | JSON Schema→Zod，vendor AA `contracts/protocol/1.1` 的信封/恢复/ticket schema，其余自定 | AA | vendor | 70% | 0.5 周 |
| link relay | DS-Bot `link/server` | DB | **fork** | 10%（限速调整、持久化路径） | 0.5 周 |
| link 端点（Hub 侧 client 池 / 设备侧 host） | DS-Bot `link/src` | DB | fork，方案 A | 25% | 1–1.5 周 |
| 设备节点协议 + 工具集 | 自写，映射 `DB/ds-bot/src/host/mobile.js` | DB（映射表） | — | 70% | 3–4 周 |
| 桌面壳 | DS-Bot `app/` | DB | fork | 20% | 打包验证 1–2 周 |
| 手机壳 | v1.3 写 Expo（DS-Bot mobile 为 Expo 58）；注意 `platform/README.md` 现写的是 Capacitor | DB | fork | — | 见其他文档 |
| 总管运行时 | dsh + ds-bot + `anywhere-bridge` 插件 | DB+DSH | fork+插件 | 25% | 4–6 周 |
| 外部 CLI Agent 适配 | ds-bot local-agents（内置）+ OAR（依赖） | DB+OAR | depend | 10% | 1–1.5 周 |
| 推送 | `web-push` + 可选 ntfy | OSS | depend | 40% | 1 周 |
| 摄入 + 初筛 worker | 自写（v0.2 逻辑迁移） | v0.2 | port | 100% | 3–4 周 |
| 搜索 | PG tsvector + nodejieba + pgvector | OSS | depend | 40% | 1 周 |
| 备份/镜像导出 | `pg_dump` + 文档导出 + git CLI + restic | OSS | 外部工具 | 20% | 0.5 周 |

合计（后端侧，不含各端 UI）粗估 **28–40 人·周**，其中约 60% 在"文档库/校验/同步/摄入/总管桥接"这些没有现成开源可替代的部分。

---

## 10. Top 5 风险

1. **link 单向 RPC**（§4）：v1.3 §3.1 假设"双向 RPC"可直接复用，实际 `host.ts` 只处理 client→host 请求。若走方案 B 需改协议核心并重新过安全评审；方案 A 改变了配对方向。需先定。
2. **ds-bot/DSH 上游依赖**（§5）：v0.3 preview + DSH rc，fork 后合并成本、`state.json` 双写一致性、Node ≥24.9 与 Cordis 学习曲线。缓解：第一周做空转验证；严格记 `upstream-patches.md`。
3. **文档库完全自写且是产品核心**（§7）：无可直接复用的开源后端。三方合并、校验器 5 层、分区权限、变更集撤销的规格复杂，需求变动会放大。缓解：先做最小纵切（日程+待办两个模块端到端）。
4. **许可证/合规面**：(a) 基线 Apache-2.0 良好，但 SiYuan(AGPL)、Outline(BSL，待核实)、n8n(Sustainable Use，待核实)不可 fork；(b) AA 的 NOTICE 提到早期 MIT 期代码的特殊通知，vendor `contracts/` 时需逐文件看 NOTICE；(c) `@lukeburns/clatterjs`、`web-push`、`nodejieba` 的预编译/许可需最终核对；(d) 项目目标许可证尚未在 v1.3 里明确。
5. **跨平台设备能力不均**（§3、§6）：OAR 对 Windows 若干行为标"未实测"；DS-Bot 的 computer-use 在 Win/Linux 用另一套驱动；iOS 无后台长连接，设备工具仅前台可用。缓解：能力清单由设备 `node.hello` 如实声明（v1.3 已设计）；Windows/Linux 验收单列。

---

## 11. 必须自己写的清单

1. 文档库核心：Doc/Revision/Changeset、`commit()` 管线、五层校验器框架 + 结构化报错、分区(zone)权限、索引派生与重建、变更集撤销。
2. 内置模块（日程/待办/日记/项目/人物/台账/收件箱/阅读）的解析器+校验器+视图查询。
3. 同步服务：`seq` 增量、`base_rev` 三方合并、冲突修订与冲突卡、离线队列（客户端 SQLite 层）。
4. 设备注册表 / Agent 注册表 / 任务模型 / 提案生命周期（批准绑定内容哈希）/ 事件总线 / 调度器。
5. 节点协议 `node.*` 与 link 的拓扑改造（方案 A 的 Hub client 池，及可选反向 RPC）、新设备批准流程。
6. `anywhere-bridge`：总管的 MCP 工具集（doc_*/agent_*/device_*/task_*/proposal_*）、"现场"上下文注入、事件唤醒、ds-bot 任务板到 Core 的桥接。
7. 摄入 API（幂等、来源令牌、Webhook 映射、切窗、初筛 worker、来源健康监控）。
8. Obsidian 导入器、结构包机制、每日只读镜像导出。
9. 推送路由（在线状态→最近活跃设备、勿扰/预算）、本地通知预排。

## 12. 待你拍板的 3 件事

- link 拓扑：先走**方案 A（设备=host，Hub=client，core.* 走 HTTPS）**，还是直接做**方案 B（反向 RPC）**？
- 设备↔Hub 是否仍坚持 Noise E2E（relay 与 Hub 同机时增益有限）？
- 项目目标许可证（决定能否借鉴/依赖 AGPL/BSL 类项目的代码）。

## 13. 本次未核实 / 受限

- GitHub API 被限流；yjs、loro、siyuan、AFFiNE、web-push、pg_jieba 仅取到页面摘要，**最近提交日期均未取到**。
- 未运行任何参考仓代码；AA/DS-Bot 的测试未执行，"成熟度"仅依据测试文件存在与文档完整度。
- 未读：DS-Bot `2026-10-13-dsh-concessions.md` 全文、`2026-10-24-mobile-app.md`；AA `docs/api/session-api-proposal.md` 全文；v0.2 `backend/` 具体实现（仅按 v1.3 §10.3 引用）。
- Logseq、Hocuspocus、isomorphic-git、jsonpath 库、三方合并库（`node-diff3` 等）、`@lukeburns/clatterjs` 许可证：未核实。
