# `qa/agents-node-workbench` 跨组遗留问题与未验证项清单

> **范围与基线**：本文档沉淀 `qa/agents-node-workbench` 两轮全链路对抗性 QA 与真机实测（离线对抗性加固 `fe6a3da` + 真模型/真 CLI/真机 Linux SSH 加固 `46c74fa`）期间发现的**跨边界遗留问题**与**受本机/第三方环境限制未验证项**。所有文件与行号均已在提交 `46c74fa` 上逐条核对。
>
> **维护约定**：后续相关负责组修复任一条目后，请同步更新本文档及 [`AGENTS.md`](../AGENTS.md) §8。

---

## 1. 需跨组修复的遗留问题

本节列出在 QA 过程中定位清晰、但根因位于当轮修改边界之外（或涉及跨包/文档契约对齐）的问题，按影响面与归属目录整理，便于对应团队直接认领。

### 1.1 总览表

| 编号 | 类别 | 归属目录 / 建议负责组 | 精确位置（基线 `46c74fa`） | 简要问题 |
|---|---|---|---|---|
| **KI-01** | Core / Fork 正确性 | `server/core/src/store/`（Core Store 组） | `server/core/src/store/sessions.ts:631-652`（重点 `L643-652`） | `copyForkTimeline` 在 `upToAt` 恰落在第 1 轮 `turn_ended` 时误把已完成的第 2 轮并入 fork；直接传入 `upToAt === undefined` 时也未裁剪未关闭的运行中回合 |
| **KI-02** | DSH 运行时配置 | `agents/runtime/`（Chief / Agents 组） | `agents/runtime/ordinary-host.mjs:56,84` | `AA_VAULT` 未经 `realpath` 规范化直接传入 `additionalWritableRoots` 导致 macOS 软链目录写入被拒；且 `danger-full-access` 缺配对的 `user-approval`/`permission.defaultPreset` 导致权限预设服务启动失效 |
| **KI-03** | Web API 重试契约 | `web/src/lib/api/` & `web/scripts/`（Web Live API 组） | `web/src/lib/api/answers.ts:8,43,53`、`web/src/lib/api/client.ts:43-48,114-117`、`web/scripts/live-api.mjs:330-338`（`L337`） | `submitAnswer` 启用 `idempotentRetry: 'safe_status_only'` 导致 `503 E_DEVICE_OFFLINE` 自动重试 2 次（共 3 次 POST），破坏 `live-api.mjs:337` 断言及注释契约；且 `client.ts:117` 对所有 `502` 无差别重试，未排除 `E_OUTCOME_UNKNOWN`（HTTP `502`，协议规定禁止自动重试） |
| **KI-04** | 架构文档漂移 | `docs/guide/`（Docs / Platform 组） | `docs/guide/agents-and-devices.md:39`（对照 `node/src/leases.ts:1-9,32-37`、`server/core/src/store/leases.ts:19-34`） | 文档仍描述「目录级单写者租约（Single-Writer Leases）」，与提交 `77ad17b` 已落地的 V2 每会话多写者授权（per-session multi-writer grants）实现不一致 |
| **KI-05** | Web MCP 弹窗交互 | `web/src/components/mcp/` & `web/src/pages/settings/`（Web MCP UI 组） | `web/src/pages/settings/McpServers.tsx:100-105,314-325`、`web/src/components/mcp/McpAddModal.tsx:75-101` | 从热门目录点击需填凭证/变量/环境变量的预设时，仅打开空白 `McpAddModal` 而未预选中该预设（缺少 `initialPreset` prop） |
| **KI-06** | DSH 适配器测试边界 | `agents/runtime/` & `agents/test/`（Chief / Agents 组） | `agents/runtime/adapter.mjs:8,278,290-297,555-556,611`、`agents/runtime/projector.mjs:12-23,274,332`、`agents/runtime/subagent-mapping.mjs:1-59`、`agents/runtime/host-commands.mjs:7-17` | DSH 权限预设与子智能体树投影实际位于 `agents/runtime/`（而非 `node/src/dsh/`），不在 `node/` QA 边界内，需在 `agents/test/` 补齐专项对抗性回归 |
| **KI-07** | Node 测试类型错误 | `node/test/`（Node 组） | `node/test/agent-auth-recheck.test.ts:104,189,269`、`node/test/link-resilience.test.ts:40`、`node/test/session-reconcile.test.ts:88` | `@anywhereai/node` 历史遗留 5 处 `tsc --noEmit` 错误，阻断 `npm run typecheck -w @anywhereai/node` 全绿 |
| **KI-08** | 高负载时序测试抖动 | `node/test/` & `server/core/test/`（Node / Core 组） | `node/test/commands-and-modes.test.ts:477`、`node/test/agent-auth-recheck.test.ts:132-137`、`node/test/terminal.test.ts:26-28`、`server/core/test/answers.test.ts:418,428-430`、`server/core/test/shared-workspace.test.ts:28-29` | 5 处历史测试存在固定 `setTimeout` 或跨异步管线未等待即断言，在并发高 CPU 负载下偶发抖动（单跑均稳定通过） |

