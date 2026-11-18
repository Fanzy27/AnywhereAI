# Agent 对话页参考报告（DS-Bot / DeepSeek Harness / 开源生态）

日期：2026-11-18。目的：给 AnywhereAI `platform/web/src/pages/chat/` 的重做提供可落地的参考。
范围：只写在代码或文档里核实过的内容；未核实的地方明确标注「未核实」。

路径缩写（后文都用这两个前缀）：
- `DSB/` = `/Users/alice/data/AnywhereAI/data/research/DS-Bot`
- `DSH/` = `/Users/alice/data/AnywhereAI/data/research/deepseek-harness`

## 0. 先看结论

1. **DS-Bot 本身不是聊天 UI 的主要来源**。它是 DSH（DeepSeek Harness）的插件（`DSB/ds-bot/package.json` 里 `keywords: dsh-plugin`，`dsh` 字段声明插件入口）。它的聊天页是「DSH 网页前端 + DS-Bot 插件覆盖层」：消息、工具行、输入框、审批卡的主体都在 DSH 的 `packages/client/ui-*` 里，DS-Bot 只在 `ds-bot/src/client/*.js` 里替换或补充（折叠长消息、队列坞、问题卡、@菜单、粘贴卡、侧栏分组）。想看真正的「Agent 对话页」，要读 DSH。
2. **DS-Bot 最值得拿的不是 UI，而是「本地 Agent CLI 适配层」**：`DSB/ds-bot/src/host/local-agents/`（约 3500 行），同时支持 Claude Code（stream-json）、Codex（app-server JSON-RPC）和 24 个以上 ACP 兼容 CLI。这正好对应 sessions.md 里的 `node.session.*` 协议。
3. **DSH 的会话是「追加式事件日志」**（`SessionEventMap`），UI 不存消息，只把事件流折叠成 Turn/Step/Tool 节点。这个数据模型和 AnywhereAI 现在的 `ChatMsg[]` 差别很大，是重做时最该先定的东西。
4. **许可证**：DSH = MIT（`DSH/LICENSE`），DS-Bot = Apache-2.0（`DSB/LICENSE`）。两者都允许拷贝改写，保留版权声明即可。但 DSH 的 UI 包强依赖其 Cordis 插件/slot 体系（`@deepseek-ai/dsh-client-ui-slots` 等），**不能整包搬**，只能抄逻辑与样式思路。
5. 开源生态里，**ACP 协议 + 官方 TypeScript SDK（Apache-2.0）是适配层的首选底座**；聊天 UI 组件库里 **assistant-ui（MIT）与 Vercel AI Elements（Apache-2.0）可直接依赖**；opcode / claudecodeui / Cherry Studio 是 AGPL，**只能参考不能拷代码**；CodePilot 是 BSL 1.1、LobeChat 是自有社区协议，同样不建议拷。

## 1. 会话页 UI

### 1.1 整体布局（DSH 的 `ui-conversation` 骨架）

骨架在 `DSH/packages/client/ui-conversation/src/client/skeleton/`：

| 文件 | 作用 |
|---|---|
| `ConversationRoot.tsx` / `ConversationPanel.tsx` / `ConversationMainPanel.tsx` | 根布局、主面板 |
| `ConversationHeader.tsx` | 头部 |
| `ConversationContent.tsx` / `ConversationSession.tsx` | 内容区、按 session 绑定 |
| `InputBar.tsx`（604 行） | 输入区（输入框、附件、模型/权限座位、发送/停止） |
| `ContextMeter.tsx` | 上下文占用显示 |
| `TodoPanel.tsx` | Agent 的 todo 面板 |
| `EmptyHero.tsx` | 空会话页 |
| `ConversationWidthControls.tsx` | 正文宽度控制 |

要点：
- 布局靠 **slot**：`conversation.chat.flow`、`conversation.chat.aside`（一个会话级的侧边挂件，如 session panel，贴在聊天框右边缘，不随滚动移动）、`conversation.composer.dock`（输入框上方的统计条）、`conversation.chat.user.before` 等（见 `DSH/packages/client/ui-chat/README.md`）。我们不需要 slot 机制，但这些「位置」可以直接当成我们的组件插槽清单。
- 右侧面板：`DSH/packages/client/ui-sidebar-right`（容器）+ `ui-sidebar-files`（文件树/预览）+ `ui-sidebar-terminal`（终端）+ `ui-sidebar-browser`（内置浏览器）+ `ui-sidebar-documentpreview`。DS-Bot 额外有 `DSB/ds-bot/src/client/right-panel.js`、`details-drawer.js`、`browser-pane.js`、`side-chat.js`、`btw.js`（旁路小聊天，方案见 `DSB/docs/plans/2026-10-21-btw.md`）。
- 滚动容器上有「回到底部」按钮和「Turn 导航栏」（`ui-chat/src/client/chat/TurnNavigator.tsx`）；导航栏在正文可用宽度 ≤ 900px 时隐藏（README Scroll ownership 一节）。

### 1.2 会话列表（侧栏）

- DSH：`DSH/packages/client/ui-sidebar`（会话列表）、`ui-session-status`（每会话的状态表）。
- `ui-session-status`（`DSH/packages/client/ui-session-status/src/client/{status,read,acknowledge,model}.ts`）：每个会话三样东西 —— 运行状态、**优先级最高的待处理交互**（审批 > 问题 > …，以 README 描述为准）、已读/未读提醒。规则很值得照抄：
  - 一轮结束（完成/失败/取消）产生「未读」；
  - 在可见且聚焦的主视图里打开该会话，渲染一帧后自动确认已读；
  - 支持手动「标为已读/未读」，状态存在 Host 内存里，多客户端共享，刷新页面不丢（Host 重启才丢）。
- DS-Bot 的侧栏：`DSB/ds-bot/src/client/sidebar.js`（1406 行）。分组规则见 `DSB/docs/plans/2026-11-04-sidebar-sections.md`：条目带 `sectionId`；组内先置顶后按最近活动；**组收起时在组头右侧汇总状态（等你/审批 `?` > 工作中绿点 > 未读点）**，最多显示 3 个小头像。这与我们 sessions.md §6「折叠后仍显示状态点」一致，可对照检查优先级（他们是 等你 > 工作中 > 未读）。
- 右键菜单、拖拽入组、窄栏（88px 头像栏）模式：见同一份方案文档。

### 1.3 消息渲染

核心在 `DSH/packages/client/ui-chat/src/client/chat/`：

| 文件 | 内容 |
|---|---|
| `MessageItem.tsx` | 用户消息 / 助手消息行，含复制、时间、pending 标记 |
| `AssistantMarkdown.tsx` | 助手 Markdown（代码围栏走 slot：`math` 流式时显示源码、完成后渲染 TeX；`diff`/`patch` 渲染成 unified diff 行） |
| `TurnProcessNodeView.tsx` + `step-process.ts` + `use-process-scroll.ts` | **一轮里的过程（思考、工具调用）折叠成一组**，带头部摘要，有高度上限并自带滚动 |
| `TurnTailNodeView.tsx` + `StatsPills.tsx` | 每轮尾部：复制/重试等操作和 token 用量（README「Turn token usage」：只有数据完整才显示，不完整就整块隐藏，不显示部分总数） |
| `CompactionItem.tsx` / `CompactionCommandCard.tsx` | 上下文压缩（compaction）行与卡片 |
| `CommandNodeView.tsx` | `/命令` 行（失败可见；system-prompt、permission 命令行在聊天里隐藏） |
| `RunningWhaleTail.tsx` | 运行中的尾部动画（对应 DS-Bot 的 `activity-row.js`：流式正文出现时隐藏，只要还有工具在跑就保留） |
| `TurnNavigator.tsx` | Turn 导航 |
| `use-chat-viewport.ts`（1130 行） | 视口、跟随尾部、阅读锚点（见 §2.4） |

