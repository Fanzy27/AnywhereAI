# 总管桥接：集成点核实（G4）

核实对象：DS-Bot `ds-bot` 0.3.8（Apache-2.0）、DSH `0.2.2-rc.1`（MIT）。参考仓库路径写作 `<REFERENCE_REPOS>/DS-Bot/ds-bot/...`、`<REFERENCE_REPOS>/deepseek-harness/...`（只读）。
证据都来自源码；标「已跑」的另有 `demo/run.mjs`（真实 dsh + ds-bot + mock 模型，见 `README` 段末尾的输出）。

状态词：**CONFIRMED** 与设计一致；**WRONG** 与设计不符；**UNVERIFIED** 没有源码或运行证据。

## 1. 逐点结论

### (a) 插件如何声明/加载；ds-bot 怎样给 Chief 注册工具
| 事实 | 证据 |
|---|---|
| DSH 插件 = ESM 模块导出 `name`、`inject`（所需服务）、`apply(ctx, config)`。ds-bot 的入口 `plugin.js` 在 `apply` 里才 import 实现 | `ds-bot/plugin.js:8`（`export { name, inject }`）、`:10`（`apply`）、`src/host/entry.js:4`（`inject = ['llm','tools',…]`） |
| 打包成 bundle：`package.json` 里 `dsh.bundle.patch` 指向 `cordis.patch.yml`，补丁 `insert` 一行 `{id, name}`；profile 的 `dsh.profile.bundles` 按顺序列出 bundle | `deepseek-harness/docs/user/develop/basic/publish.md:13,42`；ds-bot 自己 `cordis.patch.yml:1-8`；已跑（`@anywhereai/agents` 作为第 4 个 bundle 被加载） |
| ds-bot 把所有模块按固定顺序 `install(rt)`；`rt` 是私有对象，**不通过 ctx 暴露**，外挂插件拿不到 `rt` | `ds-bot/index.js:66`（`MODULES`）、`:72` `createRuntime`、`:76`（`rt = { ctx, … }` 局部变量） |
| Chief = 第一个 Main Bot，名字来自 `config.mainName ?? 'Chief'`；记录在 `state.json` 的 `mainBotIds` 与 `bots[id]`（`sessionId` 为当前聊天片段，`openParts[]` 为并行片段） | `index.js:~88`（`mainName`）、`src/host/store.js:485`（`isMain`）、`:546-558`（`chatOwners` 建索引）；已跑（真实 state.json 结构） |
| 团队工具（`list_bots`、`message_bot`、`stop_bot`…）是 `rt.teamTools.push(defineTool(...))`，在**每个 Bot Session 的 agent 作用域**里 `agent.ctx.tools.register(def)` | `src/host/tools.js:123`（`list_bots`）、`:251`（`message_bot`）、`:388`、`:972-1041`（`shareBotTools`） |
| **外挂插件也能给某个 agent 作用域加工具**：`agent.ctx.plugin(plugin, config)` 在 agent 自己的上下文里挂插件（ds-bot 自己就这样挂 MCP） | `src/host/capabilities.js:327` |

状态：「ds-bot 本体不改，用外挂 dsh 插件」**CONFIRMED**。「必须改 `tools.js` 的 `rt.teamTools` 才能让 Chief 有 `agent_*`」**WRONG**（见 (b)，MCP 走 agent 作用域，不进 `teamTools`）。

### (b) MCP（HTTP）能否经配置挂给某个 Bot；工具名前缀
| 事实 | 证据 |
|---|---|
| `@deepseek-ai/dsh-mcp-client` 支持 `transport: streamable-http`，字段 `url`、`headers`（可放 `Authorization`）、`failOnStartupError`、`reconnect.*`、`toolCallTimeoutMs`、`toolLoading` | `deepseek-harness/packages/mcp/mcp-client/README.md:44-72` |
| 工具名 = **`mcp__<serverName>__<rawName>`**；`serverName` 须匹配 `[A-Za-z0-9_-]{1,32}`；同一注册作用域内重名则后者加载失败；不同 server 同名工具共存 | 同上 `:58`、`:86`、`:89`；已跑（Chief 实际看到 `mcp__anywhere__agent_list` 等 16 个） |
| ds-bot 用「每 Bot 挂载」：`agent.ctx.plugin(<mcp-client>, {transport,serverName,url,headers,failOnStartupError:true})`，插件通过 `ctx.get('loader').import('@deepseek-ai/dsh-mcp-client')` 取得 | `capabilities.js:259-269`、`:287`、`:327` |
| 全局方案（`dsh-mcp-manager` 的 `config.servers`）对所有 Agent 生效；ds-bot 的 Bot 会话也会得到，**无法只给 Chief** | `packages/mcp/mcp-manager/README.md:36-80`（Host-global plane） |