---

### 1.2 问题明细

#### KI-01：`SessionStore.copyForkTimeline` 边界截断多拷贝下一完整回合且未在 Store 层防御运行中回合
- **归属目录 / 建议负责组**：`server/core/src/store/`（Core Store 组）
- **精确文件与行号**：`server/core/src/store/sessions.ts:631-652`（核心逻辑 `L643-652`，尤其是 `L649`）；关联调用方 `server/core/src/hub/hub.ts:2683-2706,2755`
- **现象与复现条件**：
  1. 当源会话已有第 1、第 2 两个已完成根回合，且调用 `copyForkTimeline(sourceId, targetId, upToAt)` 时 `upToAt` 恰好等于第 1 回合 `turn_ended.received_at`，复制后的 fork 时间线会把第 2 回合的所有事件全部拷贝进去，而不是在第 1 回合末尾截断。
  2. 当非 HTTP 路径直接调用 `copyForkTimeline(sourceId, targetId)`（`upToAt === undefined`）且源会话正处于运行中回合时，未关闭的进行中回合事件会被直接复制进目标会话（目前仅 `hub.ts:2696-2706` 在 `forkSession` 中为 HTTP 调用方做了 `effectiveCopyUpToAt` 保护）。
- **根因分析**：
  - `sessions.ts:645-651` 计算 `cut = all.filter((r) => r.received_at <= upToAt)` 并取末尾元素 `last = cut.at(-1)` 后，`L649` 未判断 `last` 本身是否已是根 `turn_ended`（也未追踪截至 `last` 是否仍存在未闭合的根 `turn_started`），直接向后查找 `r.seq > last.seq && r.kind === 'turn_ended' && r.agent_path.length === 0`，因而越界吞入下一已完成回合。
  - `L643-644` 在 `upToAt === undefined` 时直接令 `rows = all`，未在 Store 层截断未闭合根回合。
- **建议修复方向**：
  - 遍历 `cut` 维护根回合开合状态（`turn_started` 置开、根 `turn_ended` 置合）；仅当 `cut` 结束时仍处于未闭合根回合内，才向后延伸到该回合对应的首个根 `turn_ended`；若 `cut` 末尾已闭合（如 `last` 即根 `turn_ended` 或无未闭合回合），直接保留 `cut`。
  - 当 `upToAt === undefined` 且 `all` 末尾存在未闭合根回合时，在 `copyForkTimeline` 内部同样截断至最后一个已完成根 `turn_ended`（若无则截断至该未闭合 `turn_started` 之前），并在 `server/core/test/fork.test.ts` 补齐单元测试。