**工具调用折叠成一行**：`DSH/packages/client/ui-tool/src/client/tool/`
- `components/ToolRow.tsx`：一行一个工具（图标 + 摘要 + 状态 + 展开箭头），展开后用 `ToolDetails.tsx`。
- `toolviews/` 里按工具类型分视图：`bash-sample.tsx`（终端 + `ExitCodeBadge.tsx`）、`file-mutation-row.tsx`（文件改动 → `DiffBlock`）、`read-row.tsx`、`search-row.tsx`、`web-row.tsx`、`todo-row.tsx`、`office-row.tsx`、`ask-question-row.tsx`、`GenericToolCard.tsx`（兜底）。
- `models/*-card-model.ts`：把原始 `tool/call` + `tool/result` 解析成展示模型（与组件分离，便于测试）。**这个「model 与 view 分离」的做法值得照抄**。
- 工具树：`ToolCallTree.tsx`（子工具调用/PTC 子调用嵌套）。
- 默认行数上限常量：`CHAT_DIFF_MAX_LINES`、`CHAT_READ_MAX_LINES`、`CHAT_SEARCH_MAX_LINES`、`DEFAULT_DIFF_MAX_LINES = 16`（`ui-primitives/src/DiffBlock.tsx`）：超限折叠中间部分。

**基础原件**（`DSH/packages/client/ui-primitives/src/`）：`DiffBlock`（用 `diff` 包的 `structuredPatch`）、`CodeCard`、`CodeToolbar`、`ReadBlock`、`SearchBlock`、`TerminalBlock`、`WebBlock`、`DisclosureRow`、`FoldToggle`、`TextShimmer`、`ImageLightbox`、`ImagePreview`、`Menu`/`MenuSurface`、`SegmentedControl`、`StateDot`、`Pill`、`Tag`、`HoverCard`、`RiskConfirmation`、`JsonTree`。这是一套完整的 Agent UI 原件库，样式用 CSS Modules（需另配 CSS 变量，见 `DSH/docs/web-styling.md`、`ui-radius.md`）。

**思考（reasoning）**：
- DSH：Work-details 模式（Compact/Standard/Detailed/Final answer only/Verbose）决定过程组和思考预览是否显示；已完成的轮次按模式折叠，**助手回复永远可见**，Verbose 不折叠（`ui-chat/README.md` Turn Process Folding；模式表在 `ui-chat/src/client/conversation-nodes/README.md#display-modes`）。折叠时机可单独配置（完成时折叠 / 下条消息时折叠）。
- DS-Bot：「显示思考过程」开关默认关（`DSB/docs/plans/2026-10-22-message-layout.md`）；`DSB/ds-bot/src/client/turn-reasoning.js` 把一轮里所有步骤的思考合并，只在最后一个有思考的步骤上显示一次，贴在回复上方；`thinkingStep` 判断「正在想」（running、还没有正文、有 reasoning 块）。

**Diff / 改动审阅**：
- 行内：`DiffBlock`、`file-mutation-row.tsx`。
- 一轮的汇总：DS-Bot `changes-card.js`（最多列 3 个文件名 + `+N`，显示增删行数，点击打开 DSH 的审阅标签页）、`changes-review.js`、共享逻辑 `DSB/ds-bot/src/shared/changes-patch.js`、宿主 `host/changes.js`。

**审批 / 权限卡**：
- DSH：`ui-approval/src/client/ApprovalCard.tsx`、`ApprovalPanel.tsx`、`ApprovalWarning.tsx`。**审批会接管输入框**（composer takeover，README 摘要），把关联的工具详情一起展示，把决定回给等待中的 Host 请求。
- DS-Bot：`approval-notices.js`（窗口在后台或在看别的会话时发系统通知；等待在窗口打开之前的不通知）。
- 权限档位：`ui-permission-presets`（Read Only / Workspace Write / Full access；Full access 需要单独确认风险；输入框和 `/permission` 都能切；宿主通过 session projection 确认变更）。DS-Bot 的 `permission-picker.js` 是 3 段分段控件，**一次只允许一个保存在途，期间再点只记最新一次**（避免乱序，值得抄）。

**向用户提问**：
- DSH：`ui-user-questions`（`QuestionComposer.tsx`、`QuestionReplyView.tsx`、`PlanReviewPanel.tsx`）：问题卡贴在输入框旁；选项/文本/跳过，一次提交一批答案；带倒计时的卡，聚焦暂停、编辑或「Take time」保持；超时后 Agent 继续但问题仍可回答；关闭后工具行可重新打开并显示已记录的答案；未完成输入跨刷新保存（`draft-store.ts`）。
- DS-Bot：`questions.js`（455 行）：`ask_user` 卡在转写里、不阻塞 Bot，直接在输入框打字等于回答；阻塞式 `ask_user_question` 才接管输入框；**裸字母键 A/B/C 选择选项**（仅当只有一张带字母键的卡、且不在输入时生效）。

**附件 / 图片**：
- DSH：`ui-attachment`：`AttachmentRail.tsx`（输入框下的混合附件条）、`DropOverlay.tsx`（全屏拖放提示）、`FileCard.tsx`、`MessageImage.tsx`、灯箱（原图）；`ui-conversation/src/client/input/file-intake.ts` 是文件摄入逻辑；历史图片按附件缓存 URL（`conversation/historical-images.ts`，会话绑定销毁时撤销）。
- DS-Bot：`paste-card.js`：粘贴超过 1500 字不显示整段文本，变成卡片「Pasted text · N characters」，「Put back」放回输入框、「×」丢弃；文字同时作为附件随消息发出，所以直接按发送也带全文。3 秒内附件没到则文本退回输入框，避免吞字（`ORPHAN_MS`）。

**@ 提及与斜杠命令**：
- DSH：`ui-input-trigger`（`core/detect.ts` 检测光标下的 `/` 或 `@`；`core/menu.ts` 分组菜单；`client/MenuView.tsx`、`controller.ts`、`service.ts`）。一个菜单同时服务 斜杠命令、文件引用、会话引用；支持下钻选项和「launcher」；结果由消费方决定（命令执行/弹窗，或插入行内 token）。源通过注册接入（`slots.ts`）。
- DS-Bot：`at-menu.js`（把群成员/所有 Bot 作为一个源接到这个菜单；「+ → 引用某个聊天」也是源），`mention-source.js`，共享解析 `DSB/ds-bot/src/shared/mentions.js`（`mentionSpans`）；`user-message.js` 里按同一规则把 `@名字` 画成 chip（不能让 DSH 把 `@新 Bot` 当成文件引用在空格处截断）。斜杠命令方案：`DSB/docs/plans/2026-11-13-bot-slash-commands.md`；`agent-commands.js`（host）、`command-actions.js`（client）。
- 文件引用的点击：Markdown 里的文件链接在右侧栏打开，支持行号引用，相对路径按所在会话的工作目录解析。

