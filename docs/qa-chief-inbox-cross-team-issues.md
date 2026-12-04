# Chief / Project Bot / 收件箱深度 QA：跨团队待修复缺陷与环境受限未验证项

- **记录日期**：2026-12-04
- **基线分支 / 提交**：`qa/chief-inbox` @ `4da387f`
- **适用范围**：本轮对 Chief 编排、Project Bot、旁路 `agent_ask` / `host-side-ask`、收件箱验收闭环、审批交互、提醒/自唤醒/简报与 Web 今日页进行了深度对抗 QA 与 TDD 修复（边界内共修复 37 项缺陷，新增 6 套回归测试 47 项用例，见 `4da387f`）。本文档汇总 QA 过程中发现但位于本轮职责边界外、尚未修改的 **13 项跨团队缺陷**，以及受隔离与测试环境限制未能实测的 **环境受限未验证项**，供各归属模块团队直接排期跟进。

> **严重度约定**：`P1` 表示核心协议契约违背、数据一致性/并发双写缺陷或安全/隔离边界漏口；`P2` 表示错误降级或重试行为失真、交互状态可能卡死或公共封装缺口；`P3` 表示状态传达瑕疵、体验缺口或仅影响测试静态类型检查的基线报错。

---

## 一、跨团队缺陷总览

| 编号 | 严重度 | 归属模块建议 | 代码定位 | 问题一句话摘要 |
|---|---|---|---|---|
| `CT-01` | `P1` | `server/core` Hub / Sessions | `server/core/src/hub/hub.ts:3991-4124` | `Hub.askSession`（REST `/ask`）存在 `readonly_resume` 错路由、归档会话不降级、`ask-fork` 未拒与降级归因误报 4 处缺陷 |
| `CT-02` | `P1` | `node/` 设备节点与适配器 | `node/src/node.ts:4063-4097` | `DeviceNode.ask` 无条件拒绝 `mode === 'readonly_resume'`，忽略适配器声明的 `resumeReadonlyVerified: true` |
| `CT-03` | `P1` | `server/core` HTTP / Proposals | `server/core/src/http/server.ts:1693-1737` | `POST /api/v1/tasks/:id/review` 直接 SQL 标记验收完成，绕过 `completeLinkedTodos` 导致关联待办漏勾 |
| `CT-04` | `P1` | `server/core` Extract / Candidates | `server/core/src/extract/candidates.ts:403-438, 476-673` | `batchDecideCandidates` 缺原子抢占允许并发重复应用；`applyCandidate` 仍将违禁 `detailDoc`（如 `sealed/x`）写入待办行链接 |
| `CT-05` | `P1` | `server/core` Store / Sessions | `server/core/src/store/sessions.ts:715-750` | `SessionStore.inbox()` SQL 遗漏 `AND worker = false`，导致后台 Worker 会话未决请求泄露到收件箱 |
| `CT-06` | `P2` | `server/core` Web Push / Proactivity | `server/core/src/push/service.ts:433-543` | `flushQuietQueue` 忽略单订阅 `quiet_override` 判断 `onEnd='drop'`，且查询缺少 `FOR UPDATE SKIP LOCKED` 并发防重 |
| `CT-07` | `P3` | `node/` 设备节点测试 | `node/test/{agent-auth-recheck,link-resilience,session-reconcile}.test.ts` | `node/` 工作区基线 `npm run typecheck` 预存 5 项测试 TypeScript 类型错误 |
| `CT-08` | `P2` | `web/` API 客户端层 | `web/src/lib/api/answers.ts:53` | `submitAnswer` 启用 `idempotentRetry: 'safe_status_only', retries: 2`，自动重试 `503 E_DEVICE_OFFLINE` 3 次并破坏 `live-api.mjs` 断言 |
| `CT-09` | `P2` | `web/` API 与收件箱审批 | `web/src/lib/api/answers.ts:41,53-54`、`web/src/lib/api/inbox.ts:272-289` | 审批回答链路丢弃 Hub 返回的 `reply: 'native' \| 'message' \| 'failed'`，UI 无法感知附带回复发送失败 |
| `CT-10` | `P2` | `web/` 聊天与决策卡组件 | `web/src/features/chat/decisionCards.tsx:66-83` | `useAnswerLatch` 仅监听 `ui?.busy` 变化复位，若提交异常且 `busy` 保持 `false` 会永久锁死卡片按钮 |
| `CT-11` | `P2` | `web/` API Mapper | `web/src/lib/api/mappers.ts:175-176` | `visibleSession` 仅过滤 `kind !== 'ask-fork'` 遗漏 `worker !== true`（`features/live/` 已局部缓解，权威函数仍待补齐） |
| `CT-12` | `P3` | `web/` Orca Chat 回执组件 | `web/src/features/orca-chat/projectReceipts.tsx:351-352, 386-388` | `agent_ask` 降级至 `snapshot`（`modelAsked: true, degraded: true`）时隐藏 `degradationNotice` 并误显绿色 `'is-ok'` |
| `CT-13` | `P3` | `web/` 今日页部件与 Store | `web/src/widgets/index.tsx:1201-1248`、`web/src/lib/store.tsx:721-788` | `WidgetRunning` 缺少内联停止按钮，且 `stopAgent()`（及 `stopSession`/`stopAll`）缺少在途防重保护 |

---

## 二、后端与设备节点跨团队缺陷（`CT-01` – `CT-07`）

### CT-01：`Hub.askSession`（REST `POST /api/v1/sessions/:id/ask`）四处旁路提问契约缺陷

- **严重度**：`P1`
- **归属模块建议**：`server/core` Hub / Sessions 模块
- **代码定位**：
  - `server/core/src/hub/hub.ts:131-150`（`SessionAskResult` 类型）
  - `server/core/src/hub/hub.ts:3991-4124`（`Hub.askSession`）
  - `server/core/src/http/server.ts:1263-1276`（REST 路由 `POST /api/v1/sessions/:id/ask`）
