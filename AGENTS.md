# AGENTS.md — AnywhereAI 平台仓库（所有 Agent 与协作者必读）

> 本文件同时是**交接文档**和**进度监控文档**。任何人（或 Agent）接手前先读完它。
> **硬性规则：每次 `git commit` 之前，必须先更新本文件的「§3 进度看板」「§4 最近变更」和「§1 状态行」。**
> 提交前钩子 `scripts/check-handoff.mjs` 会检查：本文件是否随本次提交一起被修改。装法见 §7。

## 0. 这是什么

个人 Agent 平台：服务器上一个中枢（core）加常驻总管 Agent，每台设备装同一个 App 作为设备节点，设备上的 Claude Code / Codex / DSH 等 Agent 统一接入、统一调度；文档系统以 Markdown 为事实来源，Agent 经严格校验后编辑。设计见仓库上级目录的 `AnywhereAI_平台方案_v1.3.html`；后端决策见 `docs/backend/architecture.md`。

## 1. 状态行（每次提交前更新）

- **最后更新**：2026-11-20
- **阶段**：后端第一阶段（P1）骨架已建成并联调到「前端 ↔ 中枢」；待做：审批解禁、端到端冒烟、总管桥接（P2）。
- **一句话**：协议、文档包、中枢（会话/时间线/文档写入）、设备节点、前端实时模式都已提交并各有测试；还没有跑过「真实 Claude/Codex 会话」，也没有在真实 Postgres+pgvector 上跑。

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
| `docs/` | 规格与设计：`docs/backend/*`（后端）、`docs/*.md`（前端/文档系统/待办/预设包等） | |
| `NOTICE` | 第三方许可与改编声明（引入他人代码必须登记） | |

## 3. 进度看板（每次提交前更新）

状态：✅完成并验证 · 🟡部分/有已知缺口 · ⏳进行中 · ⬜未开始

### 3.1 后端
| 项 | 状态 | 说明 / 验证 |
|---|---|---|
| 协议包 | ✅ | 154 测试 |
| 文档共享包 | ✅ | 88 测试；前端 5 个脚本数不变（27/31/38✓/51/35） |
| 中枢：设备/配对/令牌/scope | ✅ | 令牌哈希、单次配对码、吊销踢 socket、read/write/full |
| 中枢：会话与时间线 | ✅ | seq 由中枢分配、`asOfSeq` 快照、`after` 补发、慢消费者补发；压测 2 万事件约 5 万/秒（内嵌库，关 fsync） |
| 中枢：文档写入管线 `commit()` | ✅ | 五层校验、变更集、撤销、指南已读、审批令牌、`doc_written` 进时间线、中文分词（nodejieba，可回退） |
| 中枢：答案接口 | ✅ | `POST /sessions/:id/answers`，幂等、`E_OUTCOME_UNKNOWN` 不自动重试 |
| 中枢测试总数 | ✅ | 150 |
| 设备节点 | ✅ | 48 测试；假 CLI 端到端；Codex 适配器已对照**真实 codex 0.167 的协议类型**校正并有夹具；设备端 `ask`/`transcript`/`digest_pull` 与 fork 能力探测；离线摘要账本 |
| 桌面 IPC | ✅ | smoke 21/21 |
| 摘要簿业务逻辑 | ✅ | 每轮仅存最终回复、脱敏、隐私标记、可插拔摘要器、中英检索、新鲜度；`pullFromDevice` 已实现但**没有自动触发点** |
| 总管工具（中枢侧 MCP：15 个工具、账本、看板、唤醒事件、`agent_ask` 降级阶梯） | ✅ | 手写 MCP（未引官方 SDK）；`agent_ask` 对目标会话零接触有测试；未连真实 MCP 客户端 |
| 总管桥接插件 `anywhere-bridge`（dsh 侧，`agents/`） | ✅ | 21 测试；对 dsh/ds-bot 集成点逐条标 CONFIRMED/WRONG/UNVERIFIED（见 `agents/INTEGRATION.md`）；设计里 4 个 ds-bot 补丁实际都不需要；演示用 mock 模型，未接真实模型 |
| 摄入、推送、调度、飞书/CalDAV | ⬜ | P2+ |
| 真 fork（Claude/Codex） | ⬜ | 先降级（快照/摘要）；见 `docs/backend/acp-fork-ask.md` |
| 子智能体树渲染 | ✅ | 工具行下可折叠分组，运行中展开；不让子智能体结束根回合 |

### 3.2 前端
| 项 | 状态 | 说明 |
|---|---|---|
| 首页（块结构文档 `system/home`，手机 `system/home.mobile`） | ✅ | 只读；设置里「首页」入口让 Agent 定制 |
| 文档系统（分片日记、嵌套、`system/nav`、全部文件） | ✅ | |
| 待办/日程 Markdown 化 | ✅ | |
| 预设包（4 套）、`AGENTS.md` 常驻指南、`customize-docs`/`docs-structure`/`restore-pack` skill | ✅ | |
| 对话页（事件模型、输入框、斜杠/@/语音、内置 Agent 选模型） | ✅ | 演示模式；实时模式只接了读和发 |
| 实时模式（设置 › 服务器/设备、SSE、文档写透、冲突弹窗、重试） | ✅ | 集成测试 17 项（真实内嵌库中枢）；默认演示模式不变 |
| 审批/提问 dock 在实时模式 | ✅ | 幂等键、结果未知须换新键、快照未知类型降级为通用卡；真实中枢目视未做 |
| 附件 | 🟡 | 实时模式下禁用并说明原因；等对象存储接口 |