**排队消息 / 流式 / 停止**：
- DS-Bot `queue-dock.js`：输入框上方的队列坞；**只列用户自己写的行**（`OWN_QUEUE_KINDS = user / schedule / user-question-reply`），Bot 之间的投递也进同一个收件箱但不进这个坞（#663：否则一次误点会改写或丢掉团队间的往来）。每行可编辑、删除、「steer」（插进正在跑的轮次）。
- `enter-steer.js`：运行中输入框为空、队列里至少一条用户消息时，按 Enter = 把排队的消息全部 steer 进当前轮次（FIFO；Agent 刚停或行已被领走则静默收敛）。
- DSH：本地发送/steering 的回显一直留到宿主的权威记录到达，再**原子替换**，避免重复和闪烁（`ui-chat/README.md` Turn Process Folding）；`ui-conversation/src/client/stop-shortcut.ts`、`stop-sequence.ts`（停止快捷键与多次按键序列）；输入框 Enter 行为可配（`settings/EnterBehaviorRow.tsx`）。
- 我们 sessions.md 规则 1「一轮不被打断，新消息排队」与此一致；DS-Bot 额外提供了「steer」这个把排队消息插进当前轮次的操作，sessions.md 里还没有。

**长消息**（`DSB/docs/plans/2026-10-16-long-messages.md`，代码 `fold.js`）：
- 超过 1500 字或 25 行折叠，显示前 10 行（至多 600 字，切在行尾；被切开的 Markdown 代码块补上结束围栏；不切开 emoji 代理对），下面「显示全部 · N 字」；
- Bot 在自己聊天里回给用户的回复，超过 20000 字才折叠（用户就是来读的）；
- **流式中的消息不折叠**；
- 超 20000 字的 Bot 间消息存为内容寻址附件，消息里只留一句说明 + 开头 1000 字。

**消息布局**（`DSB/docs/plans/2026-10-22-message-layout.md`，2026-10-22）：气泡 / 平铺两种布局（`body[data-bt-layout]`）；气泡宽度滑块 50–100%（默认 80%），平铺的 Bot 正文宽度单独一个值（默认 100%）；宽度按**正文列的百分比**而不是像素；正文列固定 960px；气泡布局下 Bot 气泡右侧固定留 82px 给悬停工具栏；平铺布局下 Bot 消息上方一行「头像 · 名字 · 时间」，一轮只出一次；悬停工具栏浮在右上角不占宽度；用户消息始终是右侧气泡。DSH 侧对应 `ConversationWidthControls.tsx`。
对我们的参考：sessions.md 已定「Agent 文字不加气泡、用户淡底右置」，等价于他们的「平铺布局」；宽度用百分比而非像素、悬停工具栏浮动不占宽，这两点可直接采纳。

**回复阅读**：`DSB/docs/plans/2026-11-13-long-reply-reading.md`，`reading.js`、`read-page.js`（未读细节，未核实）。

### 1.4 输入框（Composer）已有的功能清单

| 功能 | 在哪里 | 备注 |
|---|---|---|
| 多行输入、Enter 发送/换行可配 | DSH `settings/EnterBehaviorRow.tsx`；DS-Bot `enter-key.js` | 输入法组合态（`isComposing`/keyCode 229）要排除，见 `enter-steer.js` |
| 附件条、拖放、粘贴文件/图片 | DSH `ui-attachment`、`file-intake.ts` | 粘贴图片的具体处理在 `input/file-intake.ts`（未逐行核实） |
| 长文本粘贴变卡片 | DS-Bot `paste-card.js` | 见上 |
| 模型选择 | DSH `ui-model-selection/ModelSelect.tsx`（`/model` 弹层 + 输入框座位，同一个按供应商分组的目录）；DS-Bot `model-menu.js`（769 行；`groupModels` 按 provider 分组，本地 Agent 路由只列该 CLI 的模型） | |
| 努力档/思考强度 | 未找到独立 UI 包（未核实） | 仅在 `/permission`、`/model` 类命令里看到入口，没有找到 effort 选择器 |
| 权限模式 | DSH `ui-permission-presets`；DS-Bot `permission-picker.js` | 3 档 |
| `@` 文件/会话/成员引用 | DSH `ui-input-trigger`；DS-Bot `at-menu.js` | |
| `/` 斜杠菜单 | DSH `ui-input-trigger` | |
| 语音输入 | DSH 实验包 `packages/experimental/client-ui-voice-input`（输入框模型选择与发送之间一个麦克风，录音工具条带电平，停止后转写进草稿）+ `api-speech-to-text`；DS-Bot `voice.js`（299 行）、`speech.js`（用浏览器 `SpeechRecognition`/`webkitSpeechRecognition`，听写 + 语音对话按钮；草稿为空时发送钮换成语音钮） | |
| 排队坞 / steer | DS-Bot `queue-dock.js`、`enter-steer.js`；DSH `ui-conversation/src/client/queue/QueueDock.tsx` | |
| 目标（goal） | DS-Bot `goal.js`；DSH `ui-goal` | |
| 草稿持久化 | DSH `ui-conversation/src/client/draft.ts`、`contract/draft-editor.ts` | |
| 上下文占用 | DSH `ContextMeter.tsx`、`context-occupancy.ts` | |
| 统计条（轮数、步数、输出速度、LLM/工具耗时、TTFT、token、缓存命中） | DSH `conversation.composer.dock` 的 `activity` 和 `usage` 两个条目 | 有 compact/detailed 两档 |

### 1.5 每会话状态指示

- DSH `ui-session-status`（见 1.2）。
- DS-Bot：`member-status.js`（256 行，群里成员状态）、侧栏聚合状态点；运行中的后台会话在详情面板里标 **Running**，状态取自宿主的 `rt.live`，**客户端不从转写里推断「是否在跑」**（`DSB/docs/plans/2026-11-13-parallel-sessions.md`「Who is running」）。我们的 `Session.state` 也应由后端给出，不要前端推断。
- 打开一个正在运行的后台会话是**只读**的：输入被禁，直到该轮结束或用户点停止（`read-only-dock.js`）。这对应我们「设备离线 / 目录被他人写」的只读态，可复用同一种「输入框上方一条提示 + 禁发送」的写法。

### 1.6 群聊（DS-Bot）

方案 `DSB/docs/plans/2026-10-07-group-chat.md`：管理员先答（默认）或全员轮流；`@名字` 只叫被点名者，`@all` 叫全员（成员回复里的 `@all` 只有管理员说才算）；同一条消息点到的成员**并行**开工、互相看不到本轮对方的回答；接力（回复里 @ 别人）；Bot 间连续 6 轮 0 工具调用的客套/待命帖会暂停；可 `[PASS]` 跳过。相关：`2026-11-01-group-goal.md`、`2026-11-10-group-todos.md`、`2026-11-12-group-task-board.md`、`2026-11-12-group-changes.md`、`2026-11-10-message-ledger.md`（消息账本）。代码 `host/groups.js`、`shared/group-replies.js`、`client/task-board.js`。
对我们的参考价值：sessions.md「总管派活」可以借鉴「谁说的话要标清楚」「消息账本」（每次 `agent_send` 记账，用户能看到原文）；群聊本身暂不是我们的 P0。

### 1.7 并行会话（DS-Bot 2026-11-13）

重要结论：**同一 Agent 的「两个窗口」不等于两个会话**。DSH 一个 Session 同一时间只跑一轮，第二次发送会排队或 steer。要真并行，必须有第二个 Session（独立上下文）。「忙时新建会话」→ 新会话前台立即开始，旧会话留在后台继续跑、不归档；「空闲时新建」→ 旧的归档并带交接包。这与 sessions.md 的「每个 Agent 多个会话」同向。

## 2. 会话显示逻辑

### 2.1 数据模型（DSH 追加式事件日志）

`DSH/docs/subsystems/session.md` 的 `SessionEventMap`（逐条核实过）：

