# DSH 适配决策（2026-11-21）

用户授权按产品需求自行决定，以下为本轮接线决策；不修改上游 DS-Bot。

1. **原生 Markdown 为模型接口**：系统提示传入真实 `AA_VAULT` 路径；DSH 原生 fs/终端工具维护 `.md`，后台 Core 负责接受修订、校验、同步与错误反馈。每个新 Bot 都追加同一工作区说明，避免只有 Chief 知道路径。按用户要求删除旧 doc MCP 工具，原生 Markdown 为唯一模型文档入口。
2. **非阻塞问题不冒充阻塞审批**：DS-Bot `ask_user` 会结束当前轮并等待下一轮答案。平台 `persistent:true` 保留问题到回答/取消，真实 options、multiSelect、allowCustom 原样映射。多选沿既有 string map 传 JSON 数组，native answer 转 labels 数组。
3. **平台完成答案由 Node 宣告**：host 只完成原生 answer-question/approval-answer；适配器在自己回答期间不因 native state 移除卡片先发 cancelled，Node 在真实成功后发 app_resolved；Core 拥有幂等。外部原生界面已关闭的问题用 cancelled 明确结束，不伪造平台用户答案。
4. **动态会话分段保留平台身份**：bot 的 native sessionId 变化时 IPC binding 更新映射，不另创建平台人类会话。旧分段仍保留历史；新分段的原生 seq 单独投影。由该 Bot 创建的 worker 原生输出进入父平台会话 agentPath 分组；早于状态快照的 worker 流最多暂存 512 帧/64 session，超过边界需另做恢复验收。
5. **普通 DSH 与 Chief 分开运行（2026-11-22）**：`AA_DSH_ROLE=agent` 转入 `ordinary-host.mjs`，只加载 DSH base/web-app 和上游 standard preset，用 `sessionController.create/resolveAgent/prompt/cancel` 管理原生根会话。每个平台会话绑定独立原生 id；普通 DSH 不加载 DS-Bot，不注入 Chief 任务身份或 MCP 派活。Chief 仍是 DS-Bot 0.3.8，其长期 Bot 协作复用 create_bot/message_bot，上游 subagent guard 保留。普通 DSH 的真实子智能体执行与父会话完成交付已经单独验收。
6. **用户提供方直接交给原生 DSH**：官方 DeepSeek保留；Anthropic/OpenAI兼容由 pi-ai profile驱动，同一真实运行时不固定某提供方。密钥只引用环境变量，profile只存key变量名、模型与endpoint；普通本机DSH无需agent-scope Chief token。模型接口和数据服务仅回环运行，不创建公网端口或SSH转发。
7. **交付唤醒传真实结果**：Chief feed 保留 replySummary，receipt reply_to:user 不自动唤醒Chief，recipientSessionId匹配平台Chief后才送。平台Core负责落库派活和完成交付；runtime不重复发送worker任务。
8. **原生问题/审批由平台答复**：普通 DSH 的 `user-questions/request`、`approval/request` waterfall 在浏览器答复器之前注册，只有平台拥有的原生根会话可由平台回答。原生多题、选项、multiSelect、header、detail 和 intent 保留；问题阻塞当前工具，答案回原生 `{answers:[{id,selected,custom}]}`。审批只有 allow_once/deny，拒绝伪造 allow_always；停止/断进程取消未回答请求。Chief 的非阻塞 DS-Bot ask_user 仍采用 persistent 卡，不混用 API。
9. **权限随平台会话传给原生 DSH**：read/write/full 分别映射 read-only/workspace-write/danger-full-access；额外可写根仅显式 Markdown Vault。DSH 的 approval policy `never` 表示拒绝每次升级，并非自动批准；保留 `ask` 使文件以外的特权工具仍按原生审批语义工作。
10. **子会话发现和执行各有一次事件**：`subagent/catalog` 只创建路由并发 session_linked，真正 subagent/start/end 才发配对 task_started/task_ended，避免同一子任务重复开始；发现前的流帧在路由建立时按到达顺序重放。真实运行验收要求恰好一对任务生命周期、一个链接、child text 带 agentPath，不能用“至少一个事件”掩盖重复。

验证：`AA_DSH_INSTALL=<PINNED_DSH_INSTALL> node --experimental-strip-types agents/scripts/native-integration.mjs`（Node24 PATH 前置）13 PASS / 0 FAIL，11,832 ms；`npm test --prefix agents` 46 PASS / 0 FAIL，6,540.166458 ms。隔离 HOME/DSH/Vault/embedded PG，模型服务是假提供方；退出确认 runtime ESRCH、无测试目录进程、临时目录删除。原生 timed/continued 问题、teammate/workflow 的全部组合与长期历史重启恢复尚未分别验收。