#### KI-02：`agents/runtime/ordinary-host.mjs` 沙箱软链目录未规范化且权限预设组合失配
- **归属目录 / 建议负责组**：`agents/runtime/`（Chief / Agents 组）
- **精确文件与行号**：`agents/runtime/ordinary-host.mjs:56,84`
- **现象与复现条件**：
  1. **软链目录被 DSH 沙箱拒绝**：在 macOS 等存在软链父目录的环境（如 `AA_VAULT` 位于 `/tmp/...`，实际解析路径为 `/private/tmp/...`）启动普通 DSH 会话后，Agent 执行写文件操作时被 DSH 沙箱以 `Invalid additional writable directory (symlinked path)` 拒绝。
  2. **权限预设服务启动失败、模式退化**：启动 `ordinary-host.mjs` 时，`@deepseek-ai/dsh-permission-presets`（`PermissionPresetService`）在启动期报错激活失败（`composed sandbox and approval defaults match no preset`），导致 `GET /commands` 仅返回 `default` 与 `plan` 两个降级模式，丢失 `read-only` / `workspace-write` / `danger-full-access` 原生权限预设列表。
- **根因分析**：
  - `L56` 直接构造 `vault = process.env.AA_VAULT || join(process.env.AA_HOME || process.env.DSH_HOME, 'vault')` 未对存在的目录调用 `realpathSync`（或在父目录上规范化），并在 `L84` 原始写入 `additionalWritableRoots: [vault]`。
  - `L84` 在补丁配置中仅设置 `sandbox-policy: { mode: 'danger-full-access', ... }`，未同时配置与之匹配的 `user-approval` 策略或 `permission.defaultPreset`，使组合出的默认沙箱与审批策略无法命中任何已注册的 DSH 权限预设。
- **建议修复方向**：
  - 对 `vault`（以及 `workspaceRoot`）在写入 patch 文件前做存在性/父目录 `realpathSync` 规范化，消除 macOS `/tmp`、`/var` 等软链路径差异。
  - 在 `ordinary-host.mjs` 的 patch 配置中与 `@deepseek-ai/dsh-permission-presets` 对齐默认组合（补齐匹配的 `user-approval` 策略或显式配置 `permission.defaultPreset`），并验证启动后 `PermissionPresetService` 正常激活且 `GET /commands` 返回完整权限模式集。

#### KI-03：`submitAnswer` 重试策略与 `HubClient` 安全状态集合违背 `live-api` 契约及 `E_OUTCOME_UNKNOWN` 禁重试原则
- **归属目录 / 建议负责组**：`web/src/lib/api/` & `web/scripts/`（Web Live API 组）
- **精确文件与行号**：
  - `web/src/lib/api/answers.ts:8,43,53`
  - `web/src/lib/api/client.ts:43-48,114-117`
  - `web/scripts/live-api.mjs:330-338`（失败点 `L337`）
  - 协议状态码定义参考：`packages/protocol/src/errors.ts:56`（`E_OUTCOME_UNKNOWN: spec(502, false, ...)`）
- **现象与复现条件**：
  - 运行 `cd web && node scripts/live-api.mjs` 在 `L337` 稳定失败：`AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 3 !== 1`（用例 `"answers: a network retry of the SAME click reuses the key (429 => one retry, same key); other errors are NOT auto-retried"`）。
  - 同样在 `502 E_OUTCOME_UNKNOWN` 场景下，客户端也会使用相同 `idempotencyKey` 自动重试两次。
- **根因分析**：
  - 提交 `b25ac21` 为提升弱网韧性，在 `answers.ts:53` 为 `POST /api/v1/sessions/:id/answers` 传入了 `{ idempotentRetry: 'safe_status_only', retries: 2 }`；而 `client.ts:117` 定义的 `idempotentWrite` 重试条件为 `res.status === 502 || res.status === 503 || res.status === 504 || errCode === 'E_DEVICE_OFFLINE'`。
  - 一方面，这与 `answers.ts:8,43` 顶部注释及 `live-api.mjs:337` 的既有契约（「仅 429 用同键自动重试一次，其余错误立即抛出」）直接冲突，导致 `503 E_DEVICE_OFFLINE` 被静默重试 2 次（共 3 次 POST）。
  - 另一方面，Core 协议将 `E_OUTCOME_UNKNOWN` 映射为 HTTP `502` 且显式标记 `retryable: false`（`packages/protocol/src/errors.ts:56`）；`client.ts:117` 仅按 `res.status === 502` 放行重试且未排除 `errCode === 'E_OUTCOME_UNKNOWN'`，会违背「`E_OUTCOME_UNKNOWN` 必须先核对、绝不自动重试」的核心幂等规则。