结论：用**每 agent 挂载**（只挂 Chief），前缀固定为 `mcp__anywhere__`。设计文档 §9.2 的「前缀规则未核实」→ 现 **CONFIRMED** 并写入 `super-agent-tools.md` 的建议见本包报告。设计里「`dsh-mcp-client` 配置层声明（非代码）」**部分 WRONG**：按 Bot 只挂 Chief 需要代码（`agent/created` 里调 `agent.ctx.plugin`），纯配置只能全局。
注意：ds-bot 自带的 `capabilities`（状态里 `bot.capabilities` + 设置页的 MCP 库）也能给 Bot 挂 MCP，但密钥走 ds-bot 自己的 secrets 库、且 token 会落在 `state.json`；本包不用它。

### (c) 每轮上下文注入；是否缓存安全
| 事实 | 证据 |
|---|---|
| `agent.inject(message)`：入队到「下一次 pre-step」，**不唤醒**，空闲 agent 不动；可能错过已 claim 的那一步；**只能追加，没有「替换同一块」** | `deepseek-harness/packages/core/agent/src/runtime-types.ts:260-271`；`docs/cookbook/adding-a-tool.md:50` |
| 更合适的钩子：`ctx.on('agent/pre-step', async ({agent,messages,turn,step,signal}, next) => …)`，瀑布式，可返回 `{...decision, messages:[...decision.messages, extra]}`；ds-bot 自己的时间注入就是这样做的 | `runtime-types.ts:351`；`agent-loop/src/agent.ts:302-312`（调用点）；`ds-bot/src/host/time-context.js:18-47` |
| 注入内容进入会话日志成为 user message（带 `source.kind`），**追加式**；system prompt 与 tools 不变，前缀缓存不受影响。只有「内容变了才注入」才不会无谓增长（`BoardInjector` 用哈希+ETag 做到） | `time-context.js:33-45`（同款模式）；`demo` 里 mock 日志：同一个 board 第二轮没有再出现 |
| `source.kind` 需要是已声明的 MessageSource；ds-bot 自己用任意 kind（`'ds-bot-time-context'`）也被接受 | `time-context.js:3`；已跑（`anywhere-digest` / `anywhere-event` 被接受并出现在模型输入里） |

结论：设计 §3.7 的「`agent.inject` 追加、同块替换未核实」→ **CONFIRMED（只能追加，无替换）**；本包因此选 `agent/pre-step` + 内容变化才注入。设计里的「**不进 system prompt 以保缓存**」**CONFIRMED**。已知代价：每次看板变化会在历史里留一条 user message（≤2.5k 字），不是原地更新；长会话里看板历史会累积，靠 ds-bot 的分段/压缩（`parts.js`）回收。

### (d) 回合结束钩子（设计补丁 #2）
| 事实 | 证据 |
|---|---|
| `ctx.on('session/event', (session, event) => …)`，事件含 `turn/start`、`assistant/message`、`tool/call`、`turn/end`（`event.data.reason.kind`） | `ds-bot/src/host/turns.js:828`、`:869`、`:1102`、`:1118`、`:846`；`deepseek-harness/packages/session/session-projection/src/index.ts:309` |
| 另有 `agent/turn-stopping`（回合将要结束，可 `steer` 反对）与 `agent/status` | `runtime-types.ts:418`；`ds-bot/src/host/feed.js`（`agent/status`） |

结论：「回合结束钩子要补丁」→ **WRONG（不需要）**：外挂插件订阅 `session/event` 即可，已实现 `TurnCollector`（`src/turns.ts`，单测通过）。**未验证**：把它接到真实 hub 的哪个上报端点（hub 侧未定义）；已留 `onTurnEnd` 接口。

### (e) `state.json` 任务看板能否只读镜像
| 事实 | 证据 |
|---|---|
| 文件在 `<DSH_HOME>/bot/state.json`；ds-bot 原子写（临时文件 + 改名）、持有 `state.lock`；外部修改会被它当成「外部编辑」去 adopt，**写入会引发 ELOCKLOST/adopt 流程** | `store.js:435-456`（写）、`:321-335`（外部改动处理） |
| ds-bot 的「任务」其实是**群聊房间上的任务**（`room.tasks`），不是个人待办；Chief 私聊里没有等价的全局任务板 | `src/host/tasks.js:1-6,18` |
| 只读：本包 `StateJsonLocator` 仅 `statSync + readFileSync`，只用来找 Chief 的 sessionId，并在读失败时沿用上次结果；**不镜像任何任务** | `src/locator.ts`；单测通过 |

结论：「state.json 任务板只读镜像」**部分 WRONG**：ds-bot 没有 Chief 级任务板可镜像（只有群房间任务）；core 是任务唯一来源，Chief 通过 hub 的 `task_*` MCP 工具和每轮看板拿到任务，**不需要读 state.json 任务**。读 state.json 仅用于定位 Chief，且应视作**非公开格式**（`version` 字段会变）→ 见「需要决策」。