- **现象与影响**：REST 旁路提问接口与 Chief MCP `agent_ask`（已在 `4da387f` 于 `server/core/src/chief/tools.ts` 修复）出现契约分叉，具体包含四项缺陷：
  1. 请求 `mode: 'readonly_resume'` 时即使能力校验通过，也从未调用设备的 `readonly_resume` 模式，而是静默落入 `snapshot` / `digest`；
  2. 对 `state === 'archived'` 的归档会话以 `mode: 'auto'` 发起提问时，直接抛出 `E_SESSION_NOT_FOUND` 而非平滑降级到 Hub 只读 `digest`；
  3. 允许对内部旁路会话 `kind === 'ask-fork'` 再次发起旁路提问；
  4. 当目标执行器不支持 `snapshot` 且调用方显式传 `mode: 'snapshot'` 时，降级回执被错误归因为 `degradationReason: 'fork_failed'`（「实时旁路调用失败」），而非 `'agent_unsupported'`（「该执行器不支持真旁路问答」）。
- **根因分析**：
  1. `hub.ts:3992-3995` 仅校验 `if (s.worker === true)`，未拒绝 `s.kind === 'ask-fork'`；
  2. `hub.ts:4013-4015` 校验了 `supports.readonly_resume`，但 `hub.ts:4024-4028` 构造 `order` 时仅显式处理 `'auto'`、`'digest'`、`'fork'`，导致 `'readonly_resume'` 落入默认分支 `['snapshot', 'digest']`；且 `SessionAskResult.modeUsed`（`hub.ts:133`）与 `buildDegradation`（`hub.ts:4030`）、`modeUsed` 映射（`hub.ts:4095`）均未包含 `'readonly_resume'`；
  3. `hub.ts:4061-4094` 未对 `s.state === 'archived'` 跳过设备 RPC，设备返回 `E_SESSION_NOT_FOUND` 后，`hub.ts:4117` 的可降级错误白名单仅包含 `E_FORK_UNSUPPORTED` / `E_DEVICE_OFFLINE` / `E_ASK_TIMEOUT` / `E_UNSUPPORTED_METHOD` / `E_NO_ENGINE_REF` / `E_AGENT_UNAVAILABLE`，缺少 `E_SESSION_NOT_FOUND`，直接 `throw mapped`；
  4. `hub.ts:4072-4076` 在调用前判断 `!supports[m]` 且 `mode !== 'auto'` 时，仍向 `tried` 压入 `{ mode: m, code: 'E_FORK_UNSUPPORTED' }`；随后 `buildDegradation('digest')`（`hub.ts:4044-4046`）只要看到 `tried.length > 0` 就直接归因 `'fork_failed'`，混淆了「调用前已知能力不支持」与「实际 RPC 失败」。
- **最小复现路径**：
  1. 注册一个声明 `capabilities: { fork: 'none', ask: ['readonly_resume', 'digest'], resumeReadonlyVerified: true }` 的 mock 设备会话，调用 `POST /api/v1/sessions/:id/ask` 传 `{ question: 'ping', mode: 'readonly_resume' }`，观察设备收到的是 `snapshot` 或直接走 `digest`，从未收到 `mode: 'readonly_resume'`；
  2. 归档一个在线设备的正常会话（`state = 'archived'`），设备侧移除该会话后调用 `POST /api/v1/sessions/:id/ask` 传 `{ question: 'summary', mode: 'auto' }`，接口返回 `E_SESSION_NOT_FOUND` 错误而非 `modeUsed: 'digest'`；
  3. 对 `kind = 'ask-fork'` 会话调用 `POST /api/v1/sessions/:id/ask`，未被 `E_FORBIDDEN` 拦截；
  4. 对仅支持 `digest` 的会话调用 `POST /api/v1/sessions/:id/ask` 传 `{ question: 'q', mode: 'snapshot' }`，返回值 `degradationReason` 为 `'fork_failed'` 而非 `'agent_unsupported'`。
- **修复建议**：参照 `4da387f` 中 `server/core/src/chief/tools.ts`（`agentAsk` / `askDevice`）的已验证模式同步修正 `Hub.askSession`：
  1. 在 `hub.ts:3993` 同步拦截 `s.kind === 'ask-fork'` 并抛出 `ProtocolError('E_FORBIDDEN', ...)`；
  2. 扩展 `SessionAskResult.modeUsed`、`order` 与返回映射支持 `'readonly_resume'`（与 `CT-02` 协同联调）；
  3. 当 `s.state === 'archived'` 且 `mode === 'auto'` 时直接走 `digest`，并在 `hub.ts:4117` 将 `E_SESSION_NOT_FOUND` 纳入可降级错误码；
  4. 区分「前置能力检查不支持」与「设备真实调用失败」（如在 `tried` 记录阶段标记或判断全部条目为前置 `E_FORK_UNSUPPORTED`），前置不支持归因 `'agent_unsupported'`，设备运行时失败保留 `'fork_failed'`；同时在 `auto` 模式用统一 deadline 共享 `timeoutMs` 预算避免超时翻倍。

---

### CT-02：`DeviceNode.ask` 无条件拒绝 `readonly_resume` 模式

- **严重度**：`P1`
- **归属模块建议**：`node/` 设备节点与适配器模块
- **代码定位**：
  - `node/src/node.ts:4063-4097`（`DeviceNode.ask`，关键在 L4066-4079）
  - `node/src/adapters/types.ts:281-294`（`SideAskOptions`）
- **现象与影响**：即使某个设备适配器已在 `capabilities()` 中显式声明 `resumeReadonlyVerified: true` 且 `ask` 包含 `'readonly_resume'`，当 Hub（无论是 Chief MCP `agent_ask` 还是 REST `/ask`）下发 `node.session.ask({ mode: 'readonly_resume', ... })` 时，设备节点也会无条件拒绝并返回 `E_FORK_UNSUPPORTED`，导致 `readonly_resume` 端到端永远无法命中适配器执行。
- **根因分析**：
  - `node/src/node.ts:4066` 仅计算 `can.fork` 与 `can.snapshot`，未检查 `adapter.capabilities().resumeReadonlyVerified === true && adapter.capabilities().ask.includes('readonly_resume')`；
  - `node/src/node.ts:4068` 硬编码 `if (p.mode === 'digest' || p.mode === 'readonly_resume' || ...)` 无条件抛出 `E_FORK_UNSUPPORTED`；
  - `node/src/adapters/types.ts:283` 中 `SideAskOptions['mode']` 仅定义为 `'fork' | 'snapshot'`，`node/src/node.ts:4079` 亦做了同等窄化断言。