- **建议修复方向**：
  - 首先在 `web/src/lib/api/client.ts:117` 显式排除 `errCode === 'E_OUTCOME_UNKNOWN'`（以及任何不应自动重试的协议业务错误码，仅对无协议错误体的纯网关 `502/503/504` 或明确可安全重试的错误码放行）。
  - 其次统一产品与契约决策：若确认 `POST /answers` 仅允许 `429` 自动重试，则移除 `answers.ts:53` 的 `idempotentRetry`；若确需在设备短时断连宽限期内对 `E_DEVICE_OFFLINE` 自动重试，则须收紧 `safe_status_only` 语义（绝不重试 `E_OUTCOME_UNKNOWN`），并同步更新 `answers.ts` 注释与 `web/scripts/live-api.mjs:330-338` 断言。

#### KI-04：`docs/guide/agents-and-devices.md` 仍记录旧版单写者租约，与 V2 多写者授权实现漂移
- **归属目录 / 建议负责组**：`docs/guide/`（Docs / Platform 组）
- **精确文件与行号**：`docs/guide/agents-and-devices.md:39`；实际代码实现位于 `node/src/leases.ts:1-9,32-37`、`server/core/src/store/leases.ts:19-34`（由提交 `77ad17b` 引入，并由 `server/core/test/shared-workspace.test.ts:14-35` 与 `node/test/leases-queue.test.ts` 强制验证）
- **现象与复现条件**：
  - `docs/guide/agents-and-devices.md:39` 写明 *"1. Directory-Level Single-Writer Leases: Only one active session may hold a write lease on a given (device, working directory) at a time; other sessions on that directory safely run read-only until the lease is released."*。
  - 而当前真实实现已允许同一 `(device, cwd)` 下多个 Agent/会话同时持有独立的写授权（V2 `grants` 列表），且自动兼容迁移 V1 独占租约文件；QA 人员或外部开发者对照该文档排查时会误判多会话同目录可写为缺陷。
- **根因分析**：
  - 提交 `77ad17b` 将 `LeaseStore` 与 Hub `leases` 表升级为每会话独立工作区授权（per-session workspace access grants），但未同步更新对外指南 `docs/guide/agents-and-devices.md:39`。
- **建议修复方向**：
  - 更新 `docs/guide/agents-and-devices.md:39` 为当前 V2 语义（每会话独立工作区访问授权、支持多会话/多 Agent 共享工作目录并按会话隔离释放与路径规范化，兼容旧版单写者租约迁移）。

#### KI-05：设置页 MCP 热门目录快捷连接未向 `McpAddModal` 传递 `initialPreset`
- **归属目录 / 建议负责组**：`web/src/components/mcp/` & `web/src/pages/settings/`（Web MCP UI 组）
- **精确文件与行号**：`web/src/pages/settings/McpServers.tsx:100-105,314-325`、`web/src/components/mcp/McpAddModal.tsx:75-101`
- **现象与复现条件**：
  - 在「设置 › MCP 服务器」页点击任意需要填写变量、Bearer/API Key、请求头或环境变量的热门目录预设的「连接」按钮（触发 `handleQuickConnect`），`McpServers.tsx:102-105` 仅执行 `setAddOpen(true)`。
  - 弹出的 `McpAddModal` 停留在通用目录首页，用户必须再次搜索并点选同一个预设才能填写凭证，造成重复操作。
- **根因分析**：
  - `McpAddModal`（`McpAddModal.tsx:75-101`）未暴露 `initialPreset?: McpCatalogPreset | null` prop，且 `McpServers.tsx:314-325` 未保存或传递被点击的 `preset`。
- **建议修复方向**：
  - 为 `McpAddModal` 增加可选 `initialPreset?: McpCatalogPreset | null` prop（弹窗打开时若传入 `initialPreset`，直接进入该预设的凭证/变量填写态并在关闭时重置），并在 `McpServers.tsx` 的 `handleQuickConnect` 中记录并透传该预设。

