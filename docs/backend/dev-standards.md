# 后端开发规范（所有子智能体必读）

适用：`platform/` 下一切后端、协议、设备节点、桌面壳相关代码。违反任何一条的交付视为未完成。
上位文档：`architecture.md`（已定决策）、`data-locations.md`、`super-agent-tools.md`、`fluidity-a-oar-aa.md`、`desktop-shell-eval.md`（含 §8 spike 结果）。

## 0. 工作方式
1. **先复用，后自写**：先看 `reuse-audit.md` 的复用地图和参考仓库（`data/research/{DS-Bot,deepseek-harness,Agents-Anywhere,oar}`，只读）；没有再联网找开源项目；最后才自己写。交付里必须写清每个模块的来源（fork/依赖/引入/参考/自写）。
2. **先读再写**：动手前读完与你任务相关的设计文档和现有代码，不凭印象写接口。
3. **小步提交到磁盘**：边做边保存。每完成一个可运行的单元就跑它的检查；不要攒一个大改动。
4. **范围纪律**：只改任务划给你的目录/文件。他人拥有的文件：重新读取后再做最小的追加修改，并在报告里点名。
5. **诚实汇报**：报告分「已验证（附命令和输出）」「未验证」「偏离设计之处」。没跑过的不写成通过；遇到阻塞写明原因，不硬绕、不悄悄降级。
6. **不要自行扩大决策**：设计文档没定的事（见各文档「未决」），不要自己拍板，列在报告的「需要决策」里。

## 1. 仓库与技术栈（已定）
- 后端用 **TypeScript**（Node ≥ 24.9，与 DSH 一致），Fastify + Zod，Postgres 16 + pgvector。包管理 **npm workspaces**（不引入 pnpm）。
- 目录（`platform/` 下新增）：
  - `packages/protocol`：`@anywhereai/protocol`，所有线上类型（Zod schema 即类型来源）、错误码、版本握手；**前后端和设备节点共用**。
  - `packages/docs`：`@anywhereai/docs`，文档解析/校验/补丁（把现有前端纯函数 `lib/workbenchDoc.ts`、`navDoc.ts`、`mdTodos.ts`、`mdEvents.ts`、`shard.ts`、`guides.ts` 迁入，行为保持一致，前端改为依赖它）。
  - `server/core`：中枢服务。
  - `node/`：设备节点（Electron 主进程里运行的模块 + 可独立运行的 CLI）。
  - `desktop/`：已有 Electron 壳（Electron 44.7.0 已钉死）。
  - `web/`、`mobile/`：已有。
- **Node 版本**：根 `.nvmrc`/`engines` 写 `>=24.9`。本机系统 Node 是 22；开发和测试用独立 Node 24：`/Users/alice/data/AnywhereAI/data/spike/dsh-host/node24/node_modules/.bin/node`（v24.22.3，用法：把该目录加到 PATH 前面，如 `PATH=<dir>:$PATH`），不要改系统 Node。本机**没有 Docker 和 Postgres**：数据库测试用 `embedded-postgres`（MIT）或 PGlite（Apache-2.0），由任务 B 评估选择，不要要求用户安装系统软件。
- 依赖**钉死版本**：`@deepseek-ai/dsh` = `0.2.2-rc.1`，Electron = `44.7.0`，OAR 锁具体版本。lockfile 提交（与 Agents-Anywhere 的「lockfile 不提交」不同，我们要可复现构建）。

## 2. 协议与数据（决策已定，不得改）
- 设备 ↔ 中枢：**每台设备一条 WebSocket，同一连接上双向 RPC + 事件**，设备令牌鉴权；不用 DS-Bot link/Noise。配对：已登录设备或 Web 管理页生成一次性配对码，新设备凭码换设备令牌。
- 会话/时间线：**追加式事件 + 单调 `seq` 游标**；快照带 `asOfSeq` 水位；`/events?after=seq:N` 补发；历史分页不推进实时游标；慢消费者被断开后必须能按 seq 补发（**不得照抄 opencode 的“会丢事件”的全局 SSE**）。参考 Agents-Anywhere `contracts/protocol/1.1`（Apache-2.0，引入 schema）、`docs/api/realtime.md`、`docs/session-cache.md`，在 TS 里重写。
- 事件模型以 OAR 记录流为准（信封 `sessionId + agentPath[] + seq + receivedAt`）并映射到前端 `AgentEvent`；**必须补的 P0 缺口**：子智能体树（`agentPath`、`session_linked`、`task_*`，不得丢弃）、`app_request` 的真实选项与 question 分支、`seq` 随事件透传。
- **core 是任务/提案/文档/会话的唯一事实来源**；ds-bot 的 `state.json` 任务板只读镜像，禁止双写。
- 文档库：Markdown + frontmatter，**修订 + 变更集 + 五层校验**；一切写入（界面、Agent、同步、摄入）只走一条 `commit()`；校验错误一律结构化 `{code, line, expected, fix}`；Agent 写入需先读 `AGENTS.md` 链（`E_GUIDE_UNREAD`）。
- 总管：服务器上的 dsh + ds-bot（Chief），工具以 **MCP** 暴露、由 core 实现；对 ds-bot 本体只允许 4 个加法补丁，并逐条记在 `docs/upstream-patches.md`。Agent 间提问走降级阶梯（见 `acp-fork-ask.md`），`mode:'fork'` 不支持时报 `E_FORK_UNSUPPORTED`，不得悄悄降级。
- 设备节点**不接受 Hub 下发任意启动命令**；只执行 `node.hello` 里声明过的工具。