| 事件 | 含义 |
|---|---|
| `turn/start` `{turn}` / `turn/end` `{turn, reason}` | 一轮（用户输入到结束）的边界；`reason` 见 `TurnEndReasonMap` |
| `step/start` / `step/end` `{turn, step}` | 一步 = 一次模型调用 + 它请求的工具执行 |
| `user/message` | 用户消息；也包括合成上下文（`agent.inject()`）、目标续跑；用 `source` 区分 |
| `system/message`、`developer/message` | 系统提示、增量变更 |
| `assistant/message` `{message, stream, usage?, interrupted?}` | 一步的助手消息；`stream` 内嵌带时间的原始流；中途被取消会以 `interrupted: true` 落一条前缀 |
| `assistant/attempt` | 一次没有产生消息的模型尝试（失败/重试/取消） |
| `tool/call` `{callId, name, arguments}` | 模型请求的工具（原始 JSON 字符串，未解析） |
| `tool/result` `{message, error?, meta?}` | 工具结果；`meta` 是工具私有的展示载荷（比如 diff），必须可 JSON 序列化，回放时能还原一模一样的卡片 |
| `request/header`、`request/context` | 请求头与路由元数据（只进日志） |
| `session/end-seed` | 分叉/恢复历史与后续新工作的分界 |
| 插件扩展 | `compaction/start|summary|end`、`hook/invoked|result` 等，通过声明合并加入 |

**要点：序号连续（seq）、每条事件无损 JSON、历史消息由日志派生（`deriveMessages()`）**。UI 不持有消息列表，只持有事件流。

### 2.2 事件 → 转写（assembler）

`DSH/packages/client/ui-conversation/src/client/conversation/`：
- `event-registry.ts`：注册「事件类型 → 如何识别」；
- `definition-registry.ts` + `assembler.ts`：**Node Definition**（一类节点：如何匹配起始事件、如何累积、产出什么节点）。assembler 按 seq 顺序把事件喂给各 Definition，维护每个 Definition 的 context（`matches`、`state`、`revision`、依赖），输出带 `anchorSeq`/`location`/`visibility` 的节点；
- `view-registry.ts`：多个「视图/target」（`chat`、`trajectory` 等）共用同一份事件，各自出节点；
- `group-registry.ts` / `group-store.ts`：把节点聚成组；
- `location-index.ts`：节点位置索引；
- 分组树（`ui-chat/src/client/contract/group-tree.ts`）：由外到内 `exchange` → `input` → `turn` → `process`。一个「exchange」从一个开启轮次起，到下一个开启轮次前；过程分组、整轮折叠、轮次输入检测都读这个位置。最新已加载的 exchange 里的节点标 `bottomSource`。

节点类型（`ui-chat/src/client/contract/chat-nodes.ts`）：`assistant`（`status: running|settled|interrupted`、`blocks`、`usage`）、`tool`（根工具调用 `ToolCallBlock`，**一个 callId 一个节点，准备中/已派发/有结果三个阶段在同一节点里**）、`manualCompaction`、`retry`（一条重试链渲染成一行）、`turnTail`（尾部操作）、`turnProcess`（过程折叠头）。

**流式**：工具参数增量与思考一样按帧批量发布；已落盘的调用和结果立即发布；重复增量在参数/锚点/位置/可见性都没变时保持同一个工具节点（避免重渲染）。助手文本/思考只有含非空白字符才算可见。助手一次尝试被撤回且没有可见内容时，隐藏已发布节点但保留 key，重试再出现可见内容时复用该 key。

### 2.3 分页与回放

- 会话历史按页加载，**从尾部打开，按需向前加载更早的页**（`ui-trajectory/README.md`；session-controller 的 history tail page）。
- 状态不靠前端折叠：`DSH/docs/subsystems/session-projection.md`：宿主注册「投影单元」，框架订阅 `session/event` 一次，折叠每条已提交事件，**客户端拿到的是完整的当前值而不是事件**（`session/projection` 推送帧、`stateOf(session)`、`checkpoint(session)`）。我们的 `Session.state / queued / writes` 就该这么做：后端算好、整体推。
- 重连：DSH 前端 `packages/client/connection`（`rpc.ts`、`peer.ts`、`recovery-config.ts`），重连后宿主拥有的行替换已被回执确认的本地回显（`ui-chat/README.md`）。DS-Bot 的 feed（`DSB/ds-bot/src/host/feed.js`）：SSE，事件 `revision / live / message / stream / notice / room`；`hello` 带团队 revision 和最新提醒序号，**客户端断线重连后根据 `hello` 补齐**；20s keepalive 注释行；队列积压超 512 就踢掉该客户端，让它重连追赶；状态变更 150ms 合并成一次 `live`。
- 移动端 API（`DSB/docs/plans/2026-10-24-mobile-api.md`）：`hello` 握手（`api` 版本协商、`capabilities`、`boot` 每次启动换一个、`seq`）；「只加字段不升版本，客户端跳过不认识的字段/种类/事件」；**给客户端的是「显示用条目」而不是原始事件**：`{id, kind:'user'|'bot'|'event', text, time, ...}`，一轮进行中的条目带 `live: true`，结束后 **id 不变**，客户端直接替换；`room-chat` 从新到旧分页，每页最多 60 条，页内从旧到新；图片按 `ref` 缓存，长边超 512 且超 100KB 的给预览。

### 2.4 虚拟化与滚动锚定

- Chat 页：`ui-chat/src/client/chat/use-chat-viewport.ts`（1130 行）。README「Scroll ownership」描述的规则（已核实原文）：
  - 初始历史到达前不初始化阅读状态；
  - **历史前插和渲染器重挂载时恢复语义锚点**；只有「跟随尾部」时才关闭浏览器自带的 scroll anchoring；
  - 读者输入到达底部（容差亚像素）立即更新跟随状态；其他读者移动在采样间隔或 `scrollend` 前保持待定，避免布局增长抹掉小幅手势；
  - 提交输入或 steering 时立刻恢复尾部跟随；
  - 贴底时用 `ResizeObserver` 跟随新底部，不读行几何；
  - 每个过程组的各部分有各自的 DOM 锚点，Turn 导航按原节点 key 落到第一个可见部分。
- 虚拟化：Chat 页本身我没有找到虚拟列表实现（只有 `ui-trajectory` 的 `trajectory-virtual-rows.ts` 对日志表做了「仅渲染可见行」）。**Chat 页靠折叠、分页和上限来控制 DOM 量，不靠虚拟化**（未发现 react-virtuoso 一类依赖，属于「未找到」而非「确认没有」）。
- DS-Bot `exchange.js`（74 行）里的「贴底」写法很简单：`atEnd` ref + `useLayoutEffect` 里 `scrollTop = scrollHeight`。

### 2.5 DS-Bot 自己的轮询

`DSB/ds-bot/src/client/polling.js`：团队状态轮询基准 1.5s（可见）/ 10s（隐藏），连续「没变化」时指数退避，上限 5s（`POLL_MAX_MS`），目的是窗口静止时不要持续序列化 IPC（#1462）。可用于我们没有推送通道时的兜底。

## 3. 其他 Agent 如何接入

### 3.1 DS-Bot 的本地 Agent 适配（最重要）

方案：`DSB/docs/plans/2026-11-04-local-agents.md`；代码：`DSB/ds-bot/src/host/local-agents/`。