#### KI-06：DSH 权限预设与子智能体树投影位于 `agents/runtime/`，需在 `agents/` 侧补齐专项对抗性覆盖
- **归属目录 / 建议负责组**：`agents/runtime/` & `agents/test/`（Chief / Agents 组）
- **精确文件与行号**：
  - `agents/runtime/adapter.mjs:8,278,290-297,555-556,611`（DSH IPC 适配器、子智能体事件路由与权限模式透传）
  - `agents/runtime/projector.mjs:12-23,274,332`（`permission/preset`/`sandbox/mode`/`approval/*`/`subagent/*` 事件投影）
  - `agents/runtime/subagent-mapping.mjs:1-59`（纯函数后代列表映射、续聊请求构造与错误码归一化）
  - `agents/runtime/host-commands.mjs:7-17`（DSH 权限预设描述、命令/模式解析与切换）
  - 对照：`node/src/dsh/host.ts` 仅负责 DSH 子进程宿主监督、Cookie 交换、HTTP API 与 SSE Feed 封装。
- **现象与复现条件**：
  - 本轮 `adapters-qa` 的可写边界限定在 `node/src/{adapters,dsh,runtime}/**`，未修改 `agents/runtime/**`；尽管在真机实测中已验证了普通 DSH 原生工具/审批/子智能体闭环，并暴露出 KI-02（`ordinary-host.mjs`），但 `agents/runtime/{adapter,projector,subagent-mapping,host-commands}.mjs` 尚未经过同等级的离线对抗性边界测试（如异常子智能体深度/乱序事件、`subagent/end` 缺失或异常 `stopReason`、预设切换失败回滚等）。
- **根因分析**：
  - DSH 宿主进程监督在 `node/src/dsh/`，而 DSH 会话协议投影与权限预设编排在 `agents/runtime/`，跨仓目录边界导致单侧 QA 只能覆及宿主传输层。
- **建议修复方向**：
  - 由 `agents/` 负责组结合 KI-02 修复，在 `agents/test/` 为 `adapter.mjs`、`projector.mjs`、`subagent-mapping.mjs`、`host-commands.mjs` 与 `ordinary-host.mjs` 增补权限预设全量模式切换、乱序/嵌套子智能体生命周期及异常断连回归测试。

#### KI-07：`@anywhereai/node` 历史遗留 5 处测试文件 TypeScript 类型错误
- **归属目录 / 建议负责组**：`node/test/`（Node 组）
- **精确文件与行号**：
  - `node/test/agent-auth-recheck.test.ts:104,189,269` — `TS2571: Object is of type 'unknown'`（`hub.hellos.at(-1)!.node` 未做窄化/类型断言）
  - `node/test/link-resilience.test.ts:40` — `TS2741: Property 'closeSession' is missing in type ... but required in type 'TerminalController'`（`fakeTerminals` 桩对象缺少 `node/src/node.ts:109,162` 新增的 `closeSession(sessionId: string): Promise<void>`）
  - `node/test/session-reconcile.test.ts:88`（语句 `L88-94`）— `TS2352: Conversion of type ... to type 'SessionEventDraft' may be a mistake`（对象字面量缺少联合类型必需的判别字段 `kind` 等即直接 `as SessionEventDraft`）
- **现象与复现条件**：
  - 运行 `npm run typecheck -w @anywhereai/node` 返回退出码 2，报告上述 3 个未改动测试文件中的 5 处错误（本轮新增及修改的 `node/src/**` 与 `node/test/qa-*.test.ts` 均为 0 错）。
- **根因分析**：
  - 早期 `TerminalController` 接口及 `SessionEventDraft` / `FakeHub` 类型演进后，上述 3 个测试文件未同步更新类型标注或 mock 方法。
- **建议修复方向**：
  - 为 `FakeHub.hellos` 补齐 `NodeHello` 精确类型（或在测试中窄化）；为 `link-resilience.test.ts` 的 `fakeTerminals` 补齐 `closeSession: async () => {}`；修正 `session-reconcile.test.ts:88-94` 的事件构造类型签名，使 `npm run typecheck -w @anywhereai/node` 恢复 0 错。

