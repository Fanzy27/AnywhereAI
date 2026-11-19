# 外部 Agent 会话 / 过程 / 子 Agent 的"顺滑"做法：OAR 与 Agents-Anywhere 调研

> 只读调研；未在代码/文档中看到的内容标 **未核实**。
> OAR = /Users/alice/data/AnywhereAI/data/research/oar ；AA = /Users/alice/data/AnywhereAI/data/research/Agents-Anywhere

## 1. OAR：record/event 模型（kinds, seq, agentPath）
**来源**：oar/docs/spec/record-stream.md（l.1-24, 24-120, 664-815）

- 一条流、三种记录：`RecordKind = frame | request | response`。控制（open/prompt/steer/queue/withdraw/abort/stop_task/compact/dispose）与事实（runtime 实际说了什么）同在一条流，控制永不决定事实是否存在；两条通道会让 "abort 在某 tool_result 之前还是之后" 无法回答（共享 seq 是理由）。
- 信封 `RecordEnvelope`: `sessionId`(runtime 原生；派生子会话有自己的) / `agentPath: string[]`(归因+子 agent 谱系，[]=root) / `spanId?`(runtime 原生 turn id，OAR 不生成) / `seq`(每流全序，cursor 锚点) / `receivedAt`(ms，best-effort)。
- Frame = runtime 原文 verbatim：`body {type, native, events[], responseTo?, elided?}`。`events` 是 OAR 读出的**列表**（一个 claude assistant frame 含 thinking+text+tool_use → 3 个事件，仍是 1 条记录，不拆 frame）。
- RuntimeEventBody 种类：user_message / turn_active / input_queued / input_handled / input_dropped / session_linked{parent,child,via:tool_call} / text_delta / reasoning / **tool_call_started / tool_call_input / tool_call_input_delta / tool_call_progress / tool_call_ended**{content[],result,exitCode} / turn_ended{outcome} / usage / model / goal_changed / effort / compaction_* / retry / task_started|updated|ended{taskId,taskType,toolCallId,childSessionId,background,ambient}。
- TurnOutcome: completed{structuredOutput?} | aborted | failed{failure: auth|quota|…, reason}。
- open 总是 seq0 `open{placement}`，seq1 `opened{placement: shared|isolated|in_process}`（OAR 生命周期记录，非原生 frame）。
- Response 种类：opened / accepted{queued?:"adapter"} / rejected{code,reason} / answered(OAR 自动审批) / cleanup / released / exited。
- `prompt` 在 turn 运行时被拒 `busy`，不排队。steer/withdraw 是**可选能力**（存在即 capability），无 steer 时 `steerOrQueue`/`deliver` 退化为 queue；`queue` 全 session 都有，`capabilities.queue.durable` 表示重启后保留。
- prompt `carries: string[]` 用于合并多个已排队输入（仅 host 控制事实）。
- placement：execution = process|in_process|null；placement = auto|shared|isolated；auto 在无证据前用 isolated；**当前版本没有任何原生 runtime 被允许 shared**（OpenCode 0.83.0 撤销，Grok 拒绝）。进程池按 runtime 实例，exe/args/env/home/config 须一致。
- dispose：isolated → 停进程记 `exited`；shared → 只清自己会话记 `released`，最后 owner 才停进程；Pi Durable 仅 detach watch。release 后迟到 frame 仍记录，不能重开已释放 turn。

## 2. OAR：会话 open/resume/list 与 CLI 会话发现（逐 runtime）
**来源**：docs/runtimes/resume-cwd.md；docs/design/decisions.md l.533-575；spec/runtime-matrix.md l.1018-1031；packages/oar/src/{shared/acp/resume-cwd.ts, runtimes/opencode/session.ts}（grep）