**三种驱动 + 一份引擎表**（`engines.js`）：
- `kind: 'claude'`：Claude Code，**每会话一个进程**，`claude --print --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`，另加 `--resume <id>`（恢复）、`--append-system-prompt`、`--permission-mode`、`--model`、`--mcp-config`、`--allowedTools`（`claude.js`）。`result` 事件结束一轮；权限请求以 `control_request` 形式到来，变成审批卡。
- `kind: 'codex'`：`codex app-server --listen stdio://`，JSON-RPC。方法：`initialize`、`thread/start`、`thread/resume`、`turn/start`、`turn/steer`、`turn/interrupt`、`thread/compact/start`、`thread/inject_items`；通知：`turn/started`、`item/started|completed`、`turn/completed`、`thread/tokenUsage/updated`；审批请求：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`execCommandApproval`、`patchApproval`（`codex.js`）。
- `kind: 'acp'`：ACP over stdio。用到的方法：`initialize`、`session/new`、`session/load`（用 `resumeId` 恢复）、`session/prompt`、`session/cancel`（通知）、`session/set_model`、`session/set_config_option`、`session/set_mode`、`session/close`；通知 `session/update` 的 `sessionUpdate` 种类：`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`plan`、`usage_update`、`config_option_update`、`compaction_update`、`available_commands_update`；agent→client 请求：`session/request_permission`（选项里 `allow_once` 才算允许，**失败即关闭：只有明确的允许选项才放行**）（`acp.js`）。
- `engines.js` 列出的 ACP/CLI 引擎（均为代码里已有条目）：devin、claude-code、codex-cli、cursor-cli（`cursor-agent acp`）、copilot-cli（`copilot --acp`）、gemini-cli（`gemini --acp`）、antigravity、opencode、cline、kilo、goose、grok-cli、kimi-cli、qwen-code、codebuddy、qoder、minimax-code、glm-cli、kiro-cli、factory-droid、auggie、mistral-vibe、junie、iflow；另有用户自定义 `local-acp-<id>`（命令只允许裸名/绝对路径/`~/…`，不走 shell，参数不得含换行/NUL，见 `validateCustom`）。
- 发现：`discover.js` 在 PATH + **登录 shell 的 PATH**（`$SHELL -l -c 'printf %s "$PATH"'`）+ `npm prefix -g` + 常见安装目录里找可执行文件；子进程环境剔除 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_BASE_URL` 等和 `DS_BOT_`/`DSH_` 前缀变量（让 CLI 用自己的登录态，不泄露我们的）。登录态用每个 CLI 自己的 `auth status` 命令或凭据文件判断（如 `~/.claude/.credentials.json`、`~/.gemini/oauth_creds.json`）；判断不了就显示「未知」，不阻止选用。（注意：对我们这台机器，`~/.claude/settings.json` 里的 `ANTHROPIC_BASE_URL` 指向本地隧道，若照搬「剔除环境变量」要考虑这与用户的网关配置冲突。）
- **权限档映射**（`engines.js` 的 `MODES`）：我们的三档 → Claude `plan`/`acceptEdits`/`bypassPermissions`；Codex `read-only`/`workspace-write`/`danger-full-access`；ACP 按 Agent 自己声明的 mode id 匹配（`ask/plan/read-only` / `accept-edits` / `bypass/yolo/full-access`），匹配不到就保持 Agent 自己的模式。
- **会话映射**：「每个 DS-Bot Session 对应一个 CLI session」；Bot 私聊和每个群会话各是独立的 CLI 会话；切回之前的部分时恢复其映射的 CLI 会话（`resumeId`）；新建/丢失时用系统提示 + 最近一个有限窗口的历史作为首条 prompt（`REPLAY_MESSAGES = 12`、`REPLAY_BYTES = 24KB`）。
- **工具回传**：DS-Bot 自己的团队工具通过**回环 MCP 服务器**（每个 CLI 会话一个随机端口 + bearer token，`mcp.js`）提供给 CLI；ACP Agent 不支持 HTTP MCP 时用 stdio 桥（`mcp-stdio.js`）。
- **CLI 自己的活动怎么显示**：它的思考、计划、工具调用显示为 Bot 的「思考行」，每个动作一行紧凑文字（代码里 `▸ <describeCall>`，失败追加 `— failed`）；最终回答是消息正文；用量被记录。**也就是说 DS-Bot 对外部 CLI 只做到「一行摘要」，没有保留结构化工具调用**。如果我们想要结构化的工具行（路径、diff、退出码），要自己的适配器保留 `tool_call` 的 `kind/title/rawInput/locations/content`，不能照抄这个降级。
- 上下文：用 CLI 报告的窗口/占用（ACP `usage_update{used,size}`、Codex `thread/tokenUsage/updated`、Claude 的 `modelUsage[].contextWindow`）；到阈值由「steward」决定原地压缩（Claude `/compact`、Codex `thread/compact/start`、ACP 若有 `compact` 命令）还是开新段并写交接笔记；CLI 不报用量就不检查。
- steer：CLI 支持就传给 CLI（Claude 写 stdin；Codex `turn/steer`），否则作为同一步里的下一条 prompt。取消 = 取消 CLI 的这一轮和所有挂起调用。
- 已知限制（文档原文）：Cursor CLI 会把 ACP 里选的模型存成自己的全局默认；自定义 ACP Agent 若方言不同需要单独驱动。
- `adapter.js`（1171 行）是 `LocalAgentAdapter extends LlmAdapter`：把 DSH 的「LLM 请求」翻译成给 CLI 的 prompt、把 CLI 输出翻译回 stream chunk（`block-start/text-delta/block-end/finish`）。**这层依赖 DSH 的 LLM 适配器接口，我们不能直接拷，但 `claude.js`/`codex.js`/`acp.js`/`discover.js`/`engines.js`/`jsonrpc.js` 基本独立于 DSH**（只有 `import` 自 `./discover.js` 等本目录文件，未核实全部依赖）。

### 3.2 本地 CLI 会话的发现与恢复

- **DS-Bot 没有扫描 CLI 的会话目录**。我 grep 了 `local-agents/` 里的 `projects/`、`.jsonl`、`session/list`、`listSessions`，没有命中；它的恢复靠自己保存的 `resumeId`（`session/load` / `--resume` / `thread/resume`）。也就是说「发现设备上直接打开的会话」（sessions.md §3 规则 5，`startedBy: device`）在 DS-Bot 里**没有实现可参考**。
- 可参考的外部做法：opcode 扫描 `~/.claude/projects/` 列项目和会话，显示首条消息和时间，可恢复/新建（来自其 README，WebFetch 核实；具体解析在其 `src-tauri/src/commands/`，未读）。claudecodeui 也做 Claude Code/Cursor CLI/Codex 的会话管理（README 级别，未读代码）。这两个都是 AGPL-3.0，只能看思路不能拷代码。
- ACP 方面：官方仓库 README 没有说明 session 列表能力（WebFetch 未得到），需查 schema（`schema/v1/schema.json`）确认 `session/list` 是否在协议内——**未核实**，后续实现前要看 schema。

### 3.3 DSH 自己的 Agent 集成面

- `DSH/packages/acp/acp`：**ACP 服务端**（自动化专用）：把 DSH Agent 暴露给程序，经 JSON-RPC stdio 创建/列出/恢复/关闭会话、挂标准 MCP、选模型选项、发文本和图片 prompt、收语义更新、回答权限提示、取消（`DSH/packages/acp/README.md`；源码 `codec.ts content.ts mcp.ts model-control.ts session.ts updates.ts`）。注意：这里确认 DSH 的 ACP **服务端**有 list/resume。
- `DSH/packages/subagent/`：子 Agent 提供者：`subagent-acp`（进程外 ACP **客户端**，派活给任意 ACP Agent，权限提示按配置策略自动答）、`subagent-claude-code`、`subagent-codex`（一次性无人值守，返回最终答案；不保留工具流量）、`subagent-dsh-sdk`、`subagent-fork-in-process` 等。这些是「DSH 派活给别的 Agent」，不是「在 DSH 的聊天页里完整显示别的 Agent」。
- `DSH/packages/experimental/hooks-claude-code`、`hooks-codex`、`client-ui-claude-code-mods`、`claude-code-mods`（`DSH/docs/subsystems/claude-code-mods.md`）：与 Claude Code 的 hook 互通/改造，细节未读。