#### KI-08：高并发 CPU 负载下 5 处历史测试存在时序竞争抖动
- **归属目录 / 建议负责组**：`node/test/` & `server/core/test/`（Node / Core 组）
- **精确文件与行号**：
  1. `node/test/commands-and-modes.test.ts:477` — `await new Promise((r) => setTimeout(r, 30))` 固定等待 30 ms 后直接读子进程 stdin 日志（`L478-480`），高负载下可能尚未落盘。
  2. `node/test/agent-auth-recheck.test.ts:132-137` — 轮询周期 60 ms（`L94`），在观测到 `ready` 后立即记录 `callsAfterReady` / `updatesAfterReady` 并等待 200 ms 断言两者完全不变；高负载下若在 `ready` 切换瞬间已有一次在途轮询回调尚未结算，会偶发多计 1 次。
  3. `node/test/terminal.test.ts:26-28` — `L23` 在同一行命令里依次执行 `stty size` 与 `printf 'only-once\n' >> count.txt`，`L26` 仅等到输出含 `'33 90'` 即立刻在 `L28` `readFileSync('count.txt')`，高负载下 `count.txt` 尚未写完导致 `ENOENT` 或内容为空。
  4. `server/core/test/answers.test.ts:418,428-430` — mock handler 在 `L418` 以 `void dev.append(...)` 发射 `app_resolved` 而不等待落库完成，`L428` 紧接着查询 `GET /api/v1/inbox` 并断言条目已消失（`L430`），在并发下存在落库竞态。
  5. `server/core/test/shared-workspace.test.ts:28-29` — `L28` 仅等待设备节点本地 `node.digest.forSession(s.id).length === 1`，随即在 `L29` 查询 Hub Postgres 的 `env.store.eventsAfter(...)`，在并发负载下早于 Node→Hub outbox 异步刷盘完成。
- **现象与复现条件**：
  - 在多套件并行或宿主机高 CPU 负载下偶发失败；单独或串行重跑均 100% 通过。
- **根因分析**：
  - 测试依赖固定短睡眠或只等待上游局部状态，未以最终断言目标（文件落盘、Hub 持久化或状态收敛）作为 `waitFor` 条件。
- **建议修复方向**：
  - 将固定睡眠与跨边界直读全部改为有界 `waitFor` 轮询（等待日志包含目标 JSON、等待 `count.txt` 写入完成、在 `answers.test.ts` 中 `await dev.append` 或轮询 `/api/v1/inbox`、在 `shared-workspace.test.ts` 中等待 `env.store.eventsAfter` 含目标 `text_delta`；在 `agent-auth-recheck.test.ts` 中先等待在途检测排空后再采样基线）。

---

## 2. 受本机/第三方环境限制未验证项

本节诚实记录因第三方私有云协议、远端主机网络隔离、桌面原生二进制壳或外部测试依赖未就绪而**未进行真机/在线闭环验证**的能力，以及当前已经具备的替代验证覆盖。