- **open/resume**：`SessionOptions.resume` 取 runtime 原生 id，重开会话（只恢复对话，不恢复执行）；resume 在新流 seq0 开始，**不重放历史**（Cursor：只有 `cursor/agent_opened` frame）。resume 时 launch 选项（system prompt/env/model 等）需再次提供。
- **跨 cwd 恢复实测**（resume-cwd.md，2026-10-03 起）：claude、codex ✅ 支持；cursor(SDK 只在创建目录找得到 agent)、pi(按目录存会话)、grok(`Path not found.`) 在 open 即拒；kimi/opencode/antigravity/devin 原生保留原 cwd，OAR 读 `session/list` 的 cwd 后拒绝；factory 读 `load_session` 回答；dsh 比对 session header。统一抛 `ResumeCwdError`(reason: not_listed | other_cwd | cwd_unreported | listing_unavailable)；找不到→`SessionNotFoundError`（pi/grok 仅表示"此 cwd 下不存在"，不是全局不存在）。
- **LIST / CLI 会话发现——OAR 的结论：不做**。`docs/design/decisions.md` "Session history readback (2026-09-15)"：拒绝提供 `readSession`（存储与 wire 不同构，要为每个 runtime 做第二套投影），宿主合同是"自己持久化 `Session.events()`，保存 runtime+Session.id，原生 resume"；**"仅列出 runtime 已存 session id（不含内容）是一个更小、单独、仍未决的问题"**；重开条件正是"会话由 vendor CLI 直接创建、宿主又要渲染"——这恰是 AnywhereAI 的场景。
- 代码里唯一的"列表"用法：ACP 系（kimi、opencode v1/v2、antigravity、devin）在 resume 前调 native `session/list` 仅为校验 cwd（packages/oar/src/shared/acp/resume-cwd.ts、profile.ts）；pi 用 `SessionManager.list(cwd,sessionDir)`；agy 1.5.0 的 `session/list` 会漏掉首个 prompt 前关闭的会话（`not_listed` ≠ 历史不存在）。**没有对外的 per-runtime `listSessions()` API → 逐 runtime "CLI 起的会话发现" 支持情况：OAR 层面均未提供（核实：contracts/*.ts grep 无 listSessions）**。
- 各 runtime 的原生存储位置（可作为 AnywhereAI 自行扫描的线索，OAR 文档提及）：claude `~/.claude/projects/`，codex `~/.codex/sessions/YYYY/MM/DD/`，pi `~/.pi/agent/sessions/`（crash-resume.md "Evidence"）。
- 缺失 resume 目标映射：runtime-matrix.md#missing-resume-targets（devin `-32016 session_not_found` 等，仅在 session/list 确认 cwd 后映射）。

## 3. OAR：queue/steer/withdraw/abort
**来源**：oar/docs/spec/record-stream.md l.880-922；spec/conversation.md l.11-52；runtimes/steer-delivery.md；runtimes/input-cancellation.md l.1-60

- `deliver(input,{when,origin})`：now(空闲→prompt，运行→steer，无 steer→queue) / after_turn / when_idle / interrupt(steer，否则 有界等工具→withdraw→abort→合并→prompt)。`busy`/`no_active_turn` 被自动重试；steer 因 unsupported（cursor 带图）退为 queue。`origin{user|notification|automation}` 只记在请求里、不发给 runtime，UI 用来区分"人打的"与"注入的"。
- `inputId` 必须是 UUID（Claude 原生用 UUID 做输入身份）；同一逻辑输入重试复用，不要在 accepted 后重发，除非流里报 dropped。
- withdraw(inputId)：只撤 OAR 自己持有的队列；accepted=发送前移除，`rejected not_queued`=已发/不存在；adapter 同步一步 decide+remove，所以"不会既发又撤"。queue 请求与其 accepted 保持原样，撤回是独立事实。有 withdraw：claude/qoder/qwen/pi/cursor/factory/kimi/grok/antigravity/codebuddy/devin/opencode（OAR 自持队列）；pi-durable（submission.abort）、dsh（inbox.remove）原生；**codex 无 withdraw**（thread/queue/delete 实验性、未实测）。
- steer 各 runtime 的原生回显差异（steer-delivery.md 表）：Codex `turn/steer` + `item.clientId` 回环；Claude stdin 写 user message，需 `--replay-user-messages` 才有回显（uuid 相同）；Pi `AgentSession.steer()`；Grok `_x.ai/interject`；Antigravity 再发 `session/prompt`；Cursor `run.steer`；Kimi/Qwen/CodeBuddy/Devin 无 steer。
- 证据强度四级：accepted ≠ 原生回显 ≠ provider 已含入 ≠ 语义生效；**不能按文本关联**，没有证明的关联就保持 unlinked。UI 不能声称"模型已读"。
- 取消：Claude 的 `cancel_queued` 用于 abort（已写未开始的 prompt）；Grok `x.ai/queue/*`、Pi `clearQueue()` 未映射。（以上是 doc 陈述，未逐行核对 packages 实现 → 部分 **未核实**）

## 4. OAR：子 Agent 图 / cursor / replay
**来源**：oar/docs/spec/session-graph-and-cursor.md（全文）；spec/subagents.md l.1-104

- **会话图只含"真会话"**：`SessionNode{id}`、`SessionEdge{parent,child,via:"tool_call"}`，无 kind（由入边推导）。派生子会话 runtime：grok(ACP 父→子 sessionId)、codex(`subAgentActivity.agentThreadId`/`receiverThreadIds`)、OpenCode v2(`_meta["opencode/child-session"]`)、dsh(`subagent/catalog`)。
- **Claude / Cursor 子 agent 不是 session**：Claude 用 `parent_tool_use_id`，Cursor 的子 agent 更新在父 `task` 调用内——都走 **`agentPath` + 发起它的 tool_call 记录**，不进图（避免把 session 与 agent 两个维度合并，见 attribution.md 的硬约束）。
- 边由 frame 事件 `session_linked{parent,child,via}` 表达，每流每对只发一次；`graphOf(records)` 折叠（去重，孤立 id 只成节点）；`Session.graph()` 增量维护；resume 开新流会重发边。`usageOf` 自动用图算 `withChildren`。
- 子会话记录按各自 `sessionId` 读，**不会折叠进根**。
- **Cursor** = `{sessionId, afterSeq}`；`rawEvents(observer,cursor)` 同步回放 seq>afterSeq 的全部保留记录再接 live；进程活着零丢零重；`retainedBytes` 超限的回放 frame 标 `elided`。进程死后回放来源是**宿主自己持久化的记录**，不是 runtime 历史（OAR 明确拒绝从原生存储回读，也没有存储层）；resume 在 seq 0 开新流，宿主要自己给每流一个 streamId。**无 per-agent cursor 过滤**：客户端按 agentPath 过滤。反例：kimi wire.jsonl 无 seq，回放会把已答复审批重新当 live 请求再问一次。
- **OAR 的 crew 子 agent 库**（`@botiverse/oar/agents`）：spawn 立即返回；只有每 turn 的 `SubagentReport{outcome,text,sessionId,turn,logPath}` 回到父；`send(msg,"followup")` 空闲→新 turn、运行→steer(无则 queue)；`wait/next/unread/onReport`；crew 子 agent 以 `task_started/updated/ended` 形态上报，宿主可用 `tasksOf` 把 runtime 自带后台任务与 crew 子 agent 画在同一面板。声明 env 为 refusedSessionOptions 的 runtime（Cursor、Morph）不能当子 agent。

## 5. OAR：崩溃恢复、进程放置/共享、testing runtime
**来源**：oar/docs/runtimes/crash-resume.md；spec/attribution.md l.1-40；packages/oar/src/{testing/scripted-runtime.ts, observe/{session-view-tools,app-requests,session-view-events}.ts}

- **崩溃语义（2026-10-02 实测 claude 2.1.284 / codex 0.158 / pi 0.99）**：OAR 恢复"对话"不恢复"执行"。已 admit 的 prompt、崩溃前文本都保留；被打断的 tool call 均不重放——claude 在重开时写入 `[Tool call interrupted…outcome unknown]` 错误结果，pi 合成 `No result provided`；**已 accepted 但模型未读的 steer 丢失**（"steer 只有收到回显才安全"，宿主自己留文本决定是否重发）；queue 按 `capabilities.queue.durable`：codex true（重开后自动作为新 turn 运行，宿主必须从 open 起就订阅）、claude/pi/cursor false（丢）。Claude 重开时可能自发 `result`(origin task-notification, num_turns 0)，会被投影成 `turn_ended`——靠 `input_queued`/`turn_active{inputId}` 归属，`promptAndWait` 自动带 id 跳过；Cursor 恢复需 `local.force` 过期遗留 active run。
- 进程死而宿主活：`exited` response（requestId ""）。进程放置/共享见 §1（目前无任何 native runtime 获准 shared）。
- **testing runtime**：`packages/oar/src/testing/scripted-runtime.ts`：基于公开 runtime-author SPI（`createSessionKernel`），脚本 `ScriptedTurn{input,images,options,signal,steered,say,…}` 发 `scripted/*` frame，经正常 events 投影成 text_delta/reasoning/tool_call_*，支持 steer/queue/withdraw/abort/exit、`scripted-tasks.ts` 模拟后台任务 → 宿主可用同一路径测试而不碰真实 CLI。
- **工具输入合并（observe/session-view-tools.ts:76-83）**：`tool_call_input_delta` 累加到 `part.input` 并置 `inputPartial:true`；完整的 `tool_call_input` 覆盖并清除 `inputPartial`；`tool_call_progress` → `toolPreview`；`tool_call_ended` → content/exitCode；`elided` 标记保留。
- **app_request 分类（observe/app-requests.ts）**：`AppRequestKind = approval | question | service | unknown`，按原生 type 映射：ACP `session/request_permission`→approval，`elicitation/create`→question，`terminal/*`、`fs/*`→service(适配器自己服务，无人审批)；codex `item/commandExecution|fileChange|permissions/requestApproval`→approval，`item/tool/requestUserInput`、`mcpServer/elicitation/request`→question；claude `can_use_tool`→approval，`elicitation`→question。未知类型保持 unknown 仍展示。`appRequestText(type, body)` 提取展示文本。
- **agentPath 在视图折叠**：根视图只折叠 `sessionId===scope && agentPath.length===0` 的 turn/usage；子 agent 的 tool 按 lane(sessionId+agentPath) 分段（session-view-tools.ts:98 `sameLane`）；usage 按 `usageBySession/agents` 分账。
- 归因原则（attribution.md）：每个 runtime 都是单连接，子 agent 靠 frame 字段区分——claude `parent_tool_use_id`、codex 子 thread `agentThreadId`、grok 子 sessionId、cursor `task` call id 包裹、kimi `SubagentEvent{parent_tool_call_id,agent_id}`。`agentPath` 叶子即标识；只用一个字段，不并存第二种编码。

## 6. AA：timeline item 模型
**来源**：AA/connector/connector/runtime_protocol/timeline.py（l.1-112, 169-295, 495-604）

- **TimelineItem 是"稳定 id + upsert + revision"的条目，不是事件流**。`BaseTimelineItem{id, type, status, content, source, role, turn_id, revision, metadata}`；转平台项时加 `session_id`、`order_seq`（服务端排序）与 `content_hash = sha256(type,status,role,content 的规范化 JSON)`（用于去重/幂等，与前端 plugin 摘要对齐，含 lone-surrogate 转义）。
- type：`turn.start | turn.end | message | tool | artifact | marker | system`。status：pending/inProgress/running/**waiting_approval**/done/failed/cancelled/interrupted/hidden。
- content 种类：message(text|markdown|multimodal)；**tool(command|agent_call|mcp|tool_call|tool_result|file_change|permission|input_request|web_search|unknown)**；artifact(file|file_change|diff|image|document|code)；marker(compact…)；system(reasoning|runtime|turn_start|turn_end|error|notice|compact)。
- `TimelineSource{runtime, external_session_id, turn_id, native_item_id, native_item_type, event, derived_key, client_message_id, metadata}`——保留原生出处与 client_message_id（用于乐观消息对账）。
- **子 agent = timeline 里的 `agent_call` 工具项**：`AgentCallToolContent{action(invoke…), description, agent_type, prompt, run_in_background, parent_item_id, agent_id, caller_id, target_ids, model, reasoning_effort, agents{}, usage{}}`——靠 `parent_item_id` 把子 agent 的条目挂到调用项下，无独立 session 图。
- **审批 = timeline 里的 `permission` / `input_request` 工具项**（status=waiting_approval），不是旁路事件。