### (f) 从外部事件唤醒 Chief（向其会话注入消息）
| 事实 | 证据 |
|---|---|
| 内部路径：`resolveAgent(sessionId)` → `agent.followup(createUserMessage({content, source}))`（空闲时开新回合，运行中排队） | `delivery.js:9-14,133`、`channel.js:686`；`runtime-types.ts:252` |
| 本包：`ctx.get('sessionController').resolveAgent(id)`（与 `delivery.js:10` 同一服务，`inject: ['sessionController']`）+ `agent.followup(...)`，`source.kind='anywhere-event'`，已跑（SSE 事件触发了一轮 Chief 回合，mock 模型收到唤醒文本并回复） | `src/dsh-adapter.ts`；demo |
| 另一条对外路径：`POST /api/bot {endpoint:'send', payload:{sessionId,text}}`（给 Chief 当用户消息，来源是 `user`，会被当成用户在说话）；设备节点用它做不了「事件」语义 | `channel.js:707-719` |

结论：设计 §9.1 写「MCP 工具无法 `agent.inject`，需 Hub 事件另走 `message_bot`/唤醒通道」→ 唤醒通道 = 本包 SSE 订阅 + `followup`，**CONFIRMED 可行**，**不需要** `message_bot` 反向。需注意：`followup` 不带 ds-bot 的 `SOURCE_KIND`（`delivery.js` 的 Bot 间信封），所以 ds-bot 不把它当「Bot 间请求」处理（无 reply 路由、无交换账本）；Chief 的回答**只留在 Chief 自己的聊天里**，不会自动回到 hub。**需要决策**：是否要把 Chief 的回合文本回报给 hub（见 (d) 的 `onTurnEnd`）。

## 2. 补丁需求（设计「至多 4 个加法补丁」）
| # | 设计里的补丁 | 结论 | 证据 |
|---|---|---|---|
| 1 | 工具白名单/改名（`rt.teamTools` 过滤） | **不需要**。hub 工具走 MCP，不进 `teamTools`；`message_bot/list_bots` 照旧保留给服务器 Bot，提示词里写明区别即可（提示词属于 Chief 的指令，不是补丁） | (a)(b) |
| 2 | 回合开始/结束钩子 | **不需要**。`agent/pre-step`、`session/event` 已足够 | (c)(d) |
| 3 | 服务器 Bot 摘要上报 | **不需要补丁**；用 `TurnCollector` + hub 端点。hub 端点未定 → 接口已留 | (d) |
| 4 | 无 UI 的 `forkAsk` / `askSnapshot` | **不需要补丁**。`POST /api/bot` 已有 `side-new` / `side-ask`（私聊快照问答，不写入会话，群聊拒绝），设备节点用已钉死的 host API 即可；返回结构读 `side` 卡片（`side.js:255-300`）。**未验证**：`side-ask` 返回/轮询答案的完整形状没有跑通 | `channel.js:732-748`、`side.js:25,255-300` |

结果：**0 个 ds-bot 补丁**。`platform/agents/patches/` 为空（保留目录）；`docs/upstream-patches.md` 增加一条「本阶段无补丁 + 证据」的说明。

## 3. 设计假设总表
| 设计假设 | 状态 |
|---|---|
| 外挂 dsh 插件 `anywhere-bridge` 不改 ds-bot 源码 | CONFIRMED |
| MCP 为主；hub 工具在 dsh 里显示为 `mcp__<server>__<tool>` | CONFIRMED（已跑） |
| MCP 能「只挂给 Chief」并「纯配置完成」 | 前半 CONFIRMED（按 agent 挂），后半 WRONG（需代码，配置只能全局） |
| `agent.inject` 可注入看板且保缓存 | CONFIRMED，但只能追加、无替换；本包改用 `agent/pre-step` |
| 需要补丁 #1（工具白名单） | WRONG |
| 需要补丁 #2（回合钩子） | WRONG |
| 需要补丁 #3（摘要上报钩子） | WRONG（`session/event` 即可） |
| 需要补丁 #4（无 UI 侧问） | WRONG（`side-new/side-ask` 已在 `/api/bot`），完整往返 UNVERIFIED |
| state.json 任务板只读镜像 | 部分 WRONG（无 Chief 级任务板；只读 state.json 仅用于找 Chief） |
| 事件唤醒 Chief 走 ds-bot 现有入口 | CONFIRMED，但用 `sessionController.resolveAgent` + `agent.followup`，来源不是 ds-bot 的 Bot 间信封 |
| Chief 的最终回答可回报 hub | UNVERIFIED（`TurnCollector` 已产出，hub 端点未定） |
| 真实模型下的行为（工具选择、看板对质量的影响） | UNVERIFIED（只用 mock 模型） |

## 4. 实现与 hub 的接口假设（hub 侧并行开发中，需对齐）
- `POST|GET {hub}/api/v1/mcp`：streamable HTTP，`Authorization: Bearer <agent token>`。
- `GET {hub}/api/v1/chief/board`：`200 text/plain` 或 JSON `{text|board|markdown}`；可带 `ETag`，支持 `If-None-Match`→`304`。≤2.5k 字由 hub 控制，桥接再按 2.5k 兜底截断。
- `GET {hub}/api/v1/chief/events`：SSE；`id:` 单调，重连带 `Last-Event-ID`；`data` 为 JSON `{type|kind, text|summary, session?, agent?, device?, task?}` 或纯文本；`ping/heartbeat/hello` 事件被忽略。字段名可改，只改 `src/events.ts`。