- **最小复现路径**：
  1. 在 `DeviceNode` 注册一个 stub `AgentAdapter`，其 `capabilities()` 返回 `{ fork: 'none', ask: ['readonly_resume', 'digest'], resumeReadonlyVerified: true, ... }` 并实现 `askSide`；
  2. 调用 `node.ask({ sessionId, question: 'check', mode: 'readonly_resume', timeoutMs: 5000, maxReplyChars: 500, allowTools: false })`；
  3. 实际直接抛出 `ProtocolError('E_FORK_UNSUPPORTED', "... cannot serve ask mode 'readonly_resume' on this device")`，`adapter.askSide` 未被调用。
- **修复建议**：
  1. 在 `node/src/adapters/types.ts:283` 将 `SideAskOptions['mode']` 扩展为 `'fork' | 'snapshot' | 'readonly_resume'`；
  2. 在 `node/src/node.ts:4066-4089` 为 `can` 补充 `readonly_resume: adapter.askSide !== undefined && adapter.capabilities().resumeReadonlyVerified === true && adapter.capabilities().ask.includes('readonly_resume')`；仅在 `!can.readonly_resume` 时拒绝 `p.mode === 'readonly_resume'`，并在需要 `engineRef` 时校验 `t.meta.engineRef` 后将 `mode: 'readonly_resume'` 透传给 `adapter.askSide`；
  3. 同步更新 `hint` 生成逻辑并补充 `node` 单元测试覆盖 `resumeReadonlyVerified: true/false` 两种场景。

---

### CT-03：`POST /api/v1/tasks/:id/review` 直接 SQL 改状态，绕过 `completeLinkedTodos` 导致关联待办漏勾

- **严重度**：`P1`
- **归属模块建议**：`server/core` HTTP / Proposals & Tasks 模块
- **代码定位**：
  - `server/core/src/http/server.ts:1693-1737`（关键在 L1699-1718）
  - 参照标准实现：`server/core/src/proposals/service.ts:1551`（`completeLinkedTodos`）、`server/core/src/proposals/service.ts:1885-1935`（`decideAcceptance`）
- **现象与影响**：当客户端或旧入口通过 `POST /api/v1/tasks/:id/review` 提交 `{ decision: 'accept' }` 验收一个带有 `linked_todos` 的任务验收卡时，任务状态被置为 `done`、验收卡被置为 `accepted`，但关联到该验收卡的 Vault Markdown 待办行不会被自动勾选完成（仍保持 `- [ ]`），且 `acceptances.completed_todos` 保持为空。此外，该路由未像 `decideAcceptance` 那样在事务内加 `FOR UPDATE` 行锁，存在与 `/api/v1/acceptances/:id/decide` 并发更新竞态。
- **根因分析**：`server/core/src/http/server.ts:1709-1718` 查到 `pendingAcc` 后直接手写 `UPDATE acceptances SET status='accepted' ...`，完全没有调用 `completeLinkedTodos` 写回待办文档和更新 `acceptances.completed_todos`，也没有复用 `decideAcceptance` 的事务抢占逻辑。
- **最小复现路径**：
  1. 在 Vault `inbox/tasks` 中创建一条未完成待办 `- [ ] 整理周报`，并创建一个 `task` 及对应的 `pending` 验收卡（`proposal_id IS NULL`，`linked_todos` 指向该待办）；
  2. 调用 `POST /api/v1/tasks/:id/review`，Body 为 `{ "decision": "accept" }`；
  3. 查询 `inbox/tasks` 文档内容及 `acceptances.completed_todos`，可见待办仍为 `- [ ] 整理周报`，`completed_todos` 为空。
- **修复建议**：在 `POST /api/v1/tasks/:id/review` 命中 `pendingAcc` 时，直接委托统一的 `decideAcceptance` 服务函数（复用事务 `FOR UPDATE` 抢占、`completeLinkedTodos`、`completed_todos` 回写、`taskStore.accept`、`inboxBus` 与 wake 触发），消除两条验收代码路径的行为漂移；并为 `/api/v1/tasks/:id/review` 补充验收联动勾选待办的集成测试。

---

### CT-04：`batchDecideCandidates` 并发双应用竞态 & `applyCandidate` 将违禁 `detailDoc` 写入待办行链接

- **严重度**：`P1`
- **归属模块建议**：`server/core` Extract / Candidates 模块
- **代码定位**：
  - `server/core/src/extract/candidates.ts:476-673`（`batchDecideCandidates`，关键在 L495, L518, L628, L644）
  - `server/core/src/extract/candidates.ts:726-729`（`markCandidate`）
  - `server/core/src/extract/candidates.ts:403-438`（`applyCandidate` 的 `todo` 分支，关键在 L408 与 L437）
  - 参照策略校验：`server/core/src/extract/policy.ts:92-104`（`forbiddenTarget`）
- **现象与影响**：存在两项边界缺陷：
  1. **并发重复应用**：两个并发的 `POST /api/v1/candidates/batch-decide`（或批量与单条审批并发）同时审批同一条 `pending` 候选时，双方都会通过 `row.status !== 'pending'` 检查并分别调用 `applyCandidate` 提交两次文档写入，导致目标文档被重复追加相同的待办行或补丁段落；
  2. **违禁 `detailDoc` 写入待办链接**：当 `todo` 候选携带违禁的 `line.detailDoc`（如 `sealed/secret`、`system/AGENTS.md` 或含 `..` 的路径）时，虽然 `applyCandidate` 不会创建该违禁文档，但仍把违禁路径作为 `detailDoc` 写进了待办行双链/元数据，污染待办文档并留下指向私密/系统分区的非法引用。