## 7. AA：snapshot + WS + cursor 恢复、合并/背压
**来源**：AA/docs/api/realtime.md l.1-125；docs/session-cache.md；server/agent_server/{services/timeline_write_buffer.py, services/event_recovery.py, infra/timeline_broker.py, api/sessions.py}

- **事实分层**：`SessionMeta` + `SessionTimeline` = 服务端持久事实；runtime state / notices / catalogs / capabilities / queue = 非持久 RuntimeLive 事实。
- **链路**：`GET /sessions/{id}/snapshot`(拿 durable eventCursor) → `POST /ws-ticket` → `WS /sessions/{id}/ws?ticket=` → `session.subscribed` + 增量事件；`GET /sessions/{id}/events?after=seq:N` 仅做**游标恢复**（不是轮询）。事件：timeline.item_created/updated/snapshot、session.meta.updated、runtime.state/notice/capability/catalog/queue.updated、runtime.refetch_required、session.refetch_required。
- **恢复规则**：游标 `seq:{n}`；timeline 项**只 upsert**；序号间隙本身不要求快照；仅当服务端无法恢复时返回 `snapshotRequired=true`——event_recovery.py 的触发条件：`after > current`、`after < timeline_reset_seq`、重试 N 次读不稳(start_seq≠current_seq)、`has_more`(超一页)。`after == current` 时仍回放 meta + capability + queue（因为这些不推进 seq）。运行态不从 DB 恢复，事件恢复成功后再读 `GET .../runtime/state`（旧 revision 忽略；读期间到达的事件之后应用；读失败保留旧状态与缓冲）。
- **队列**：`runtime.queue.updated` 带整个队列 `{queue: SessionQueueState}`，客户端保留最大 `queue.revision`；无独立序号，/events 恢复时重发当前队列。
- **历史分页**：`GET /sessions/{id}/timeline?mode=latest|changes|history&afterSeq&beforeOrderSeq&limit(≤500, 默认100)`；history 用 `beforeOrderSeq` 向前翻；**分页水位不得推进实时恢复游标**（session-cache.md）。读取在 `timeline_write_buffer.session_fence` 下做以读到一致视图。
- **合并/背压（server）**：`TimelineWriteBuffer`：每会话 lane；`accept` 先分配 session 级单调 `updatedSeq`（`reserve_timeline_revision`，Redis 租约 `DEFAULT_REVISION_LEASE_SIZE`）→ 生成 item 的 `revision`(`next_timeline_item_revision`) / `timeline_item_state_is_unchanged` 幂等跳过 → **先 publish 到 broker（实时），DB 落盘按 `flush_interval=1s` 批量**；lane 缓存 1024 项、空闲 900s 回收、最多 4096 lane、flush 失败指数退避至 60s。`TimelineBroker._fan_out_queues`：每订阅者一个有界 asyncio.Queue，满了就**丢最旧、放最新**（慢订阅者不阻塞发布者；丢失由 seq 游标恢复兜底）；`dashboard` 事件另有 debounce（`_flush_dashboard_later`）。
- **客户端缓存（三端一致，session-cache.md）**：内存 LRU，最多 5 会话 / ~16MiB 字符串估算，超大记录不缓存；命中缓存立即渲染并从**已应用游标**补齐；收到重建要求才重读快照；离开页面即关 WS；迟到的快照/分页/操作结果不得更新其他会话或同会话下一次访问（每次访问独立生命周期）；缓存按 server+账号隔离；向上阅读时不强制滚到底；展开状态恢复；已无权访问/不存在 → 清缓存；恢复失败保留可读缓存。