| 编号 | 未验证范围 | 环境限制原因 | 已有覆盖与边界说明 |
|---|---|---|---|
| **UV-01** | 第三方私有云认证 ACP CLI（`cursor-agent`、`agy`）的真实联网模型回合 | `cursor-agent` 强绑定 Cursor 私有云协议（隔离 `HOME` 下指向 DeepSeek 兼容端点在 `session/new` 返回 `-32603 Internal error`）；`agy` 强绑定桌面端私有登录态（隔离 `HOME` 在 `session/new` 返回 `-32000 Authentication required`，按隔离红线不触碰宿主机用户登录存储） | 已完成本机真机发现（`scanInstalledAcpAgents`）、Core Hub + DeviceNode 注册（`state=ready`/`transport=acp`/`planMode=true`）、`cursor-agent` 只读 `detect()` + ACP `initialize` + `cursor/list_available_models` `catalog()`（40 组模型族与思考档位），以及 `agy` 隔离 `HOME` `detect()` + `listCommands()`（含 `turbo` 等 5 模式）与失败干净收口实测；ACP 完整回合与协议健壮性由离线 `node/test/qa-adapters-acp.test.ts` 与 `node/test/acp-*.test.ts` 覆盖 |
| **UV-02** | 远端 Linux SSH 服务器上 `codex-cli` 的上游联网模型回合 | 实测使用的远端 Linux SSH 主机无法直连外部上游模型服务，真实 prompt 回合在远端模型请求阶段受网络环境阻断 | 已在该远端 Linux SSH 主机完成 14/14 真机实测（`SshRelayManager`、Python3 与纯 POSIX `/bin/sh` 双层远程文件系统、`~/.ssh` 软链逃逸拦截、Git diff、附件暂存、交互式 PTY、外部会话严格手工导入、远端 `codex` `detect()` + 运行时 `catalog()` 及 `stopAll()` 干净终止远端 `codex app-server` 与 ControlMaster）；真实模型（DeepSeek）驱动的 `codex` 多步工具调用与动态 `PATCH` 已在本机完成全链路验证 |
| **UV-03** | Electron 桌面原生壳 IPC（`window.aaBrowser` `WebContentsView`、`window.aaTerminal` 本地 IPC PTY） | 两轮 QA 均在终端与无头 Chromium 环境下执行，未启动完整 Electron 桌面端二进制验证原生窗口与 IPC 通道 | 前端控制面与安全边界（`sanitizeBrowserUrl` 协议与凭据拦截、组件卸载取消防孤儿视图、Web 回退外链、退出态终端 resize 拦截、文件/改动/子智能体工作台状态隔离）已由 `web` 单测 302/302 与无头 Chromium 真实中枢 E2E（`web/scripts/qa-workbench-browser-qa.mjs` 6/6）完整覆盖 |
| **UV-04** | 外部云端 OAuth 生产提供商与 DS-Bot 外部无头浏览器插件 | 按测试隔离规范不接入外部第三方 OAuth 生产环境，且不读写宿主机 `~/.dsh` 或拉起外部 DS-Bot 独立运行环境 | 已通过本地确定性模拟 OAuth 服务器与 `BrowserService` `cookies.json` 桥接完成安全与并发回归（SSRF/DNS rebinding、压缩流中止防崩溃、OAuth 回调 XSS/`nosniff`/`no-referrer`、CRLF 注入、令牌刷新 `grant_version` 竞态、`botId` 路径穿越、Cookie 协议与 SSRF 校验及并发原子落盘），见 `server/core/test/qa-mcp-*.test.ts`、`server/core/test/qa-browser-service.test.ts` 与 `node/test/qa-mcp-stdio.test.ts` |
| **UV-05** | `node/test/dsh-host.test.ts` 中依赖 `AA_DSH_SPIKE` 的条件跳过用例（`L15-16,29`） | 该用例要求环境变量 `AA_DSH_SPIKE` 指向包含固定版本 DSH（`src/host.mjs`）与 `ds-bot/dev/mock-llm.mjs` 的外部 spike 安装目录；未配置时自动跳过（即 `@anywhereai/node` 342P+1S 中的唯一跳过项） | 同文件启动失败错误脱敏用例（`L77-86`）正常执行并通过；DSH 宿主协议解析/断连清理已由离线 `node/test/qa-adapters-dsh.test.ts` 覆盖，真实 `@deepseek-ai/dsh` 原生启动、工具调用、审批拦截、子智能体与命令模式亦已通过本机真模型 DeepSeek 7/7 联网实测验证 |

---

## 3. 建议跟进顺序

1. **优先（影响功能正确性 / 真机体验）**：KI-01（`copyForkTimeline` 边界截断）、KI-02（`ordinary-host.mjs` 软链规范化与权限预设组合）、KI-03（`submitAnswer` 与 `client.ts` 重试策略对齐并严格排除 `E_OUTCOME_UNKNOWN`）。
2. **次优（体验与文档/测试稳定性）**：KI-04（同步 `docs/guide/agents-and-devices.md` V2 多写者授权说明）、KI-05（`McpAddModal` `initialPreset`）、KI-07（清零 `@anywhereai/node` 5 处测试 TS 错误）、KI-08（消除 5 处高负载测试时序抖动）。
3. **专项补测**：KI-06（`agents/runtime/` DSH 投影与权限预设对抗性回归），并在具备对应环境时逐项验证 UV-01 至 UV-05。
