# DSH / DS-Bot 适配核查（2026-11-21）

## 1. 做了什么与来源

本次核查本地工作树、阿里云当前发布版本、systemd 进程、已安装依赖、真实 Core REST/MCP 和已有 Chief 时间线。生产侧只读，没有新增模型请求、重启服务或修改用户文档。没有 commit，没有编辑仓库 `AGENTS.md`。

**结论：当前已部署的 Super Agent 确实基于真实 DSH + DS-Bot；适配尚未覆盖 v1.3 的全部能力。**

来源与路径：

| 模块 | 实际实现 | 来源 |
|---|---|---|
| 总管运行时 | `agents/runtime/host.mjs` 用 DSH `runProfile()` 加载 `dsh-base`、`dsh-web-app`、`ds-bot`，从 DS-Bot 状态找 Chief | DSH / DS-Bot 依赖，平台启动接线自写 |
| 平台桥接 | `agents/src/plugin.ts`、`dsh-adapter.ts`、`bridge.ts`：Chief 作用域 MCP、pre-step 看板、SSE → `followup()` | 参考已公开的 DSH / DS-Bot 钩子，平台插件自写 |
| 时间线 | `agents/runtime/device.mjs`、`projector.mjs`：真实 DeviceNode WS、DSH 流式与持久事件映射为平台 draft | 自写适配，Core 分配 seq |
| 桌面 DSH 宿主 | `desktop/src/dsh-host.cjs`、`node/src/dsh/host.ts`：子进程、cookie、`/api/bot`、feed | 参考 DS-Bot 进程模型，TS 重写 |
| 前端 | `web/src/features/chat/*` 为平台自己的 React 对话界面 | 不是直接装载 DSH 原生聊天组件 |

## 2. 已验证：命令与实际输出

开发命令先前置独立 Node 24，不改系统 Node：

```sh
cd <REPO>/platform/agents
export PATH=<REPO>/data/spike/dsh-host/node24/node_modules/.bin:$PATH
node --version
npm test
npm run typecheck
```

实际结果：Node `v24.22.3`；**30 PASS / 0 FAIL，6066.106542 ms**；typecheck 退出 0。测试覆盖看板变更、SSE 重连、自唤醒过滤、投影去重、失败结果、IPC 超时及子进程清理。其中桥接使用测试宿主/假中枢，不能将这 30 项当成完整生产闭环测试。

生产检查通过已有 SSH 登录执行以下只读检查（凭证在服务器内读取，不输出原值）：

```sh
ssh <SERVER> 'systemctl show anywhereai-chief -p MainPID -p ActiveState -p SubState -p NRestarts'
ssh <SERVER> 'readlink -f /opt/anywhereai/chief/current'
# 读取安装包 package.json 的 name/version；用服务器内凭证请求真实 API：
# GET /api/v1/agents
# GET /api/v1/sessions
# GET /api/v1/sessions/:id/events?after=seq:N&limit=500（分页）
# GET /api/v1/sessions/:id/digest
# GET /api/v1/chief/board
# GET /api/v1/chief/events?wait=false
# POST /api/v1/mcp，tools/list（只读工具清单）
```