- **根因分析**：
  1. `batchDecideCandidates`（L495-644）采用「先普通 `SELECT` 读 `pending` → 外部 `applyCandidate` 提交文档 → 最后执行无条件 `UPDATE candidates SET status=$2 WHERE id=$1`（`markCandidate` L728）」的非原子三步流程，既无行锁/队列串行化，也没有 `WHERE id=$1 AND status='pending'` 原子条件抢占；
  2. `applyCandidate` 在 L408 判断 `if (detailDoc && forbiddenTarget(detailDoc) === undefined)`，当 `detailDoc` 命中 `forbiddenTarget` 时，`detailWritten` 保持为 `false`，代码落入 L437 的 else 分支：`{ ...d.data.line, ...(detailDoc ? { detailDoc } : {}), ...(mergedNotes ? { notes: mergedNotes } : {}) }`，未清空违禁的 `detailDoc` 便传给 `appendTodoLine`。
- **最小复现路径**：
  1. **并发双应用**：构造一条 `pending` 的 `todo` 候选，使用 `Promise.all` 并发发出两次 `POST /api/v1/candidates/batch-decide`（`{ ids: [candId], action: 'approve', rebaseStaleTodos: true }`）；两次均返回 `ok: true, status: 'applied'`，目标待办文档新增两条重复待办；
  2. **违禁 `detailDoc`**：构造一条 `todo` 候选，其 `payload.line.detailDoc = 'sealed/private-note'`，调用 `applyCandidate` 或审批接口后检查目标待办文档，发现待办行内已写入指向 `sealed/private-note` 的详情文档链接。
- **修复建议**：
  1. 为候选决策（单条与批量共享）引入按 `candidateId` 的 `KeyedQueue` 串行化与数据库原子状态抢占（例如先 `UPDATE candidates SET status='applying' WHERE id=$1 AND status='pending' RETURNING *` 或在事务内 `SELECT ... FOR UPDATE` 配合锁保护；若 `applyCandidate` 失败则原子恢复为 `pending`），彻底消除重复提交；
  2. 在 `applyCandidate`（L403-438）及入库校验处检查 `if (detailDoc && forbiddenTarget(detailDoc) !== undefined)`：直接返回 `{ ok: false, code: 'E_CANDIDATE_TARGET', message: forbidden, ... }` 拒绝非法详情文档路径（或至少强制置空 `detailDoc = undefined` 且在入库前拒绝），严禁任何违禁路径进入待办行。

---

### CT-05：`SessionStore.inbox()` SQL 遗漏 `AND worker = false` 过滤

- **严重度**：`P1`
- **归属模块建议**：`server/core` Store / Sessions 模块
- **代码定位**：
  - `server/core/src/store/sessions.ts:715-750`（关键在 L718-720）
  - 对照同文件列表过滤：`server/core/src/store/sessions.ts:392-395`（`list()` 已过滤 `worker = false`）及 `server/core/src/hub/hub.ts:296`（Push 扇出已跳过 `c.meta.worker === true`）
- **现象与影响**：信息源 Bot / 简报 Bot 的窗口独立后台会话（`worker = true`）若因异常或工具拦截产生了未决 `app_request` 并写入 `sessions.pending_requests`，`GET /api/v1/inbox` 会将其暴露给用户端收件箱与未读待答计数，破坏内建 Worker 会话对普通用户完全隐藏的隔离契约。
- **根因分析**：`SessionStore.inbox()` 第 719 行 SQL 为：
  ```sql
  WHERE kind = 'normal' AND state <> 'archived' AND jsonb_array_length(pending_requests) > 0
  ```
  仅排除了非 `'normal'` 会话（如 `ask-fork`）与已归档会话，遗漏了 `AND worker = false`。
- **最小复现路径**：
  1. 创建一个 `kind = 'normal'` 且 `worker = true` 的会话；
  2. 向该会话追加一条未解决的 `app_request` 事件使 `pending_requests` 非空；
  3. 调用 `store.inbox()` 或 `GET /api/v1/inbox`，该 worker 会话的请求出现在返回结果中。
- **修复建议**：在 `server/core/src/store/sessions.ts:719` 的 `WHERE` 条件追加 `AND worker = false`，并在 `server/core/test/` 增加回归测试断言 `worker = true` 会话的未决请求不会被 `SessionStore.inbox()` 返回。

---

### CT-06：`PushService.flushQuietQueue` 忽略单订阅 `quiet_override` 且缺少 `FOR UPDATE SKIP LOCKED` 并发防重

- **严重度**：`P2`
- **归属模块建议**：`server/core` Web Push / Proactivity 模块
- **代码定位**：
  - `server/core/src/push/service.ts:433-543`（`flushQuietQueue`，关键在 L447-453 与 L492-500）
  - 对照同文件有效配置计算：`server/core/src/push/service.ts:553-570`（`evaluateQuiet`）
- **现象与影响**：存在两项缺陷：
  1. **单订阅 `quiet_override` 与 `onEnd='drop'` 不一致**：L492 仅读取全局 `pro.quietHours.enabled && pro.quietHours.start !== pro.quietHours.end` 来决定到期队列是否按 `onEnd === 'drop'` 丢弃，完全忽略了 `sub.quiet_override`。若全局静默未开启（`pro.quietHours.enabled === false`）而某个终端订阅单独开启了 `quiet_override: { enabled: true, quietStart, quietEnd }` 且 `pro.quietHours.onEnd === 'drop'`，静默期结束时本应丢弃的通知会被错误推送出去；反之若全局开启但单订阅关闭静默，也会按全局误判；
  2. **并发 flush 重复推送**：L447-453 以普通 `SELECT` 扫描 `status = 'queued' AND available_at <= $1`，无事务行锁（`FOR UPDATE SKIP LOCKED`）也无原子中间态抢占，当周期调度与手动/事件触发的 `flushQuietQueue` 并发执行时，两个协程会拉取同一批队列行并各自调用 `sendOne`，造成用户收到重复的 Web Push 推送。