### 3.3 待办清单（按优先级）
1. **接线**：设备重连后触发 `digest_pull`（G2 已实现但无触发点，G3 设备端已能响应）；把 `anywhere-bridge` 接到真实中枢的 `/api/v1/mcp`、`/chief/board`、`/chief/events`（G4 用假中枢测过）；用真实 MCP 客户端连一次。
2. **端到端冒烟**：设备节点（假 CLI）＋中枢＋前端；必须真实触发一次 `system/nav` 审批弹窗（目前仅代码审阅）。
3. （已完成）子智能体分组渲染。
4. 桌面：令牌存系统钥匙串（`window.aaSecrets` 接口已留）。
5. `packages/docs` 补 `review-week`/`review-month` 类型与 `W_SHARD_PATH` 警告通道；`fts_tokens` 回填脚本。
6. P2：总管桥接与摘要簿；真实 Claude/Codex 会话烟测（隔离 HOME）；真 Postgres16＋pgvector 复跑迁移。

## 4. 最近变更（新的写在最上面；每次提交加一行）

| 日期 | 提交 | 摘要 |
|---|---|---|
| 2026-11-20 | （本次） | G3 设备节点：真实 codex 协议校正、Claude 一致性测试包、设备端 ask/transcript/digest_pull；G4 `agents/` anywhere-bridge 插件与 INTEGRATION.md；node 48、agents 21 测试；NOTICE 登记 codex 夹具 |
| 2026-11-20 | 15a327b | 中枢 G2：摘要簿、总管 MCP 工具与账本/看板/唤醒事件、agent 令牌作用域、维护清理（answer_ledger 等）、答案大小常量；protocol 158、core 150 |
| 2026-11-20 | 158b994 | 前端 G1：实时模式解禁审批/提问（幂等键、结果未知、迟到连接快照卡）、子智能体可折叠分组渲染；web 脚本基线 live-api 51、live-integration 22 |
| 2026-11-19 | 6d22352 | 新增本交接/进度文档与提交前检查（`scripts/check-handoff.mjs`、`scripts/install-hooks.sh`，仅写本仓库 `.git/hooks`）；公开前清理：文档里的个人路径换成占位符（`<REPO>`、`<SPIKE_DIR>`、`<SPIKE_NODE24_BIN>`、`<REFERENCE_REPOS>`、`<HOME>`）；`.claude/`、`.env*` 加入 `.gitignore` 并停止跟踪 `.claude/launch.json`；首次推送到远程 |
| 2026-11-19 | b58ce89 | 前端第二轮：冲突弹窗、30s 退避＋立即重试、实时模式禁附件、TokenStore；修「横幅查看」按钮 |
| 2026-11-19 | 03931af | 中枢：多段文档路径、答案接口、快照带待处理请求 |
| 2026-11-19 | 87a05a2 | 前端实时模式（设置、SSE、文档写透） |
| 2026-11-19 | 1f72802 | F2：核心目录内容可写、`doc_written`、令牌 scope、`_module.md` 校验、分词 |
| 2026-11-19 | fe4bc0b | 文档写入管线 |
| 2026-11-19 | 6adbf70 | 设备节点、桌面 IPC、协议 StreamMsg/redact 防环 |
| 2026-11-19 | 0a470d5 / 07c964f / bacbc19 | 文档包、中枢主体、协议包 |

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
cd web && for s in workbench-doc md-roundtrip check-guides check-presets nav-doc live-api; do node scripts/$s.mjs | tail -1; done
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

- Claude 适配器没有真实程序可测（本机没装 claude），一致性测试包标了 UNVERIFIED-AGAINST-REAL-CLI；Codex 已对照真实协议类型，但**没有跑过需要登录的真实回合**（审批真实载荷、fork 的模型回合仍未验证）。
- `agents/` 没有 workspace 入口（根 `package.json` 的 workspaces 不含 `agents`，需要时追加）；未用真实模型和真实 MCP 客户端联调。
- 中枢只在内嵌 Postgres 16 上测过；pgvector 路径（`AA_PGVECTOR=1`）未验证；生产需官方 pgvector 镜像。
- 单实例：事件扇出和 `/chief/events` 的 ring 都在进程内存里；重启后 `Last-Event-ID` 会收到 gap；多实例未做。
- 总管工具：`pullFromDevice` 无自动触发点；`agent_stop`/`session_archive` 只允许停归档 chief 发起的会话（用户会话需确认卡，前端未做）；LLM 摘要器未做；默认设备权限档 `AA_CHIEF_DEFAULT_TIER=act` 偏宽松，待你定。
- Windows/Linux 未测；nodejieba 原生构建仅验证 macOS arm64（缺失时回退子串匹配）。
- 前端冲突对话框、连接徽标、审批弹窗、子智能体分组未在浏览器里连真实中枢目视验证。
- 提问回答在实时模式发「选项 id」，适配器是否按 id 处理未核对（协议里 `answers` 只是字符串映射）。
- 桌面冒烟前必须关掉已运行的桌面应用（单实例锁会让测试实例立即退出）。
- DSH 宿主在 Electron 44 下的完整 API 流程、打包后的 asar/签名路径未验证。
- Electron 钥匙串（`window.aaSecrets`）未实现；目前令牌存 `localStorage`。
- `npm audit`：nodejieba 的传递依赖（tar）有已知漏洞，只影响安装期；`ws` 告警在引入前已存在。

## 9. 给接手者的第一小时

1. 读本文件 → `docs/backend/architecture.md`（决策）→ `docs/backend/dev-standards.md`（规范）→ `docs/backend/phase1-plan.md`。
2. 跑 §6 的验证，确认基线数字一致。
3. 从 §3.3 的第 1 项开始。每做完一个单元：更新本文件、跑验证、提交。