| 检查 | 实际结果 |
|---|---|
| `anywhereai-chief` | active / running；父 PID 169002，真实 `--expose-internals …/runtime/host.mjs` 子 PID 169010；systemd 当前运行实例自 2026-11-21 12:44:35（上海时间）启动 |
| 已安装运行时 | DSH `0.2.2-rc.1`、DS-Bot `0.3.8`、DSH MCP client `0.2.2-rc.1`、官方 DeepSeek API 插件 `0.2.2-rc.1` |
| 真实 Agent 注册 | `id:chief`、`kind:super`、`engine.runtime:dsh`、在线；已有会话 engineRef 指向 DS-Bot Chief 的真实 session ID |
| 模型配置 | 官方 DeepSeek；部署配置 model ID 为 `deepseek-flash`、Bot 模型引用为 `deepseek-official/deepseek-flash`；密钥存在；本次未新调用 API 核验模型版本别名 |
| 历史真实回合 | 分页读取时共 1061 事件，seq 从 1 严格连续；4 个完成回合，1006 个 text_delta，9 个工具调用；摘要簿 4 条、turn 为 0–3 |
| 历史 MCP 调用 | 已出现 `agent_list`、`doc_list`、`doc_read`、`doc_write` 等真实工具调用与结果 |
| 文档写入与撤销 | 既有测试文档 revision 1 为 Chief 创建，revision 2 为 UI revert；当前 GET 404 是已撤销新建文档的正常结果，不能当作写入丢失 |
| MCP 清单 | 21 个平台工具，包括 6 个 doc 工具、Agent/会话/任务工具和 chief_board |
| 看板 / 事件 | 看板 1122 字；事件轮询返回真实 device_online、device_offline、turn_done；查询时 ring 内 6 条 |
| 原生持久化 | 存在 Chief 的 `session.v4.jsonl.zstd`、投影缓存、Bot 记忆与快照 |
| 日志 | 检查的 Chief journal 共 40 行，当前发行的模型 Key、Agent token、配对码原值命中 0；历史存在 `E_CHIEF_RUNTIME_START`，systemd NRestarts=2 |
| 隧道 | 服务器没有此前 18899 反向隧道监听；Core 和 Web 仍为各自回环监听 |

上述数据是检查时快照，用户继续对话会推进 seq。真实回合为读取已有记录所得，本次没有新增测试对话。

## 3. 未验证 / 已知缺陷

### DEFECT 1：Chief 的提问与审批未完成平台往返

证据：`agents/runtime/device.mjs` 中 `pendingRequests: () => 0`、`answer: async () => false`；host IPC 只提供 bind/send/stop/state；projector 没有 `app_request` / 问题卡映射。已部署 bundle 也包含相同实现。

最小复现路径：Chief 调用 DS-Bot `ask_user`，用户期望在平台审批/问题 dock 看见卡片并通过 `/sessions/:id/answers` 回答。当前不能由该适配器完成真实回答。DS-Bot 自身支持 `answer-question` / `approval-answer`，这些尚未桥接。**本次未在生产触发问题卡，结论来自源码检查。**

### DEFECT 2：重启后未自动重新绑定 Chief 时间线

证据：runtime AgentEntry 传 `eagerResume:true`，但 `node/src/node.ts` 的 AgentEntry 没有这个字段，也没有消费这个字段的代码。`restoreSessions()` 只恢复 metadata，`session` 为 undefined；runtime 只在 active 存在时转发 DSH 事件。

最小复现路径：持久 Chief 会话存在 → 重启运行时 → 还未有用户 send/open → 外部事件唤醒 Chief。此时原生回合可能运行，但没有平台 active projector，回报会被跳过。应在接受唤醒前恢复真实会话绑定。**本次没有重启生产服务复现。**

### DEFECT 3：模型提供方的用户配置尚未接到服务器 Chief

证据：host 启动代码固定注册 DeepSeek 官方插件及 provider 名，只允许环境变量改变 model/baseURL/key。桌面 `configureModel()` 保存另一份本机模型配置，没有控制服务器 Chief 的 API 接线。

预期：按 v1.3 §6.1，用户可为总管独立选择 DeepSeek、Anthropic、OpenAI 兼容或自建网关；Core 管理统一提供方配置。当前固定 DeepSeek 只是部署实例的实现限制。**用户自配提供方符合设计，不属于设计偏离。**

### DEFECT 4：桌面本地 DSH Bot 没有完整注册链

证据：桌面运行时 manifest 不携带 DSH / DS-Bot；`AA_DSH_INSTALL` 缺失时宿主不可用；`enableAgents()` 仅允许 Claude/Codex。`dshStart()` 只启动宿主，没有把它的 Bot 转成可供 Core 打开会话的 AgentAdapter。