## 8. AA：进程生命周期/空闲回收、审批往返、历史分页、缓存
**来源**：AA/docs/claude-session-lifecycle.md；docs/api/session-message-queue.md；docs/runtime-protocol/runtime-host-client.md l.151-176；docs/codex-ipc-takeover.md；connector/connector/runtimes/{claude/sdk/history.py, claude/sessions/reader.py, codex/sessions/reader.py}（grep，逐 runtime list_sessions 存在）

- **进程生命周期（Claude）**：每个活跃 AA 会话最多一个 SDK 连接/CLI 进程，不同会话不共享；turn 结束后复用；空闲 `idleTimeoutSeconds`(默认 600，60-86400) 后回收，到期在 session 锁下**二次检查**（有排队输入/活动执行则不回收）；新 turn 重置计时；**原生 task_started/task_progress 标记后台任务活跃，终态 task_updated/task_notification 才清除，期间不回收**；CronCreate/CronList 与 ScheduleWakeup(/loop) 保活，仅 Cron task id 进重启注册表；进程丢失后按原生 session id resume；resume 时按原生 message id 匹配首个用户回复，prompt hook 区分上一进程注入的 task notification；无回复/无工具的 turn 报错，**不自动重放后台工作**。
- **审批往返**：runtime 以 `notice_upsert`（SessionNotice：通知与交互，含 approval/input/confirmation）上报；用户回应经 `AgentRuntime.respond_interaction` 回流；timeline 里同时有 status=waiting_approval 的 permission/input_request 项；`InputRequestForm/Question/Option/Answer`（connector/runtime_protocol/interactions.py）结构化问答。Codex 的 5 类审批请求（commandExecution/fileChange/permissions/requestApproval、tool/requestUserInput、mcpServer/elicitation）见 codex-ipc-takeover.md §2.4。
- **runtime→connector host client 语义（runtime-host-client.md）**：`session_meta_upsert`(存在+元数据，含 ordering_time)、`session_state_update`(部分合并)、`timeline_sync`(仅初始导入/恢复，不得当周期刷新)、`timeline_item_upsert`(**只 upsert，隐藏用 hidden 状态而非删除**)、`notice_upsert`。
- **队列（服务端拥有，connector 不管）**：`POST /runtime/messages` 的 `queue: never|auto|interrupt`；空闲且队空直发，忙则排队；同 `clientMessageId` 去重（幂等）；上限 20；`SessionQueueState{revision, items[{messageId, clientMessageId, status queued|sending|failed, position, interruptRequested}]}`；派发只在 idle 时取队头、上轮 error 则暂停（需 resume）；队头失败不被越过；多进程靠 Redis 认领 + DB `queued→sending` 条件更新；`sending` 中途崩溃 120s 后变 failed(`queue_dispatch_unknown`)，**不自动重发**；管理 API：GET/PATCH/DELETE/retry/send-now/resume。→ 对比 OAR：OAR 是 adapter 持有队列 + withdraw；AA 是 Server 持久队列 + 全量 revision 推送。
- **CLI 起的会话发现 / 接管（AA 逐 runtime 核实到的函数）**：claude `ClaudeSessionReader.list_sessions` = 本地 store ∪ SDK `list_sessions(directory, include_worktrees=True)` 历史，合并并过滤"未决/活跃的本地会话"重复项；codex `thread/list`（含未加载）、`thread/loaded/list`、`thread/read{includeTurns:false}`；dsh、acp(含 pi native)各有 `list_sessions(limit,cursor,force)`；`list_complete_session_inventory`(codex/dsh) 提供完整清单。**读取只用 `thread/read`，绝不 `thread/resume`（resume 会抢写锁，桌面 App 会提示"已在另一个应用中打开"）**；仅写入才接管，三种模式：有 owner 可达→IPC follower；无人持有→app-server `thread/resume`；持有但找不到 owner→deeplink 让桌面 App 接手否则拒写。持有者判据 `~/.codex/thread-writer-locks/<id>.lock` 的 flock。