### 3.4 link / mobile 远程协议

`DSB/link/`（README + `src/`）：
- 手机和电脑各持一个 X25519 身份密钥，设备 id 由公钥派生；电脑显示二维码（含公钥和一次性配对码），**配对码放在加密握手内发送，中继服务器看不到**。
- `src/`：`noise.ts`（Noise 握手）、`secure-transport.ts`、`relay-transport.ts`、`rpc-client.ts`、`host.ts`（`HostLink`）、`pairing.ts`、`frames.ts`、`keys.ts`。
- `server/`：中继，只转发加密帧、读不了内容；有每地址的连接数/新设备数/流量限额、设备 TTL、`X-Forwarded-For` 信任开关（README 表格）。默认中继地址 `wss://relay.dsbot.app/v1/link`，可在设置里换。
- 另有一条路径：宿主挂了 DSH Typert Gateway 时，插件注册两个 Gateway Remote 方法 `dsBot/call`（等价 `POST api/bot`）和 `dsBot/feed`（流）；`hello` 里带 `rpc: {call, feed}`。
- 手机端 `DSB/mobile/`（Expo / React Native；`src/screens/Chat.tsx`、`NeedsYou.tsx`、`src/team/`、`chat-cache.ts`、`optimistic.ts`、`notifications.ts`）。「NeedsYou」页（等你的事汇总）与我们「收件箱」同类。
- 对我们：现有 `node.session.*` 方法是中枢↔设备，可复用其「版本握手 + capabilities + 显示条目 + 断线靠 hello 补齐 + live 条目 id 稳定」的做法；E2E 加密的 Noise 方案（`link/src/noise.ts`）可作为「设备↔中枢」或「手机↔设备」直连的参考实现（Apache-2.0 可复用，需自己评估安全审计）。

### 3.5 DSH 有没有插件生态与聊天 UI/Agent 连接相关

有，已核实：
- **客户端插件系统**：`DSH/docs/subsystems/client-modules.md`、`packages/client/modules`：宿主扫描声明了 `dsh.client` 的包，组成入口图 `window.__DSH_BOOT__`，用带版本的 combo 脚本下发，支持 HMR（`packages/client/hmr`）。DS-Bot 就是用这个机制把 `client.js` 注入 DSH 页面（`DSB/ds-bot/client.js`、`plugin.js`）。
- **UI 能力几乎全拆成包**（`packages/client/ui-*`，约 70 个），并有一批实验包（`packages/experimental/client-ui-*`：voice-input、forge、stats、action-cards、plugin-recommendations、creation-recommendations、cot-translation、claude-code-mods）。
- **插件市场**：`DSH/docs/user/guide/plugin-market.md`：一个 JSON 索引文件列出可安装 bundle（标题、图标、作者、版本）；开启实验性「Custom plugin indexes」后在 Plugins 页 Discover 标签页浏览、确认后安装；`apps/plugin-market-generator` 是参考生成器。
- 结论：DSH 的插件生态更像「这个产品自己的扩展」，**对我们的价值是架构参考，不是可接入的生态**。

## 4. 开源调研

调研方式说明：WebSearch 工具在本次环境不可用（返回无搜索工具）；以下信息来自 `raw.githubusercontent.com` 的 LICENSE 文件首行和 GitHub 页面的 WebFetch。**星数、最后提交时间没能全部核实**，已标注。

| 项目 | 许可（核实方式） | 是什么 | 建议 |
|---|---|---|---|
| **Agent Client Protocol**（`agentclientprotocol/agent-client-protocol`） | Apache-2.0（LICENSE 首行）| 「连接任意编辑器与任意 Agent 的协议」；稳定协议版本 1，`initialize` 里协商 `protocolVersion`；官方 SDK：TypeScript（npm `@agentclientprotocol/sdk`）、Kotlin、Java、Python、Rust | **依赖**。适配层的首选协议 |
| **claude-code-acp / claude-agent-acp** | `zed-industries/claude-code-acp` Apache-2.0；`agentclientprotocol/claude-agent-acp` 有 LICENSE（Apache License）。看起来是同一个适配器迁移到 ACP 组织下并改名（**迁移关系为推断，未核实**）| 把 Claude Code（Agent SDK）包成 ACP Agent | **依赖/子进程调用**，作为 Claude Code 的结构化通路候选 |
| **codex-acp**（`zed-industries/codex-acp`） | LICENSE 文件头为 Zed Industries 版权，**具体协议名没读到（疑为 Apache-2.0，未核实）** | 把 Codex 包成 ACP Agent | 同上；使用前先核对许可 |
| **assistant-ui**（`assistant-ui/assistant-ui`） | MIT（README）；约 13.3k 星 | React 聊天 UI 库，运行时与 UI 解耦；有 `@assistant-ui/react`、`ai-sdk`、`react-langgraph`、`react-ag-ui`、`react-a2a`、`react-google-adk`、`react-opencode`、`react-data-stream` 等；**README 里没有 ACP/Claude Code/Codex 包** | **可依赖**，用于消息列表/Composer/附件/分支等基础；对「Agent 工具行、审批卡」要自己写 tool UI。注意它自带的是线程/消息模型，需写一个 `ExternalStoreRuntime` 适配我们的事件流（API 细节未读，需要先做小验证）|
| **Vercel AI Elements**（`vercel/ai-elements`） | Apache-2.0（LICENSE 首行：Copyright Vercel, Apache License 2.0）| 基于 shadcn/ui 的 AI 聊天组件（以 copy-in 方式使用）| **可拷**。依赖 shadcn/Tailwind，我们现在是 lucide + 自有 CSS，需评估引入成本；更适合当「组件长什么样」的参考 |
| **opcode**（`winfunc/opcode`，前名 Claudia） | **AGPL-3.0**（WebFetch）；约 22.5k 星；Tauri 2 + Rust + React | Claude Code 的 GUI：扫描 `~/.claude/projects/`、可恢复会话、自定义 agent、后台运行 | **只参考**（会话发现、UI 形态），不拷代码 |
| **claudecodeui / CloudCLI**（`siteboon/claudecodeui`） | **AGPL-3.0-or-later**（WebFetch）；约 14.7k 星 | Claude Code、Cursor CLI、Codex（About 还写 OpenCode）的 web/移动界面，管理本地或远程会话与项目 | **只参考**。与我们「手机/Web 控制设备上的 CLI」场景最像 |
| **Cherry Studio**（`CherryHQ/cherry-studio`） | **AGPL-3.0**（LICENSE 首行）| 桌面多模型客户端 | **只参考** UI 交互（供应商/模型选择、@模型）|
| **LobeChat / LobeHub**（`lobehub/lobe-chat`） | **LobeHub Community License**（LICENSE 首行；自有协议，不是 OSI 开源协议，具体条款未读）| 聊天 UI | 不拷；仅看交互 |
| **CodePilot**（`op7418/CodePilot`） | **Business Source License 1.1**（LICENSE 首行）| 看名字是 Claude Code 桌面 GUI（**用途未核实**）| 不拷；BSL 限制商用 |
| **DS-Bot 本地 Agent 适配层** | Apache-2.0 | 同 §3.1 | **可改写后拷**，保留版权与 NOTICE（`DSB/NOTICE`）|
| **DSH ui-* 包** | MIT | 同 §1 | **可抄逻辑**（`*-card-model.ts`、`fold.js`、锚点逻辑），UI 包不整包搬 |