## 3. 通用性与数据位置（硬性）
- 代码、测试夹具、预设包、文档示例中**不得出现个人路径、用户名、域名、密钥、真实联系人**。路径一律来自 `data-locations.md` 的解析顺序（参数 > 环境变量 `AA_HOME/AA_VAULT/AA_WORKSPACE/AA_SHELL_DATA` > `locations.json` > 默认值）。
- 位置校验必须拒绝：磁盘根、嵌套、程序目录内、非空非本应用目录，以及 `~/.dsh`、`~/.claude`、`~/.codex`。
- 开发、测试、spike **只用隔离目录**（如 `data/spike/*`、`os.tmpdir()`），**绝不读写用户真实的 `~/.dsh`、`~/.claude`、`~/.codex`、`~/.anywhereai`**；对话类测试只用 mock 模型，不用真实密钥，不打印、不存储密钥。
- 配置与密钥只通过环境变量/密钥库读取；`.env` 不入库；日志不得含令牌、cookie、Authorization。
- 面向开源：依赖只用 Apache-2.0/MIT；**AGPL/BSL/SUSTAINABLE-USE 项目只读不拷**；引入他人代码必须保留 LICENSE/NOTICE、文件头标注来源与修改，并更新根 `NOTICE`。
- 中英文：对用户可见的文案、错误提示走 i18n（沿用前端 zh/en 键结构）；错误码本身是稳定英文常量。

## 4. 质量门槛（每个交付都要满足）
1. **类型**：`strict`，无 `any` 泄漏到公共接口；线上数据入口一律 Zod 校验。
2. **测试**：每个包有单测；协议/文档包要有「往返无损 + 错误码」自检（沿用 `web/scripts/*.mjs` 风格）；会话库要有 seq/快照/补发/慢消费者的集成测试；设备节点用 **OAR 的 testing 运行时（脚本化，无需二进制/登录）** 做回放测试。
3. **前端不回退**：改动共享包后，`cd platform/web && npx tsc -p . --noEmit`、`npm run check:i18n`、`scripts/{workbench-doc,md-roundtrip,check-guides,check-presets,nav-doc}.mjs`、`npm run build` 必须全部仍通过；桌面 `node scripts/smoke.mjs` 15/15。
4. **安全基线**：设备令牌哈希存储、可吊销；所有 REST/WS 入口鉴权 + 限速；输入大小上限；路径参数防穿越；文件写入用「临时文件 + 原子改名」；SQL 只用参数化；不 eval、不执行 Hub 下发的命令。
5. **可观测**：结构化日志（pino），请求/设备/会话 id 贯穿；健康检查 `/healthz`；关键指标（在线设备数、事件积压、慢消费者数）可读。
6. **性能底线**：流式事件按 33ms 同项合并再推客户端；单客户端积压超限断开并要求按 seq 补发；历史分页；服务端写缓冲不得出现「已发布未落库」窗口丢数据（落库成功再确认，或明确幂等重放）。
7. **失败要明确**：模型/设备/运行时故障保留原始事件待重试，不伪造成功；有副作用的调用断线后标「待核对」，不自动重试。

## 5. 复用要点（别重复造轮子）
| 需要 | 用什么 |
|---|---|
| 驱动 Claude Code/Codex/DSH 等 | OAR（npm 依赖）；探测安装/登录/模型/用量 |
| 发现设备上 CLI 自己开的会话 | claude-code-viewer 的 jsonl 解析与 schema（MIT）；Codex `thread/list`；OAR **不**提供此能力 |
| fork/ask 旁路 | DSH session fork API；DS-Bot `/side` 快照机制；Claude `--fork-session`/claude-agent-acp、Codex `thread/fork`（均未实测，先做降级阶梯） |
| 本机 DSH + ds-bot | 固定版本**子进程**，`fork(host.mjs, --no-open --port 0)`，`ready` 消息取 URL，换 cookie，`POST /api/bot`、`GET /api/bot/feed`（见 `desktop-shell-eval.md` §8）；不要调 `phone-*`/`folder-pick` |
| 首次启动选位置/搬迁 | DS-Bot `first-run.mjs`、`move-data.mjs` 思路 |
| 推送 | web-push（npm），可选 ntfy |
| 中文检索 | nodejieba 应用层分词 + tsvector（不装 pg_jieba） |
| Markdown 解析 | remark/unified + yaml + zod |

## 6. 汇报模板（每个子智能体交付时）
1. 做了什么（文件清单，标来源：fork/依赖/引入/参考/自写）
2. 已验证：命令 + 实际输出摘要
3. 未验证 / 已知缺陷
4. 偏离设计之处及原因
5. 需要决策的问题
6. 对他人文件的改动
7. 下一步建议