## 9. 对照表：concern → OAR / AA / AnywhereAI 应采纳
| concern | OAR | Agents-Anywhere | AnywhereAI 应采纳 |
|---|---|---|---|
| 事件/条目模型 | 单流三种记录 frame/request/response；信封 sessionId+agentPath+seq；Event 是投影 | 稳定 id 的 TimelineItem + revision/updatedSeq + order_seq + content_hash，只 upsert | 保留 AgentEvent 流，但给每个 AgentEvent 带 `seq`+`agentPath`；存储/回放按 seq；节点按稳定 id upsert（agentEvents.ts 已有 `seq?` 字段但 oarBridge 未写入） |
| 子 agent | session 图(真会话，session_linked) + agentPath(claude/cursor 非会话) + crew 库(SubagentReport/task_*) | `agent_call` 工具项 + `parentItemId`；UI 把同父连续项分组(`session-detail.tsx` flushAgentCalls) | **缺口**：oarBridge.ts:57 `agentPath.length` 非空直接丢弃，且 task_*/session_linked 未映射。建议：TNode 加 `agent` 节点(agentId=agentPath 叶、parentCallId=发起它的 tool_call_started.callId)，子 agent 的 text/tool 作为其 children；`task_started{toolCallId,childSessionId}` 作为状态/摘要源；子 session 靠 session_linked 建 parent→child 边 |
| tool 输入合并 | `tool_call_started.input?` → `tool_call_input_delta` 累加(inputPartial) → `tool_call_input` 覆盖；`tool_call_progress` 做输出预览 | tool 项 content.input/output 整体 upsert | **缺口**：oarBridge `tool_call_input` 返回 [] 且依赖节点"合并进 start"；若节点不合并，`tool.start` 的 input 永远是空/title 字符串。建议 `tool.update` 加 `input` 字段(AgentEvent 与 foldEvents 同步)，并映射 delta→inputPartial、progress→output 预览 |
| app_request / 审批 | `AppRequestKind approval/question/service/unknown` 按原生 type 分类；OAR 自动审批记 `answered`；`app_request_cancelled` | permission/input_request 工具项 + SessionNotice + `respond_interaction`；`InputRequestForm` 结构化 | **缺口**：oarBridge 的 `app_request` 只带 action/detail，选项写死 allow_once；`app_answered` 一律当 allow_once(丢失真实决定)；question 类无映射；`app_request_cancelled` 未映射（会残留 pending）。建议：节点转发前用 OAR `appRequestKind/appRequestText` 分类，approval→`approval.request`(带真实 options)，question→`question.request`(带 questions)，service 不展示；answered/cancelled → resolve 带 decision 或 expired |
| 排队/steer/撤回 | `prompt` 忙→busy；`deliver(when)`；steer/queue/withdraw(by inputId)；input_queued/handled/dropped/withdrawn 事件；steer 仅回显后才算入模 | Server 持久队列(queue:never/auto/interrupt)、revision 全量推送、clientMessageId 幂等、上限20、send-now/retry/DELETE | 采纳 AA 的 Server 队列(用户可见、可编辑、跨设备)+ OAR 的 inputId/withdraw 语义；UI 以 `user_message` 回显而非 accepted 判定"已送达"；未映射 input_* 事件 |
| abort / 崩溃 | abort→turn_ended aborted；崩溃只恢复对话不恢复执行，断工具给错误结果；steer 可能丢；queue 视 durable | 进程丢失按原生 id resume；resume 后按 message id 匹配首个回复；后台任务不重放；队列 sending 120s→failed 不自动重发 | agentEvents `sealInterrupted` 已有雏形；补：重开 resume 时对未结束 tool 标 `stopped`、对 pending approval 标 expired；resume 后订阅从 open 起以接住 codex 自发 turn |
| cursor/回放 | `{sessionId, afterSeq}`；进程活内存回放，进程死用宿主持久化日志；无 per-agent 过滤 | `seq:N` + `/events?after=`；`snapshotRequired` 仅在无法恢复时；快照+WS+游标 | 节点持久化 RawEvent/AgentEvent 带 seq；Web 断线用 `afterSeq` 补齐，gap 不触发快照，超页/重置才重取；分页水位不得推进实时游标 |
| 合并/背压 | `retainedBytes`+`elided` 修剪；text_delta 为小帧 | 服务端：写缓冲 1s 批落盘、先发布后落库；订阅者有界队列满丢最旧；客户端：33ms(30fps)`coalesceSessionEvents` 同 item 只保最新 revision，快照/生命周期为屏障 | agentEvents.appendEvent 只合并相邻 delta；建议加客户端 33ms 缓冲 + 按 callId/id 取最新（tool.update 只留最后）；服务端每订阅者有界队列 + seq 恢复 |
| 进程/放置 | execution/placement；isolated 为默认，目前无 shared；dispose=exited/released | 每会话一进程、不跨会话共享；空闲 600s 回收(二次检查)；后台任务/Cron/wakeup 保活 | 节点按 session 独立进程，idle 回收时依据 `task_started/ended` 与 `turn_active` 保活，回收前加锁二次检查 |
| 会话发现(CLI 起的) | **无**（决策：拒绝 readback；list 仍"未决"）；仅内部用 session/list 校验 cwd；resume 需 runtime-native id+原 cwd | 有：claude(SDK list_sessions ∪ 本地)、codex(thread/list、loaded/list、read)、dsh、acp、pi 的 `list_sessions(limit,cursor,force)`；读不 resume；写才接管(flock 判据) | AnywhereAI 需自建 per-runtime 发现层（参考 AA 的 reader），OAR 只负责打开/续接；读用只读接口，避免抢锁；resume 须存原 cwd |
| 历史分页 | 无（宿主自存） | `/timeline?mode=latest|changes|history&beforeOrderSeq&limit≤500` | 采纳 beforeOrderSeq 向前翻页 |
| 缓存 | 无 | 内存 LRU 5 会话/16MiB；每次访问独立生命周期；迟到结果丢弃；保留阅读位置/展开态 | 采纳（web/src/lib/cache.ts 已有缓存，需补访问代际 token） |
| 测试 | `testing/scripted-runtime.ts` 脚本化 runtime，走真实 kernel/projection | 连接器 tests + web `test/session-*.test.mjs` | 用 OAR scripted runtime 驱动节点端集成测试，覆盖 subagent/tool_input/app_request |