- **根因分析**：
  - L492 未复用 `evaluateQuiet`（L560-568）中合并 `sub.quiet_override` 的逻辑；
  - L447-539 将「查询 `queued` → 网络发送 `sendOne` → 更新为 `sent`/`failed`」拆成多条独立无锁语句，在 `await this.sendOne(...)` 期间行状态仍为 `'queued'`。
- **最小复现路径**：
  1. **单订阅覆盖**：设置 `pro.quietHours = { enabled: false, start: '23:00', end: '07:00', onEnd: 'drop', ... }`，为某订阅配置 `quiet_override = { enabled: true, quietStart: '22:00', quietEnd: '08:00' }`，静默期内入队 1 条通知，08:01 调用 `flushQuietQueue`，返回 `sent: 1, dropped: 0`（预期 `dropped: 1, sent: 0`）；
  2. **并发双发**：插入 1 条已到期 `queued` 记录，并发执行 `Promise.all([push.flushQuietQueue(now), push.flushQuietQueue(now)])`，mock `fetch` 收到两次推送请求。
- **修复建议**：
  1. 从 `evaluateQuiet`（L560-568）抽取 `resolveEffectiveQuietHours(pro, sub)`，在 L492 使用 `effective.enabled && effective.start !== effective.end` 判断 `onEnd === 'drop'`；
  2. 使用数据库原子认领（例如增加/复用 `sending` 中间态配合 `UPDATE push_quiet_queue SET status='sending' WHERE id IN (SELECT id FROM push_quiet_queue WHERE status='queued' AND available_at <= $1 ORDER BY id ASC LIMIT 200 FOR UPDATE SKIP LOCKED) RETURNING ...`，并设置超时回收或进程内防重入锁），确保每条到期推送仅由单个 worker 投递一次。

---

### CT-07：`node/` 工作区基线 `typecheck` 预存 5 项测试 TypeScript 报错

- **严重度**：`P3`
- **归属模块建议**：`node/` 设备节点模块
- **代码定位**（已通过 `cd node && npm run typecheck` 实测确认）：
  1. `node/test/agent-auth-recheck.test.ts:104:25`、`189:18`、`269:18`：`error TS2571: Object is of type 'unknown'`（`hub.hellos.at(-1)!.node` 类型为 `unknown` 未声明结构）；
  2. `node/test/link-resilience.test.ts:40:5`：`error TS2741: Property 'closeSession' is missing in type ... but required in type 'TerminalController'`（L22-31 `fakeTerminals` 缺少 `node/src/node.ts:109` 定义的 `closeSession(sessionId: string): Promise<void>`）；
  3. `node/test/session-reconcile.test.ts:88:18`：`error TS2352: Conversion of type ... to type 'SessionEventDraft' may be a mistake`（L88-94 直接 `as SessionEventDraft` 断言缺少判别属性 `kind` 等）。
- **现象与影响**：不影响 `node` 运行时产物编译（`npm run build` 通过），但会导致全工作区 `typecheck` 检查在 `node/` 稳定失败（5 个错误），容易掩盖后续新增的真实类型退化。
- **最小复现路径**：在仓库根目录运行 `cd node && npm run typecheck`，稳定输出上述 3 个测试文件的 5 条编译错误（退出码 `2`）。
- **修复建议**：
  1. 为 `node/test/agent-auth-recheck.test.ts` 中 `FakeHub.hellos` 补充带 `node: { agents: AgentDecl[] }` 的显式类型（或断言）；
  2. 在 `node/test/link-resilience.test.ts:22-31` 的 `fakeTerminals` 补齐 `closeSession: async () => {}`；
  3. 在 `node/test/session-reconcile.test.ts:87-95` 将 `emitEvent` 参数类型改为可与 `SessionEventDraft` 对齐的局部类型，或通过 `as unknown as SessionEventDraft` 转换；修复后验证 `cd node && npm run typecheck` 0 错误。

---

## 三、Web 前端跨团队缺陷（`CT-08` – `CT-13`）

### CT-08：`submitAnswer` 自动重试 `503 E_DEVICE_OFFLINE` 3 次并破坏 `live-api.mjs` 契约断言

- **严重度**：`P2`
- **归属模块建议**：`web/` API 客户端层
- **代码定位**：
  - `web/src/lib/api/answers.ts:8, 43, 53`（`submitAnswer`）
  - `web/src/lib/api/client.ts:94-95, 117-125`（`HubClient.raw` 的 `idempotentRetry: 'safe_status_only'` 处理）
  - `web/scripts/live-api.mjs:330-338`（L337 断言 `503 E_DEVICE_OFFLINE` 仅调用 1 次）
- **现象与影响**：
  1. `web/src/lib/api/answers.ts` 顶层注释（L8）与 JSDoc（L43）明确承诺「仅 `429` 自动重试一次，其余错误直接抛出」，但 L53 向 `client.post` 传入 `{ idempotentRetry: 'safe_status_only', retries: 2 }`；
  2. 遇到设备离线返回 `503 E_DEVICE_OFFLINE` 时，`HubClient.raw`（`client.ts:117-124`）会自动重发 2 次（总计 3 次 POST，额外等待 `600 ms + 1500 ms = 2.1 s`），导致用户在设备离线场景点击审批后响应迟缓；
  3. 同步导致 `web/scripts/live-api.mjs:337` 的契约校验稳定失败（`AssertionError: 3 !== 1`）。
