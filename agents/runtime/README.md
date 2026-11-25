# DSH 与 Chief 运行时

`host.mjs` 启动固定版本的 DSH + DS-Bot；`device.mjs` 把 Chief 注册为真实设备上的 `kind: super` Agent，并用 DeviceNode 的同一条认证 WebSocket 上报会话事件。MCP、看板和事件唤醒由 `anywhere-bridge` 挂载，核心仍是文档、任务和会话的唯一事实来源。

`AA_DSH_ROLE=agent` 使用独立的 `ordinary-host.mjs`：原生 DSH base/web-app、standard preset、独立根会话与原生 subagent；没有 DS-Bot、Chief 身份或 Chief MCP。`AA_DSH_ROLE=chief` 保留改造后的长期 DS-Bot Chief。两者共用平台 IPC、事件投影、答案和原生文件观察器。

源码来源：DSH / DS-Bot 为运行时依赖，插件、IPC、投影与设备编排为本项目自写集成。未修改 DS-Bot 上游源码。

## 准备与启动

在 `platform/` 使用独立 Node 24，先准备安装好固定依赖的目录；输出必须是新目录：

```sh
export PATH="<SPIKE_NODE24_BIN>:$PATH"
AA_DSH_INSTALL=<PINNED_DSH_INSTALL> node agents/runtime/prepare.mjs <NEW_PAYLOAD_DIR>
```

服务器只解压并运行，不做编译或 Docker 构建。通过受保护的环境配置设置 `AA_HOME`、`ANYWHERE_HUB_URL`、`ANYWHERE_AGENT_TOKEN`、模型提供方参数；首次配对额外设置 `AA_PAIR_CODE`。具体模型 id 以提供方真实目录为准，UI 的名称与 API id 分开。密钥不能写进命令行参数、日志或提交到仓库。

```sh
cd <PAYLOAD_DIR>
node runtime/device.mjs
```

DSH 的管理服务只监听回环地址；运行时不创建公网监听或 SSH 转发。模型提供方本来就支持用户配置。

## 恢复约定

- Node 持久化的 Chief 会话需要在启动时主动恢复 adapter 并绑定 DSH；只有元数据恢复不足以接收事件唤醒产生的输出。
- Chief 自己的 Core session id 必须提前进入 `ownSessionIds`，避免自己的回合结束再唤醒自己。
- IPC 调用有时限。已经发送的 `send` 若断开或超时，结果是 `E_OUTCOME_UNKNOWN`，禁止自动重新投递。
- DSH 流式 frame 按 attempt/index 去重；最终已落盘消息只补充相同前缀后的后缀。冲突给 `E_DSH_STREAM_MISMATCH`，不拼接两个不一致答案。
- DSH `user/message` 的 data 本身就是 UserMessage。看板、时间、指南注入不冒充用户输入；`anywhere-event` 保留自动化来源。
- `blocked`、错误、输出上限或未知结束不能报告成功；失败载荷符合协议 `TurnOutcomeSchema`。
- 宿主退出后停止整个设备单元，由进程管理器恢复；不能让设备继续在线却没有真实 Agent。
- 退出先请求宿主优雅停止，超时依次 SIGTERM / SIGKILL，并等待进程退出。

## 验证与待完成

```sh
cd platform/agents
npm test
npm run typecheck
```

本阶段已有真实 IPC 子进程的启动超时、发送结果未知、崩溃与清理测试，以及协议投影的原生载荷、去重、工具失败、冲突和结束状态测试。实际服务器上的模型、MCP 和回合闭环由部署验收覆盖，不能用投影单测代替。

本轮已经接入 DSH `ask_user` 与审批卡到统一 `app_request` / `node.session.answer`，具体原生语义和真实验收命令见下节。浏览器帧率和完整模型提供方组合仍需分别验收。

## 原生问题、审批与多会话（2026-11-21）