没有核实 / 没调研到的：Zed 自身的 ACP 客户端实现（Rust，GPL 风险需另查）、`@agentclientprotocol/sdk` 的具体 API 与 `session/list` 支持、Claude Agent SDK 本身的许可条款。

### 复用 / 模仿 / 自写 建议

- **依赖（直接用库）**：`@agentclientprotocol/sdk`（协议层）；`react-markdown` 之类的 Markdown 渲染（DSH 用什么我没细查）；`diff` 包（DSH 的 DiffBlock 用 `structuredPatch`）；assistant-ui 只在确认能挂外部 store 后再考虑，当前页面代码只有 ~450 行，**先不引入**，避免锁进它的消息模型。
- **改写后复用（许可允许）**：DS-Bot `local-agents/{jsonrpc,discover,engines,claude,codex,acp}.js`（改成 TS，放在设备节点）；`fold.js` 的折叠算法（含 fence 补全与代理对安全切割）；`paste-card.js`；`enter-steer.js` 的 Enter 判定；`polling.js` 的退避；DSH 各 `*-card-model.ts` 的「原始调用 → 展示模型」思路。
- **只模仿思路**：`ui-tool` 的工具行、`ui-approval`/`ui-user-questions` 的接管输入框、`ui-session-status` 的已读规则、`ui-chat` 的滚动锚点规则；opcode/claudecodeui 的会话发现。
- **自己写**：和 Session 模型绑定的部分（写租约、`startedBy`、总管 `agent_send` 标注、离线排队、任务关联）——外部项目都没有。

## 5. 推荐的适配器接口（映射到 sessions.md 的 Session 模型）

原则：**适配器在设备节点里，把各 CLI 的原生协议翻译成统一事件流；中枢/前端只认统一事件**。事件设计借鉴 DSH 的追加式日志和 ACP 的 `session/update`，但只保留我们需要的最小集。

```ts
// 设备节点内：每种引擎一个实现（claude / codex / acp-generic）
interface AgentAdapter {
  readonly kind: 'claude' | 'codex' | 'acp'
  // 发现与探测
  detect(): Promise<{ found: boolean; path?: string; version?: string; signedIn?: 'yes'|'no'|'unknown' }>
  listModels(): Promise<{ id: string; name: string }[]>
  listSessions?(cwd?: string): Promise<EngineSessionMeta[]>   // 扫描设备上自行打开的会话；ACP 是否支持未核实
  // 会话生命周期（对应 node.session.open）
  open(a: { cwd: string; engineRef?: string; mode: 'read'|'write'|'full'; model?: string; effort?: string }): Promise<{ engineRef: string }>
  close(engineRef: string): Promise<void>
  // 命令（对应 node.session.send / agent_stop）
  prompt(engineRef: string, input: UserInput[]): Promise<void>       // 轮次内事件通过 events 流出
  steer?(engineRef: string, input: UserInput[]): Promise<boolean>    // 不支持返回 false，由上层排队
  cancel(engineRef: string): Promise<void>
  setMode(engineRef: string, mode: 'read'|'write'|'full'): Promise<void>
  setModel?(engineRef: string, model: string): Promise<void>
  answerApproval(requestId: string, decision: 'allow_once'|'allow_always'|'deny'): void
  answerQuestion?(requestId: string, answers: unknown): void
  compact?(engineRef: string): Promise<void>
  // 事件（对应 node.session.event）
  events: AsyncIterable<AgentEvent>
}

type UserInput = { type: 'text'; text: string } | { type: 'image'; mime: string; data: string } | { type: 'file'; path: string }

type AgentEvent = { engineRef: string; seq: number; at: number } & (
  | { t: 'turn.start'; turn: number }
  | { t: 'turn.end'; turn: number; reason: 'done' | 'cancelled' | 'error' | 'overflow'; error?: string }
  | { t: 'text.delta'; id: string; text: string }                  // 助手正文；同 id 累积，结束时 text.end
  | { t: 'text.end'; id: string }
  | { t: 'thought.delta'; id: string; text: string }
  | { t: 'tool.start'; callId: string; name: string; kind: 'read'|'edit'|'run'|'search'|'web'|'other'; title?: string; input?: unknown; locations?: { path: string; line?: number }[] }
  | { t: 'tool.update'; callId: string; status?: 'running'|'done'|'failed'; output?: string; diff?: { path: string; oldText: string|null; newText: string }[]; exitCode?: number }
  | { t: 'plan'; entries: { text: string; status: 'pending'|'running'|'done' }[] }
  | { t: 'approval.request'; requestId: string; callId?: string; action: string; detail?: string; options: { id: string; kind: 'allow_once'|'allow_always'|'deny'; name: string }[] }
  | { t: 'question.request'; requestId: string; questions: unknown[] }
  | { t: 'usage'; used?: number; window?: number; inputTokens?: number; outputTokens?: number }
  | { t: 'compaction'; status: 'started' | 'done' }
  | { t: 'state'; state: 'running'|'waiting_user'|'idle' }          // 由适配器给出，不要让前端推断
)
```

字段来源（均对应已验证的代码）：`tool.start/update` ← ACP `tool_call/tool_call_update`、Codex `item/started|completed`、Claude stream-json 的 `tool_use/tool_result`；`approval.request` ← ACP `session/request_permission`、Codex `*/requestApproval`、Claude `control_request`；`usage` ← 见 §3.1；`plan` ← ACP `plan`。注意：Claude stream-json 的具体消息类型名我只读了 `claude.js` 前 110 行，**事件解析部分未读**，实现时必须读完该文件。

**映射到 sessions.md：**

| sessions.md | 适配器侧 |
|---|---|
| `Session.engineRef` | `open().engineRef`（Claude `--resume <id>`；Codex `threadId`；ACP `sessionId` + `session/load`） |
| `Session.cwd` | `open({cwd})`；ACP 的 `session/new{cwd}`；个别引擎是进程级 cwd（`cwdPerProcess`，如 antigravity） |
| `Session.state` | `events` 里 `state` + `turn.start/end` + 有未答 `approval/question.request` → `waiting_user`；`queued` 由节点在忙/离线时计数 |
| `Session.startedBy = 'device'` | `listSessions()` 扫描得到、本平台没有的 `engineRef` |
| `Session.writes` / 写租约 | 适配器不管；`open({mode})` 只表达权限。租约在节点层（`node.lease.*`）裁决，对应 `mode: 'read'` 即降级只读。DS-Bot 无对应物 |
| `node.session.list` | `listSessions()` |
| `node.session.open` | `open()` |
| `node.session.send` | 节点：会话忙则入队（`queued`++），否则 `prompt()`；用户在忙时选择 steer 则 `steer()`，不支持就退回排队 |
| `node.session.event` | `events`，经节点补 `sessionId` 后上行 |
| `agent_stop` | `cancel()` |
| 审批 | `approval.request` → 中枢收件箱；回答 → `answerApproval()`。**只有明确的 allow 才放行，超时/断线默认拒绝**（学 DS-Bot 的 fail-closed）|
| `ChatMsg.from: 'you'|'chief'` | 用户消息进入时由中枢标注，适配器无感 |