- **根因分析**：`client.ts:117` 将 `idempotentRetry: 'safe_status_only'` 的重试条件定义为 `res.status === 502 || res.status === 503 || res.status === 504 || errCode === 'E_DEVICE_OFFLINE'`，而 `answers.ts:53` 直接开启了 `retries: 2`，与 `answers.ts` 既有的「离线不自动重试、交给用户手点重试」契约冲突。
- **最小复现路径**：在 `web/` 目录下执行 `node scripts/live-api.mjs`，在 `answers: a network retry of the SAME click reuses the key (429 => one retry, same key); other errors are NOT auto-retried` 用例（`live-api.mjs:337`）处稳定报错 `3 !== 1`。
- **修复建议**：统一契约与实现（推荐方案一）：
  - **方案一（推荐，符合现有注释与 `live-api.mjs`）**：在 `web/src/lib/api/answers.ts:53` 移除 `{ idempotentRetry: 'safe_status_only', retries: 2 }`（由 `submitAnswer` 仅保留 L56-59 对 `429 E_RATE_LIMITED` 的单次重试），使 `503 E_DEVICE_OFFLINE` 立即失败回弹并恢复 `live-api.mjs` 全通；
  - **方案二（若产品要求吸收 Hub 断线宽限期外的瞬时 502/504）**：在 `HubClient.raw` 或 `submitAnswer` 中排除 `errCode === 'E_DEVICE_OFFLINE'` 不重试，仅对代理层 `502`/`504` 做极短重试，并同步更新 `answers.ts` 注释与 `live-api.mjs` 断言。

---

### CT-09：审批回答链路丢弃 Hub 返回的 `reply: 'native' | 'message' | 'failed'` 投递状态

- **严重度**：`P2`
- **归属模块建议**：`web/` API 客户端与收件箱/聊天审批模块
- **代码定位**：
  - `web/src/lib/api/answers.ts:41, 53-54`（`AnswerResult` 与 `submitAnswer` 返回值）
  - `web/src/lib/api/inbox.ts:260-289`（`InboxAnswers` 与 `useInboxAnswers`）
  - 对照后端协议输出：`server/core/src/hub/hub.ts:161-163, 3965`（返回 `{ accepted: boolean, reply?: 'native' | 'message' | 'failed' }`）
- **现象与影响**：当用户在审批卡填写了可选附带文字回复并提交决策时，若引擎不支持原生附带回复且 Hub 补发后续用户消息失败（Hub 明确返回 `{ accepted: true, reply: 'failed' }`，代表审批决策已生效但附带指令未送达），前端 `submitAnswer` 直接丢弃了 `reply` 字段，`useInboxAnswers` 也未将结果回传给 UI，用户仅看到普通的「已回答」提示，完全不知晓自己的附带文字说明丢失。
- **根因分析**：
  - `web/src/lib/api/answers.ts:41` 将 `AnswerResult` 定义为 `{ accepted: boolean; key: string }`，L53 泛型为 `{ accepted: boolean }`，L54 构造返回值时未提取 `r.reply`；
  - `web/src/lib/api/inbox.ts:272, 286` 的回调签名 `onAnswered: (item: InboxPending) => void` 未传递 `r.reply`。
- **最小复现路径**：
  1. 在实时模式下打开包含审批卡的收件箱或会话页，填入「回复（可选）」内容并点击允许/拒绝；
  2. 让 Hub 的 `POST /api/v1/sessions/:id/answers` 返回 `202 { "accepted": true, "reply": "failed" }`；
  3. 观察 `submitAnswer` 返回对象不含 `reply`，且页面弹出正常成功提示，无任何附带回复发送失败的告警。
- **修复建议**：
  1. 在 `web/src/lib/api/answers.ts` 定义 `export type AnswerReplyDelivery = 'native' | 'message' | 'failed'`，扩展 `AnswerResult` 为 `{ accepted: boolean; key: string; reply?: AnswerReplyDelivery }` 并在 L53-54 校验透传 `r.reply`；
  2. 更新 `useInboxAnswers`（`web/src/lib/api/inbox.ts:272-289`）及会话页审批调用方，将 `reply` 传给上层回调；当 `reply === 'failed'` 时显示醒目的降级提示（告知「审批已生效，但附带回复未送达，请在会话中补发」），并补充 `live-api.mjs` 与 Vitest 单测。

---

### CT-10：`useAnswerLatch` 仅在 `ui?.busy` 变化时解锁，异常路径下审批/提问按钮永久卡死

- **严重度**：`P2`
- **归属模块建议**：`web/` 聊天与决策卡组件模块
- **代码定位**：
  - `web/src/features/chat/decisionCards.tsx:66-83`（`useAnswerLatch`）
  - 调用点：`web/src/features/chat/decisionCards.tsx:104`（`ApprovalPrompt`）、`185`（`QuestionPrompt`）
- **现象与影响**：点击审批或提问按钮触发 `latch.send(action)` 时，`lock.current` 与 `sent` 立即置为 `true`（导致 `off = !!disabledReason || !!ui?.busy || latch.sent` 为 `true`，禁用所有选项按钮与 Enter/Esc 快捷键）。若 `action()` 抛出同步/异步异常，或因前置守卫早退而从未将外层 `ui?.busy` 切换到 `true`（`ui?.busy` 始终为 `false` 或 `undefined`），则 `useAnswerLatch` 永远不会解锁，卡片按钮永久处于禁用卡死状态，用户只能刷新页面或切换路由恢复。
- **根因分析**：`decisionCards.tsx:69-73` 仅在 `useEffect(..., [ui?.busy])` 中将 `lock.current = false; setSent(false)`；当点击前后 `ui?.busy` 的值未发生变化（均为 `false` 或 `undefined`）时，React 不会重新执行该 `useEffect`，导致锁状态永久残留。
- **最小复现路径**：
  1. 渲染 `ApprovalPrompt`（或 `QuestionPrompt`），传入 `ui = { busy: false }` 以及一个同步抛错或提前返回（不改变 `ui.busy`）的 `onDecide` 回调；
  2. 点击任意审批选项按钮；
  3. 观察按钮永久变为 `disabled` 状态，再次点击或按键盘快捷键均无响应。