## 10. AnywhereAI 现状缺口（agentEvents.ts / oarBridge.ts）

文件：/Users/alice/data/AnywhereAI/platform/web/src/lib/{agentEvents.ts(≈170 行), oarBridge.ts(75 行)}（已读）。

1. **子 agent 树缺失**：`oarBridge.ts` 首行 `if (e.agentPath && e.agentPath.length) return []` 丢弃所有子 agent 事实；`session_linked`、`task_started/updated/ended` 不在 `OarEvent` 联合类型里；`TNode` 无 agent 节点。注释称"节点把子 agent 显示成 tool 行"——节点侧实现 **未核实**（本次未读节点代码）。
2. **tool_call_input 合并**：桥接返回 []，依赖节点把 input 合进 start（注释所述，节点侧 **未核实**）；`tool_call_input_delta`/`tool_call_progress` 不映射；`tool.start.title = e.input`（原样字符串）。OAR 视图的做法见 §5（delta 累加 + inputPartial，完整 input 覆盖）。`AgentEvent.tool.update` 没有 `input` 字段。
3. **app_request payload**：只有 `{requestId,type,action?,detail?}`；选项写死；无 question 分支；`app_answered` 固定 `allow_once`；无 `app_request_cancelled`；未使用 OAR 的 `appRequestKind`（approval/question/service/unknown）。
4. **输入生命周期未映射**：`user_message`(含 evidence)、`input_queued/handled/dropped/withdrawn`、`turn_active`；`turn_started` 其实是 Event 层的投影事件。UI 无法区分"已排队/已入模/被丢弃"，也无法做撤回。
5. **seq/agentPath 不进 AgentEvent**：`OarEvent.seq` 存在，但映射结果未携带 `seq`（AgentEvent 虽有 `seq?`），断线续传、去重、幂等缺锚点。
6. **文本分段**：`open.text ??= e.messageId ?? ...` 一个 turn 内遇到 tool 才结束文本；同 turn 内 messageId 变化(多条助手消息)不会切分——边界情况，**未核实实际影响**。
7. **失败信息**：`turn_ended.outcome.message` 取自 OAR 的 `failed{failure,reason}` 之外的 `message`；OAR 实际字段是 `reason/failure/status/resetsAt`，类型对不上，auth/quota 无法区分展示（对照 record-stream.md TurnOutcome）。
8. **reasoning 的 redacted/empty** 被丢；`usage` 只取 context，不含 tokens；`exited` 一律结束 turn（OAR 的 released/exited 区分丢失）。
9. 事件合并：`appendEvent` 仅合并相邻同 id 的 delta，没有 33ms 批量与 tool.update 取最新。

## 优先级建议
P0：seq+agentPath 入 AgentEvent；app_request 分类/真实决定/cancelled；tool 输入(delta/input/progress)合并。
P1：子 agent 节点树（agentPath + task_* + session_linked + 发起 toolCallId）；input 生命周期与 withdraw；失败分类。
P2：客户端 33ms 事件合并；分页/缓存访问代际；per-runtime 会话发现层（参考 AA reader）。

## 未核实清单
- OAR 各 runtime adapter 中 steer/withdraw 的具体实现（只读了 docs，未读 packages/oar/src/runtimes/*）。
- AA connector 的 supervisor/state_cache/switch_fence 细节与 desktop-workbench 的 timeline UI（本次只读了 web-next 的 event buffer/子 agent 分组与 server 写缓冲/恢复）。
- AnywhereAI 节点端对 OAR 事件的转发实现。