**中枢存储**：建议存**统一事件**（追加、带 `seq`）而不是 `ChatMsg`；`ChatMsg[]` 作为从事件派生的展示结果。这样做和 DSH 一致，才能做到：重连按 `seq` 补齐、分页、`live` 条目 id 稳定后原地替换、同一份事件产出不同视图（聊天页、时间线、手机端）。如果短期不想改存储，至少让展示条目采用 DS-Bot 移动 API 的做法：条目 id 稳定、`live: true` 标记、断线后以 `hello(seq)` 补齐。

**设备离线、拉起方式**：DS-Bot 的做法是惰性启动——空闲 10 分钟关闭 CLI 进程（`IDLE_CLOSE_MS`），之后再 `open()` 用 `resumeId` 恢复。节点也可照此，避免常驻进程。

## 6. 功能优先级清单

当前 AnywhereAI 对话页（`platform/web/src/pages/chat/index.tsx`，约 457 行 + `data.ts`）已有：Agent 分组与会话列表、状态点、排队、停止、写租约提示、单行灰色步骤/写入/回执、提案卡、新建会话对话框、本地存储持久化。数据是 mock + 模拟流式。以下是还没有的，按优先级排列。

### P0（先做；没有它们就不是真正的 Agent 对话页）

1. **统一事件模型 + 转写折叠**：把消息从 `ChatMsg` 升级为 Turn → Step → 文本/思考/工具节点，一个 `callId` 一个节点、三态（准备中/运行/完成）。来源：`DSH/docs/subsystems/session.md`、`ui-chat/src/client/contract/chat-nodes.ts`；用 §5 的 `AgentEvent`。
2. **工具调用单行摘要 + 展开**：`read/edit/run/search/web` 各一种行（图标 + 路径/命令 + 状态 + 耗时），展开后看输入输出；兜底通用卡；行数上限折叠中间。来源：`ui-tool/.../ToolRow.tsx`、`toolviews/*`、`models/*-card-model.ts`。
3. **审批卡接管输入框**：显示动作、详情、选项（只允许一次/总是允许/拒绝），回答前输入框不可用；窗口在后台时发通知。来源：`ui-approval/ApprovalCard.tsx`；`DSB/ds-bot/src/client/approval-notices.js`；fail-closed 规则见 `acp.js` `session/request_permission`。
4. **文件改动 diff 行内展示 + 一轮改动汇总卡**：来源：`ui-primitives/DiffBlock.tsx`（用 `diff` 包）、`ui-tool/.../file-mutation-row.tsx`、`DSB/ds-bot/src/client/changes-card.js`。
5. **滚动：贴底跟随、「回到底部」、向前翻页保持锚点**：来源：`ui-chat` README「Scroll ownership」规则；`DSB/.../exchange.js` 的最小写法；发送时立即恢复跟随。
6. **停止/队列/steer 完整化**：队列坞（只列用户自己的）、编辑/删除/steer、运行中空输入按 Enter = steer。来源：`DSB/.../queue-dock.js`、`enter-steer.js`。
7. **后端给状态**：`running/waiting_user/idle/queued` 由节点/中枢算好整体推送，前端不从转写推断。来源：`session-projection.md`、`parallel-sessions.md`「Who is running」。
8. **适配器 + 节点协议落地**（后端）：先做 Claude Code（`claude.js` 思路）与 ACP 通用适配（覆盖 Codex/Gemini/Cursor 等），Codex 原生 app-server 作为第二步。来源：`DSB/ds-bot/src/host/local-agents/*`。

### P1（紧随其后）

1. **思考显示**：默认折叠一行「思考中… / 思考了 N 秒」，一轮的思考合并只显示一次；设置里可展开。来源：`DSB/.../turn-reasoning.js`、DSH Work-details 模式。
2. **过程分组**：一轮里的工具/思考折叠成一个可展开的「过程」组，头部显示摘要（几次读、几次改、耗时），完成后自动折叠，最终回答始终可见。来源：`ui-chat` `TurnProcessNodeView.tsx`、`conversation-nodes/README.md#process-grouping`。
3. **用户提问卡**：选项卡 + 自填，不阻塞时可直接在输入框回答，字母键选择，草稿跨刷新保存。来源：`ui-user-questions`、`DSB/.../questions.js`。
4. **输入框附件**：附件条、拖放、粘贴图片，长文本粘贴变卡片。来源：`ui-attachment`、`DSB/.../paste-card.js`。
5. **权限档与模型选择器**（会话级）：三档分段控件（读/写/完全访问，完全访问二次确认）；模型按引擎列出（含「CLI 默认」）。来源：`ui-permission-presets`、`permission-picker.js`、`ui-model-selection`。
6. **`@` 文件引用与 `/` 命令菜单**：同一个触发菜单、多个来源。来源：`ui-input-trigger`、`at-menu.js`。ACP 的 `available_commands_update` 可以直接填充斜杠菜单（`acp.js` 已处理该更新）。
7. **长消息折叠**：1500 字/25 行阈值、流式中不折叠、围栏补全。来源：`DSB/.../fold.js`。
8. **会话已读/未读**：完成产生未读、打开后确认、手动标记。来源：`ui-session-status`。
9. **上下文占用指示 + 压缩行**：来源：`ContextMeter.tsx`、`CompactionItem.tsx`、ACP `usage_update`。
10. **设备上自行打开的会话发现**（sessions.md 规则 5）：先 Claude Code（扫描项目会话目录，参考 opcode 的思路，不拷代码），再 Codex。DS-Bot 没有现成实现。

### P2（后面）

1. 消息布局设置：宽度百分比滑块、悬停工具栏浮动、「显示思考」开关。来源：`2026-10-22-message-layout.md`。
2. Turn 导航栏与每轮 token 用量/耗时行（数据不全则整块隐藏）。来源：`TurnNavigator.tsx`、`StatsPills.tsx`。
3. 语音输入（浏览器 `SpeechRecognition` 即可起步）。来源：`DSB/.../speech.js`、`voice.js`；DSH `client-ui-voice-input`。
4. 右侧面板：文件树/预览、终端、改动审阅标签页。来源：`ui-sidebar-*`、`DSB/.../right-panel.js`。
5. 旁路小聊天（`/btw`）、目标（goal）、Todo 面板。来源：`DSB/docs/plans/2026-10-21-btw.md`、`TodoPanel.tsx`。
6. 总管消息的「账本」：每次 `agent_send` 记账、用户能看原文。来源：`DSB/docs/plans/2026-11-10-message-ledger.md`。
7. 设备↔中枢/手机的端到端加密直连。来源：`DSB/link/src/noise.ts`、`pairing.ts`。
8. 群聊式多 Agent 讨论。来源：`2026-10-07-group-chat.md`。

## 7. 已知空白（请在实施前补）

- Claude Code stream-json 的事件解析（`claude.js` 110 行以后）、Codex 的 item 类型细节（`codex.js` 的 `activityOf`）我没有逐行读。
- DS-Bot 的 `adapter.js` 与 DSH LLM 适配器接口的耦合程度没有评估。
- 输入框「努力档（effort）」在 DSH/DS-Bot 里没有找到专门 UI。
- ACP `session/list` 是否存在、`@agentclientprotocol/sdk` 的 API、codex-acp 的确切许可、assistant-ui 的外部 store 接入难度，都需要补查。
- DS-Bot `sidebar.js`（1406 行）、`cells.js`（1265 行）只读了开头与导出，没有逐段阅读。
- WebSearch 在本次环境不可用，开源项目的维护活跃度（最近提交时间）未能核实。