最小复现路径：全新安装 → 选择本机 DSH Bot。当前不能仅靠标准安装包完成运行时安装、Bot 注册及真实会话。宿主能力代码存在，不能等同于产品已经提供完整本地 Bot。

### DEFECT 5：Chief 文档写入未追加到真实会话时间线

证据：`server/core/src/chief/doc-tools.ts` 调 commit 时不传 emit；写入 session 为 token namespace，也没有绑定当前真实 Chief 会话。历史成功文档创建的 `doc_written` 事件数为 0。

预期：文档修订成功后，其变更应进入实际 Chief 会话，Web 能按 seq 补发。当前修订与变更集实际落库、可撤销，但这个时间线通知缺失。

### DEFECT 6：单 Chief 固定 session 适配未覆盖 DS-Bot 的多 Bot / 分段

证据：runtime 只比较消息 `id === chiefId`，chiefId 启动后固定；open 不同平台 session 会抛 `E_CHIEF_ALREADY_BOUND`。DS-Bot 的子 Bot、新 chat part 等没有注册/映射回平台。

预期：Chief 可在服务器创建专职 Bot，其回合与子智能体关系在平台可见；长期分段后 Chief 的新 session 仍能回报。**本次未生产触发分段或建新 Bot。**

其他未验证：本次没有启动 UI 做流畅性测量，没有触发新的跨设备派活/完成唤醒；检查时两台已注册 Mac Codex 设备均离线。Chief 宣告 `fork:none`、`ask:[digest]`，DS-Bot side/fork 尚未接到这个 runtime。完整工具目录中的 device_*、proposal_*、通知等也尚未在真实 Core tools/list 出现。

## 4. 偏离设计之处及原因

运行时身份符合 v1.3：服务器 DSH + DS-Bot Chief；设备连接仍走已定的一条 WebSocket，Core 保持事实来源。上述缺陷属于未完成的适配，不应改写成已实现的设计决策。前端仍是平台自写 React 界面，也不能据此声称已获得 DSH 原生 UI 的全部行为。

## 5. 需要决策的问题

用户已经授权按 v1.3 实现、自配模型及记录必要决策，无需重新确认。先完成原生问题/审批、启动恢复绑定和统一提供方接线，再扩展多 Bot/分段；此顺序是工程修复优先级，不改变产品设计。

## 6. 对他人文件的改动

本次仅新增此核查报告。没有修改运行时代码、服务器配置、依赖、用户文档或 `AGENTS.md`。本地工作树的 host 比服务器多了失败启动时 `runningApp.shutdown()` 清理代码；服务器尚未包含该本地修改，不能把本地源码检查当作当前部署完全一致的证明。

## 7. 下一步建议

按 DEFECT 1–3 优先完成接线，增加真实 DSH/DS-Bot + 假模型 + 真实 Core 的隔离集成测试，特别覆盖问题卡答案、重启后外部唤醒、自唤醒过滤、文档事件以及分段 session 切换。随后用在线 Mac 节点验证派活 → 完成 → Chief 验收 → 文档写回闭环；最后独立测量 Web UI 的长流式渲染。

## 2026-11-21 修复后的复核（晚间）

上文为修复前快照；以下以最终源码、隔离集成和新部署为准。