- **修复建议**：
  1. 允许 `latch.send` 接收返回 `void | Promise<unknown>` 的回调：捕获同步抛错与 Promise rejection，在 `catch` 块立即将 `lock.current = false` 与 `setSent(false)` 复位；
  2. 在 `action` 结束后的微任务/下一帧（或 `finally`）若 `ui?.busy` 仍为 `false`（且非刻意已进入发送中态）时自动释放锁，同时在 `useEffect` 依赖中纳入 `node.id` / `ui?.note` / `ui?.tone` 以便卡片切换或错误态更新时必定解锁；
  3. 补充组件单测覆盖 `action` 同步抛错、异步 reject 与提前返回三种异常路径。

---

### CT-11：公共过滤谓词 `visibleSession` 遗漏 `worker !== true`

- **严重度**：`P2`
- **归属模块建议**：`web/` API Mapper 与 Live 状态模块
- **代码定位**：
  - `web/src/lib/api/mappers.ts:175-176`（`export const visibleSession = (s: SessionMeta): boolean => s.kind !== 'ask-fork'`）
  - 当前局部缓解位置：`web/src/features/live/liveSessionHelpers.ts:19-24`（`isVisibleLiveSession`）
- **现象与影响**：虽然 `4da387f` 已在 `web/src/features/live/liveSessionHelpers.ts` 中局部补齐 `isVisibleLiveSession` 并在 `useLive.ts` 全链路拦截 `worker === true` 会话，但底层权威公共函数 `visibleSession` 仍仅检查 `s.kind !== 'ask-fork'`。任何直接引用 `visibleSession` 的现有或新增视图/检索/选择器都会将 `worker: true` 的后台信息源/简报会话放行到用户会话列表中。
- **根因分析**：`SessionMeta` 新增 `worker?: boolean` 字段后，`mappers.ts:176` 未同步更新其过滤谓词。
- **最小复现路径**：调用 `visibleSession({ id: 'ses_worker_1', kind: 'normal', worker: true, ... } as SessionMeta)`，返回 `true`（预期 `false`）。
- **修复建议**：将 `web/src/lib/api/mappers.ts:176` 更新为：
  ```ts
  export const visibleSession = (s: SessionMeta): boolean => s.kind !== 'ask-fork' && s.worker !== true
  ```
  并补充 `web/scripts/live-api.mjs` / Vitest 单测覆盖 `worker: true` 返回 `false`；完成后 `liveSessionHelpers.ts` 中的 `isVisibleLiveSession` 即可自然复用单一事实源。

---

### CT-12：`AgentAskReceiptRow` 在 `snapshot + degraded` 下隐藏 `degradationNotice` 并误显绿色 `'is-ok'`

- **严重度**：`P3`
- **归属模块建议**：`web/` Orca Chat / Project Receipts 组件模块
- **代码定位**：`web/src/features/orca-chat/projectReceipts.tsx:351-352, 364-368, 386-388, 400-429`（`AgentAskReceiptRow`）
- **现象与影响**：当 `agent_ask` 原本尝试原生 `fork` 旁路失败，进而回退到无工具 `snapshot` 模式向模型提问时，Hub 返回 `{ modeUsed: 'snapshot', modelAsked: true, degraded: true, degradationReason: 'fork_failed', degradationNotice: '原分叉旁路失败，已回退到无工具快照模式并向模型提问。' }`。前端虽然在 `liveModeLabel`（L366-367）显示了回退模式文案，但仍把整张回执卡渲染为绿色成功样式（`is-ok` 与 `<Check />` 图标），且完全不渲染 `degradationNotice` 提示行，容易误导用户以为原生分叉旁路无降级成功且具备完整上下文。
- **根因分析**：
  - `projectReceipts.tsx:351` 定义 `const isDigestOnly = !running && !failed && !parsed.modelAsked`；
  - `projectReceipts.tsx:352`（`toneClass`）、L402（图标）、L409（状态文字色）、L417（链接按钮样式）与 L386-388（`subNotice`）全部仅以 `isDigestOnly` 区分降级与正常态，忽略了 `parsed.modelAsked === true && parsed.degraded === true` 这一「有模型回答但已降级至无工具快照」分支。
- **最小复现路径**：在会话时间线中渲染一条 `agent_ask` 工具回执，其结果 JSON 包含 `modeUsed: 'snapshot'`、`modelAsked: true`、`degraded: true`、`degradationReason: 'fork_failed'`、`degradationNotice: '原分叉旁路失败，已回退到无工具快照模式并向模型提问。'`；检查 DOM 可见外层类名为 `aa-receipt is-ok`，且 `[data-testid="agent-ask-degradation-notice"]` 未渲染。
- **修复建议**：新增 `const isDegradedSnapshot = !running && !failed && parsed.modelAsked && parsed.degraded`：
  1. 在 `isDegradedSnapshot` 时为 `subNotice` 渲染 `parsed.degradationNotice`（保留 `data-testid="agent-ask-degradation-notice"`）；
  2. 为 `toneClass`、图标和状态文字区分警示/降级态（如 `is-terra` 或专门的 `is-warn` 样式与警示图标），避免使用表示无降级直通的绿色 `'is-ok'`；
  3. 补充单测断言 `snapshot + degraded` 渲染出 `degradationNotice` 且不使用 `'is-ok'`。

---

### CT-13：`WidgetRunning` 缺少内联停止按钮，且 `stopAgent()` 缺少在途防重保护

- **严重度**：`P3`
- **归属模块建议**：`web/` 今日页部件与 Store 状态模块
- **代码定位**：
  - `web/src/widgets/index.tsx:1201-1248`（`WidgetRunning`）
  - `web/src/lib/store.tsx:721-788`（`stopAgent` L721-745、`stopSession` L746-766、`stopAll` L767-788）
- **现象与影响**：
  1. 首页「运行中」部件（`WidgetRunning`）只展示任务标题、加载图标/待处理徽章和进度条（`widgets/index.tsx:1229-1239`），用户无法在今日页就地急停正在运行的任务（手机端还隐藏了右上角跳转控制台入口，见 L1222、L1241）；
  2. `StoreProvider` 中的 `stopAgent`（以及同模式的 `stopSession`、`stopAll`）以 fire-and-forget 方式直接发 POST，没有任何 in-flight 防重锁或向 UI 暴露的禁用状态；在慢网环境下用户连点停止按钮会并发发出多条重复 `/stop` 请求，并触发多次刷新与堆叠 toast。