`createDshAdapter({ channel, DraftEmitter, model, role })` 是服务器和桌面共用的薄适配。`HostChannel.onMessage()` 转发原生事件；IPC `open`、`send`、`answer`、`stop` 以 `platformSessionId` 隔离会话。Bot 切换到新的长期会话分段时，`binding` 更新 engineRef，平台会话不因此丢失回报。`subagent/catalog` 和原生 start/end 映射子会话及任务事件，PTC 子调用、压缩、失败保留。

DS-Bot 的 `ask_user` 在当前轮结束后等待答案，平台用 `persistent:true` 保留真实问题、选项、多选和自填开关。多选通过既有 `Record<string,string>` 答案类型传 JSON 字符串数组，适配器转成原生 `selected` 标签数组。原生审批使用 DS-Bot `approval-answer` 的 allow/reject，平台不发明持久授权选项。通过 REST 回答后仍由 DeviceNode 发出 `app_resolved`，同一答案键由 Core 负责幂等。

真实 Markdown 路径由 `AA_VAULT` 注入系统提示，DSH sandbox 的额外可写根包含该目录，模型使用原生文件工具读取和维护 `.md`。修订与校验仍由 Core 的文件同步管线完成；旧 MCP 文档接口已删除；文档读写统一使用原生文件工具与后台同步。

提供方配置通过环境变量传入：`AA_MODEL_PROVIDER`、`AA_MODEL_PROTOCOL`（anthropic-messages/openai-completions/openai-responses）、`AA_MODEL_BASE_URL`、`AA_MODEL_ID`、`AA_MODEL_KEY_ENV` 与相应 key 环境变量。普通原生 DSH 使用 `AA_DSH_ROLE=agent`，不需要 Chief token。默认 DeepSeek 官方配置仍兼容 `DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL` 与 `AA_CHIEF_MODEL`；自配协议走 DSH 的 pi-ai 依赖，覆盖 profile 中既有的 `llm-pi-ai` 条目。

隔离真实连接测试（仅模型服务是脚本化 fake，不使用真实凭证）：

```sh
cd <REPO>/platform
export PATH="<SPIKE_NODE24_BIN>:$PATH"
npm run build
npm run build --prefix agents
AA_DSH_INSTALL=<PINNED_DSH_INSTALL> node --experimental-strip-types agents/scripts/native-integration.mjs
```

测试启动真实 embedded Postgres/Core、真实 DeviceNode WS、原生 DSH（无 DS-Bot）、回环模型服务，检查 REST 配对、原生多选问题快照、答案回放与第二次回答409、原生文件升级审批、密集时间线、独立两根会话、完整原生 AGENTS.md 读取与 write 写入经过 core.vault.observe 校验 commit 后的 doc_written、真实 subagent 执行和父会话交付、恰好一对任务开始/结束及一个子链接、凭证日志脱敏与进程清理。全部 HOME/DSH/Vault/PG 位于 `os.tmpdir()`；模型配置只含 fake key。测试输出 PASS/FAIL 表与总时长。

**原生能力边界**：固定 DS-Bot 0.3.8 的 Chief Bot 会话隐藏并拒绝 DSH subagent/teammate/workflow 工具，长期 Bot 协作使用 `create_bot` / `message_bot`。普通 DSH 已独立接入原生根会话与 subagent；本轮没有修改上游 DS-Bot guard。普通问答使用原生 `ask_user_question` waterfall，以完整多题 `{answers:[...]}` 返回；其工具 JSON 属于工具记录，前端渲染问答卡及选择结果。原生 timed/continued 问题、teammate/workflow 组合与长历史重启仍需分别验收。

实际最新验证（2026-11-22）：上述原生连接测试 13 PASS / 0 FAIL，11,832 ms；agents 单测 46 PASS / 0 FAIL，6,540.166458 ms。早期 Chief 测试曾暴露 Core 答案并发时序问题；本轮普通 DSH 同键幂等与立即第二答409通过，Core竞态修复由主任务负责。真实子智能体联调发现 catalog/start 双发任务开始，适配器已将发现链接与运行生命周期分开并添加严格一次断言。