| 原编号 | 现状 | 实际证据与边界 |
| --- | --- | --- |
| DEFECT 1 原生问题/审批往返 | 已修复 | 真实 DSH/DS-Bot + Core/PG/WS + 假 provider 9项通过；服务器真实 DeepSeek ask_user→快照→REST答案→一次 app_resolved→“答案已收到”通过，首答202/新键重复409/同键重放202 |
| DEFECT 2 重启后未绑定 | 已修复 | DeviceNode消费eagerResume，adapter保存绑定前事件并仅重放一次；42项Agent测试；服务器重启后Chief真实原生事件继续写入同一平台session |
| DEFECT 3 提供方固定 | 部分已修复 | runtime增加原生pi-ai提供方配置，桌面API-first保存并实际驱动DSH；OpenAI-compatible假provider和Anthropic假provider均真实运行。服务器实例继续官方DeepSeek。服务器用户界面的统一提供方配置/远程热切换未验收 |
| DEFECT 4 桌面缺DSH注册 | 已修复并验证本机 | 固定DSH/DS-Bot/runtime安装闭包，真实Electron/Core/WS/DSH配置助手9项通过，原生文件读写→Core修订/事件通过；签名DMG和其他OS未验收 |
| DEFECT 5 文档未进会话 | 原生文件路径已修复 | 真实AA_VAULT、原生工具观察→core.vault.observe→agent commit→timelineSink；生产native文档修订1、doc_written seq2306、changeset真实撤销通过。旧兼容doc_write工具的session绑定仍属于旧接口缺口 |
| DEFECT 6 固定Chief/分段 | 多session适配已实现，完整能力待验收 | 普通Bot、worker原生消息、多会话路由、binding分段更新、子任务事件有42项测试；长期自然分段/多Bot真实模型闭环未独立跑。DS-Bot Bot会话禁止纯DSH subagent/workflow，尚需接纯DSH根会话才能宣称全部原生子智能体能力 |

新增修复：即时重复答案在native已经答完而timeline尚未到达时，设备返回accepted:false，Core此前返回202；现改409 E_CONFLICT，有真实socket定向测试。迟到快照从所有pending IDs取真实request，跨历史窗口仍保留选项、多选/自由选项/秘密输入。后台worker在首个token前即渲染，并在root turn结束后继续显示running直到task.end。

Markdown工作区具体实现和边界见 `markdown-vault.md`。不再通过doc工具限制模型；普通.md文件是原生编辑界面，invalid和冲突保留，Core接受修订保持统一校验/版本/同步。服务器Core与Chief共享受控Vault组；只授予父目录穿越权限，不开放Core数据库；systemd掩码问题通过镜像显式权限及原生创建者赋权解决。DSH管理服务、Core和Web继续回环；没有端口转发。

最终验证：Core163 PASS（25.763s）、node56 PASS/1 SKIP（10.060s）、protocol159 PASS（0.569s）、docs88 PASS（0.218s）；agents42 PASS（6.461s）；Web tsc/i18n/build退出0、live-api56 checks、live-integration23 checks；CLI Socket smoke33 PASS（15.385s）；真实DSH/Core原生集成9 PASS（12.439s）；桌面9 PASS（21.868s）；实际Web+Core+WS/SSE浏览器4 PASS（17.509s），180段长流423帧间隔样本，P95=16.7ms/max=16.8ms，完成块DOM保留、无危险URI、GFM/TeX通过、renderer errors=0。无模型延迟/其他OS帧率声明。命令在e2e/README；生产证据在native-production-results.json及live-chief-development.md。

本次不commit、不编辑AGENTS。最新源码按本机编译上传，服务器不做构建；原有FNS/nginx服务保持active。

## 2026-11-22 删除旧接口与公网 IP 直连

Core的doc_list/doc_read/doc_search/doc_history/doc_validate/doc_write六个MCP工具及doc-tools实现已删除；真实HTTP检查tools/list无doc_*，调用返回E_UNSUPPORTED_METHOD。原生Markdown/Core集成9项通过。服务器实际清单不再暴露文档MCP；历史调用仍保留为历史。

服务器按用户自己的IP或域名连接，不依赖SSH转发。公网IP已使用公开受信任的ACME shortlived证书，nginx443提供Web/REST/SSE/WSS，Core继续回环。每6小时自动续期检查并reload；真实桌面改为HTTPS公网直连，总管及本机DSH在线。配对及模型密钥经原生safeStorage加密保存，未恢复SSH转发。