- **根因分析**：
  - `WidgetRunning` 未消费 `stopSession` / `stopAgent` 回调，也未渲染每行停止动作按钮；
  - `web/src/lib/store.tsx:721-788` 未按目标 ID 维护 `inFlightStop` 集合，也未暴露 `stoppingAgentIds` / `stoppingSessionIds` 状态给各处急停按钮绑定 `disabled`。
- **最小复现路径**：
  1. 今日页配置 `running` 部件并存在 `state: 'running'` 任务时，卡片行内无停止操作按钮；
  2. 在网络延迟较高时连续双击某运行中 Agent 的停止按钮，Network 面板可见多个并发 `POST /api/v1/agents/:id/stop` 请求及重复 toast。
- **修复建议**：
  1. 在 `web/src/lib/store.tsx` 为 `stopAgent`、`stopSession`、`stopAll` 引入按 key 追踪的 in-flight `Ref` + React `Set` 状态，请求在途期间忽略重复调用，并将 `stoppingAgentIds` / `stoppingSessionIds` / `stoppingAll` 暴露在 store context（在 `finally` 中释放）；
  2. 在 `WidgetRunning`（`web/src/widgets/index.tsx:1228-1240`）为每行运行中任务增加内联急停按钮（优先使用 `tk.sessionIds?.[0]` 调用 `stopSession`，否则回落 `stopAgent(tk.agentId)`），绑定在途 `disabled` 状态并保持 ≥44px 移动端可触控热区。

---

## 四、环境受限未验证项

以下能力因 QA 隔离规范（严禁读写宿主真实 `~/.dsh`、`~/.claude`、`~/.codex` 或注入真实外部凭据）及当前执行宿主的硬件/服务限制，**未在本轮 QA 中进行真实外部联调验证**，特此如实记录：

| 类别 | 未验证的具体范围 | 本轮实际验证方式 | 受限原因 | 建议补验时机与环境 |
|---|---|---|---|---|
| **真实外部 CLI 与 LLM 模型回合** | Claude Code / Codex / Antigravity / Cursor 真实多轮对话与工具执行；真实 `agent_ask` 跨引擎原生 `fork` / `snapshot` / `readonly_resume` 模型调用；Chief（总管）/ Monitor Bot（信息源 Bot）/ Reporter Bot（简报 Bot）真实 LLM 自唤醒、提案决策与简报生成回合 | 全部通过 Mock `DeviceNode`、本地 stub 适配器、确定性假模型 HTTP 服务与真实嵌入式 Core 集成测试验证（`agents` 222/222、`server/core` 582/582） | 严格隔离红线，不接触宿主真实 CLI 配置目录，隔离环境不配置真实商业 LLM API Key / OAuth 凭据 | 合并主分支后的 L1/L2 金丝雀联调环境（参考 `docs/DEV_TESTING_WORKFLOW.md`）使用测试 API Key 专项冒烟 |
| **真实 Web Push 端点、原生移动真机与桌面壳运行时** | 真实浏览器厂商 VAPID Web Push 端点（FCM / Apple Web Push / Mozilla Autopush）后台唤醒；Capacitor iOS / Android 真机（软键盘 `visualViewport`、扫码、深链、小组件、系统推送）及 Xcode / Gradle 原生二进制构建；Electron 桌面壳完整运行时（托盘弹窗、单实例锁、原生系统通知、`safeStorage` 钥匙串与签名公证打包） | 推送逻辑由本地 mock HTTP 端点 + 单元/集成测试覆盖；Web 桌面端与 390px 移动端由本地真实 Core + 无头 Chromium 8/8 E2E 验证 | 隔离 QA 环境无外部推送服务注册凭据、无物理 iOS/Android 真机、无 Apple/Android 签名构建环境 | 发版前真机验收清单与 Release CI（`macos-15` / `ubuntu-latest` / Android APK / iOS TestFlight）专项核验 |
| **外部独立 PostgreSQL 16 与原生 `pgvector` 扩展** | 外部独立部署 PostgreSQL 16 实例长连接与重启恢复；开启 `AA_PGVECTOR=1` 下的 `0043` 迁移、向量索引与 RRF 混合检索真实执行链路 | 全部 582 项 Core 测试及浏览器联调均运行在内嵌 PostgreSQL 16（`@embedded-postgres`）实例上 | 当前工作区无 Docker / 独立 PostgreSQL 服务端与原生 `pgvector` 动态库 | 预发/生产等价的官方 `pgvector` 镜像环境执行 `server/core/scripts/check-pgvector.ts` 与迁移实跑 |

---

## 五、建议修复排期

1. **第一批（优先，P1 + 阻塞脚本修复）**：`CT-01` + `CT-02`（打通 REST `/ask` 与设备 `readonly_resume` 端到端闭环）、`CT-03`（收口 `/tasks/:id/review` 待办联动）、`CT-04`（候选并发防重与 `detailDoc` 禁区校验）、`CT-05`（`inbox()` 补 `worker = false`）、`CT-08`（恢复 `web/scripts/live-api.mjs` 全绿）。
2. **第二批（P2 稳定性与交互体验）**：`CT-06`（静默队列 `quiet_override` 与 `FOR UPDATE SKIP LOCKED`）、`CT-09`（透传并提示审批附带回复 `failed` 状态）、`CT-10`（修复 `useAnswerLatch` 异常卡死）、`CT-11`（在权威 `visibleSession` 补齐 `worker !== true`）。
3. **第三批（P3 打磨与基线清零）**：`CT-12`（`snapshot + degraded` 回执降级样式与文案呈现）、`CT-13`（`WidgetRunning` 内联急停与 `stopAgent` 防重锁）、`CT-07`（清零 `node/` 5 项测试 TS 报错）。
