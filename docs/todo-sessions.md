# 待办的「启动」与会话绑定（规格 v1，2026-11-18）

补充平台方案 v1.3 §5（内置模块·待办）、§6（Super Agent）、§7（摄入/提案），以及 `sessions.md`（设备上 Agent 的多会话）。前端数据层已按本文实现；后端接入时以本文为准。

## 0. 前端导出速查（给页面接线用）

| 导出 | 位置 | 说明 |
|---|---|---|
| `TodoItem` 新增可选字段 | `data/types.ts` | `state` `notes` `acceptance` `links` `source` `sensitive` `launch` `sessionIds` `activeSessionId` `taskId` `blockedReason` `resultSummary` `parentId` `recur` |
| `TodoState` `TodoLaunchConfig` `TodoApproval` `TodoLaunchMode` | `data/types.ts` | 状态机与启动配置类型 |
| `Session.todoIds`、`ChatMsg.todoId`、`ChatMsg.result` | `data/types.ts` | 会话侧反向关联；首条提示消息所属待办；「结果」消息标记 |
| `useTodoLaunch()` | `lib/todoSessions.ts` | 见下表 |
| `todoStateOf(todo)` `deriveTodoState(sessionState, cur)` `todoDot(state)` `TODO_ACTIVE` `TODO_LAUNCHABLE` | `lib/todoSessions.ts`（转出 `lib/todoLaunchCore.ts`） | 纯函数与常量 |
| `resolveLaunchPreview` `rankAgents` `leaseHolder` `buildFirstPrompt` `todoSessionTitle` | `lib/todoLaunchCore.ts` | 无 store 依赖，后端可对照移植 |
| `<TodoSessionChip todo onOpenSession? onStart? />` | `features/todo-launch/` | 待办行上的实时小标签；无绑定且可启动时显示「▶ 开始」 |
| `<TodoLaunchPopover todo open onClose onLaunched? startedBy? />` | `features/todo-launch/` | 启动对话框（桌面居中、手机底部抽屉） |
| store 动作 | `lib/store.tsx` | `launchTodo` `bindSession` `unbindSession` `syncTodoFromSession` `markTodo` `markResult` |
| i18n | `i18n/{zh,en}/todoLaunch.ts` | 命名空间 `todoLaunch.*`，由 `import.meta.glob` 自动注册 |

`useTodoLaunch()` 返回：

| 成员 | 说明 |
|---|---|
| `preview(todo, overrides?) → LaunchPreview` | 解析默认值：`candidates`（排序+理由）、`agent`、`device`、`online`、`mode`、`boundSession`、`activeSession`、`attachable`、`cwd`、`cwdSuggestions`、`writes`、`lease`（占用写租约的会话）、`approval`、`budget`、`willQueue`、`blocker` |
| `previewPrompt(todo, preview)` | 将发送的第一条消息原文 |
| `launch(todo \| id, opts?) → LaunchResult` | `{ok:true, sessionId, queued, mode}` 或 `{ok:false, code, sessionId?}`；`opts`：`agentId deviceId cwd writes mode sessionId approval budget startedBy onLeaseTaken('fail'\|'readonly') sendContext` |
| `attach(todoId, sessionId, {sendContext?})` | 关联已有会话 |
| `bind(todoId, sessionId)` / `unbind(todoId, sessionId?)` | 仅建立/断开关联，不发消息、不停会话 |
| `markDone(id)` `askReview(id)` `cancel(id)` `block(id, reason?)` | 待办侧手动状态变更 |
| `markResult(sessionId, {id, text}, on?)` | 把会话里某条消息标为「结果」，文本写回待办 |
| `syncSession(sessionId, state?)` | 会话状态在 store 之外变化时调用（尤其聊天页归档：`syncSession(id,'archived')`） |
| `sessionsOf(todo)` `todosOf(sessionId)` `activeSessionOf(todo)` `canLaunch(todo)` `isActive(todo)` `stateOf(todo)` `errorText(code)` | 查询与辅助 |

页面接线示例（待办行）：

```tsx
const [launching, setLaunching] = useState<TodoItem | null>(null)
<TodoSessionChip todo={todo} onStart={() => setLaunching(todo)} onOpenSession={(id) => go('chat', id)} />
{launching && <TodoLaunchPopover todo={launching} open onClose={() => setLaunching(null)} onLaunched={(r) => go('chat', r.sessionId)} />}
```

聊天页接线要点：会话头渲染「关联待办条」（§8.2）；归档时 `syncSession(id,'archived')`；消息「设为结果」调 `markResult`；左栏可按 `session.todoIds` 分组（§8.3）。

> mock 后端行为：`launchTodo` 建会话后 0.7 秒进入 `running`，约 4.7 秒后以一条 `result:true` 的 agent 消息结束并转 `review`；设备离线时停在 `queued`（待办 `launching`）。真实后端用 `node.session.event` 驱动同一套转换。

## 1. 目标与原则

1. **待办是事实来源，会话是执行载体**。待办写在文档里（§5 内置模块），会话是某个 Agent 为了完成它而开的一条工作线。启动 = 从待办生成一个有上下文的会话，并把两者绑在一起。
2. **一个动作，三个入口**：你点「▶ 开始」、总管提案（§7.4）、自动启动规则。三者走同一条 `todo_launch`，区别只在 `startedBy` 与是否需要你确认。
3. **不抢占、不静默失败**：写租约冲突、设备离线、重复启动都有明确的错误码和界面出口，不自动抢占别人的目录。
4. **一轮不被打断、归档不删除**：沿用 `sessions.md` §3。
5. **绑定可逆**：解除绑定只断开关联，会话和待办历史都保留。

## 2. 数据模型

### 2.1 关系

```
文档(待办) ──1:1── Todo ──< 运行(Task，每次启动一个) ──1:1── Session ──> Agent ──> Device
                       │                                        │
                       └── sessionIds[]（历史，旧→新）            └── todoIds[]（这条会话处理过哪些待办）
                       └── activeSessionId（当前驱动者，≤1）
```

- **一个待办 → 多个会话（随时间）**：第一次做失败、换 Agent 重来、验收不过重开，都是新增会话。`todo.sessionIds` 是完整历史，`todo.activeSessionId` 是当前驱动它的那一个（至多一个）。
- **一个会话 → ≥0 个待办**：普通聊天会话没有待办；一个会话可顺手处理同目录下几个小待办（`session.todoIds` 多个）。约束：同一时刻一个会话只能是**一个**待办的 `activeSessionId`，其余待办处于「关联但不驱动」，状态不随会话变化（避免一个会话同时把多个待办置为 running 又同时 review）。attach 时界面提示这一点。
- **一个待办 ↔ 一个 Task（每次运行）**：启动时创建平台任务（`tk_td_*`，`doneWhen` = 待办的完成标准），`todo.taskId` 指向当前运行的任务；会话的 `taskId` 同值。这样总管的 `agent_send(task=…)` 选会话规则（`sessions.md` §4 第 1 条「同一 task 的未归档会话」）天然命中。
- Agent / 设备不直接挂在待办上，通过会话取得；`todo.launch` 只保存**默认值**（下次启动的预填）。

### 2.2 字段（见 `data/types.ts`）

`TodoItem` 新增（全部可选，旧待办零改动）：

| 字段 | 说明 |
|---|---|
| `state` | `TodoState`；缺省按 `done` 推导为 `open`/`done` |
| `notes` `acceptance[]` `links[]` `source` | 背景、完成标准、关联文档、来源消息；用于拼第一条提示（§5） |
| `sensitive` | 涉密：只推荐设备端 Agent，禁用服务器 Agent |
| `launch` | `TodoLaunchConfig`：`agentId deviceId cwd writes mode sessionId approval budget auto`。启动成功后回写为「上次使用」 |
| `sessionIds[]` `activeSessionId` `taskId` | 绑定 |
| `blockedReason` `resultSummary` | 受阻原因；结果摘要（写回用） |
| `parentId` `recur` | 子任务；重复待办 |

`Session.todoIds?: string[]`；`ChatMsg.todoId`（首条提示消息所属待办）与 `ChatMsg.result`（被标为「结果」）。

文档侧（后端）：待办行在待办文档里是 `- [ ] 文字 🆔t1 …`；绑定信息放**待办行的 HTML 注释元数据**或同名 sidecar（不污染人写的正文）：`<!-- aa:todo state=running session=se_cc1 task=tk_2 -->`。校验器允许 Agent 改这条注释与勾选，不允许改人写的文字（遵循 §5.1 章节级写入规则）。

## 3. 状态机

### 3.1 待办状态

```
            ┌───────────── 编辑补全（有完成标准/目录）─────────────┐
 open ──────▶ ready ──启动──▶ launching ──会话开始──▶ running ◀──▶ waiting_user
  ▲            ▲                 │                      │              │
  │            │ 解绑/归档        │设备离线: 保持          └──轮次结束──▶ review ──你确认──▶ done
  │            │                 ▼                                      │  │
  │            └──────────── blocked ◀─ Agent 报阻塞/依赖 ──────────────┘  └─验收不过：重开→launching
  └── 取消 ──▶ cancelled        failed ◀─ 引擎崩溃/超预算/超时
```

| 状态 | 含义 | 进入条件 |
|---|---|---|
| `open` | 普通待办，信息不全 | 默认 |
| `ready` | 可以交给 Agent：文字+完成标准齐全（或你手动标记），未启动 | 用户补全；解绑/归档后回到此态 |
| `launching` | 已下发，会话正在建立或排队 | `todo_launch` 成功；设备离线时停在此态（`session.queued=1`） |
| `running` | 会话在跑 | `session.state=running` |
| `waiting_user` | 会话在等你（审批/提问） | `session.state=waiting_user` |
| `review` | Agent 一轮结束，结果等你验收 | `session.state` 从运行类变为 `idle`；或你点「请我验收」 |
| `done` | 你确认完成 | 你点「标记完成」/ 验收通过；自动验收规则（完成标准全部可机检且通过）也可置 done，但需留痕 |
| `blocked` | 外部原因卡住（缺信息/依赖/权限） | Agent 回报 `blocked` 或你手动；带 `blockedReason` |
| `failed` | 执行失败 | 引擎崩溃、超预算、超过等待时限（`sessions.md` §3.4） |
| `cancelled` | 放弃 | 你取消；会话如在运行先 `agent_stop` |

`done`/`cancelled` 是终态，但允许「重开」（§6.4），重开回到 `launching`。

### 3.2 与 `session.state` 的映射（单向，会话 → 待办）

`deriveTodoState(sessionState, current)`：

| session.state | 待办（当前活跃绑定） |
|---|---|
| `queued` | `launching` |
| `running` | `running` |
| `waiting_user` | `waiting_user` |
| `idle` | 若之前是 `launching/running/waiting_user` → `review`；否则不变 |
| `archived` | 解绑：`activeSessionId` 清空，活跃态 → `ready`；`done/review` 等保持 |

规则：`done`、`cancelled` 不被会话事件改写；人工动作（`markTodo`）优先于推导；`blocked/failed` 由 Agent 事件或人置位，会话回到 `running` 时自动解除。Task 状态同步：`running→running`、`waiting_user→waiting_user`、`idle→review`。

mock 与真实实现都应只写一处：监听 `node.session.event`（中枢）或 `settleSession`（前端 mock），更新会话后立刻派生待办，避免两处不一致。

## 4. 启动流程

### 4.1 三个入口

| 入口 | 触发 | 差异 |
|---|---|---|
| ▶ 开始（用户） | 待办行「开始」→ 启动对话框（或设置了 `launch.auto` 的待办一键直发） | `startedBy:'you'`，预填推荐值，一屏确认 |
| 总管提案 | 摄入提取出待办/你在对话里说「让 Claude Code 去做 X」 → 提案卡 `kind=proposal`，`plan` 里写明「开会话」 | 批准即 `todo_launch(startedBy:'chief')`；批准绑定内容哈希（§7.4），启动参数随提案固化，批准后不可被悄悄改 |
| 自动启动规则 | `launch.auto=true` 且待办 `ready` 且满足安全条件 | 仅限：只读，或写入限于已授权目录、无外部副作用、预算内；**对外发送/不可逆一律不自动**（同 `autoApprove`）。每次自动启动写一条已落定回执（可撤销=停止并解绑） |

### 4.2 序列图

```
用户          待办行/对话框       中枢(todo_launch)           节点(设备)          Agent
 │ ▶ 开始         │                    │                        │                │
 │──────────────▶│ preview()          │                        │                │
 │               │ 推荐/租约/在线      │                        │                │
 │ 确认          │                    │                        │                │
 │──────────────▶│ todo_launch ──────▶│ ①幂等检查(todo 已活跃?) │                │
 │               │                    │ ②选 Agent/设备/目录      │                │
 │               │                    │ ③node.lease.acquire ───▶│ 裁决(E_WRITE_LEASE_TAKEN)
 │               │                    │ ④创建 Task+Session(queued)                │
 │               │                    │ ⑤node.session.open ────▶│ 新建/按 engineRef 恢复
 │               │                    │ ⑥node.session.send(首条提示)──────────────▶│
 │               │◀── {sessionId} ────│◀─ node.session.event(running) ────────────│
 │◀ chip: 进行中 │                    │ 待办: launching → running                 │
 │               │                    │◀─ event(turn_end, result)                 │
 │◀ chip: 待验收 │                    │ 待办: running → review；写回(§7)          │
 │ 标记完成 ─────▶ markTodo(done) ────▶│ 写回待办文档 + 变更集                      │
```

设备离线分支：③ 之后节点不可达 → 会话 `queued`、待办 `launching`，`todo_launch` 仍返回成功（`queued:true`）；设备上线后补发 ⑤⑥，租约在 `node.lease.acquire` 成功后才算持有（离线期间只**预占**，见 §9.1）。

### 4.3 步骤详解

**① 幂等与重复启动**：待办处于 `launching/running/waiting_user` 且 `mode≠attach` → `E_ALREADY_LAUNCHED`（带现有 `sessionId`，界面「打开会话」）。前端另有 600ms 去抖，防双击。服务端用 `idempotencyKey = todoId + 内容哈希 + 分钟` 兜底。

**② 选 Agent（推荐 + 覆盖）**：`rankAgents` 打分（前端 mock 的启发式，后端用 Agent 注册表的 `capabilities` 字段替代关键词）：

| 因素 | 规则 |
|---|---|
| 能力匹配 | 代码/脚本/实验类文字 → CLI 类 +3；整理/回复/写作 → 服务器 Bot +3 |
| 偏好/历史 | 待办保存的默认 Agent +5；处理过这条待办的 Agent +4 |
| 隐私 | `sensitive` → 服务器 Agent 排除；设备端 +1 |
| 负载 | 每个运行中/等你的会话 −1 |
| 在线 | Agent 或设备离线 −50（仍可选，走排队） |

取分最高且未排除者为推荐；界面列出全部候选和一句话理由，用户可改选。`super`（总管）与「提取员」不出现在候选里：总管是调度者，不是执行者。

**③ 设备/目录/写租约检查**：

- 设备 = Agent 所在设备；服务器 Agent 无设备、无目录、无租约（写文档走变更集，§7）。
- 目录默认：`launch.cwd` → 恢复/关联会话的 cwd → 该待办历史会话 cwd → 该 Agent 最近会话 cwd；可手填，下方给已用目录建议。
- 需要写入时：同设备同目录已有其他未归档会话持有写租约 → `E_WRITE_LEASE_TAKEN`（附持有者会话）。对话框提示「该目录正由『xxx』写入」，出口：改为只读（`onLeaseTaken:'readonly'`）、换目录、换 Agent、等持有者结束后再开。**绝不抢占**（`sessions.md` §3.2）。恢复原会话时租约检查排除它自己。
- 最终裁决在节点（`node.lease.acquire`），前端检查只是预判。

**④ 会话模式（新建 / 继续原会话 / 关联已有）**

| 模式 | 何时 | 行为 |
|---|---|---|
| `new`（默认） | 首次启动；或重新开始 | 新会话，`title = ☑ 待办文字`，`startedBy` 随入口，`engineRef` 由节点返回 |
| `resume` | 待办有历史会话且有 `engineRef`（重开/验收不过/受阻解除） | `node.session.open(engineRef)` 恢复上下文，发「重新打开」+ 增量说明；无 `engineRef` 的 CLI 会话 → `E_NO_ENGINE_REF`，回退新建 |
| `attach` | 你已经在某会话里聊了一阵，想把它认作这条待办的执行者 | 仅建立绑定；默认向会话发一条上下文消息（`sendContext`），可关；目标会话正驱动别的待办 → `E_SESSION_BOUND_ELSEWHERE` |

总管的 `agent_send` 不指定 `session` 时，原有 3 步选择规则不变；带 `task` 参数时先命中该待办任务的未归档会话（§6.3）。

**⑤ 权限/审批档与预算**

| 审批档 | 含义 | 默认 |
|---|---|---|
| `ask` | 每步工具调用都问你（`waiting_user` 多） | CLI Agent 默认 |
| `edits` | 工作目录内的改文件自动通过，其余仍问 | 服务器 Bot 默认 |
| `auto` | 全自动；仍受工具 tier 约束（`control` 以上与 `never` 照问/禁止） | 仅用户显式选择 |

预算：时长（默认 30 分钟）与 token（默认 200k）。超出前先 `waiting_user` 询问续期，未答复按 `failed`（超预算）。预算写进第一条提示，同时由中枢在 `node.session.event` 的用量上执行。

**⑥ 上下文打包 → 第一条提示**（`buildFirstPrompt`；空段落跳过）：

```
待办：补交叉实验（小规模）
所属项目：论文项目A
截止：2026-11-18
来源：审稿意见 · 审稿人 2（原话：「请补充交叉实验」）
背景说明：审稿人 2 要求；先跑每组 200 条的小规模版本。

完成标准：
- 脚本可运行
- 小规模结果表
- 日志一条

相关文档：
- projects/paper-a

约定：
- 只在 ~/code/experiments 内工作
- （只读时）本次只读，不要修改任何文件
- 预算：约 60 分钟、300k token，超出请先问我
- 完成后用一条消息汇报结果（对照完成标准逐条说明），这条消息会写回待办
```

`resume` 时在前面加「重新打开这条待办，请在原来的上下文里继续」。提示进账本，用户在会话里可见原文（`sessions.md` §4 末尾）；`ChatMsg.todoId` 标记它由哪条待办生成。涉密待办的来源引文与文档链接仅在设备端 Agent 的提示中出现。

**⑦ 回写绑定**：待办 `state=launching`、`activeSessionId`、`sessionIds += id`、`taskId`、`launch` 回写为上次使用；会话 `todoIds += todoId`；弹出提示「已交给 xxx，开始处理」（排队时「已排队，上线后自动开始」）。

## 5. 绑定规则与不变量

1. **I1**：一个待办同一时刻至多一个 `activeSessionId`；`activeSessionId ∈ sessionIds`。
2. **I2**：会话 `todoIds` 含某待办 ⇒ 该待办的 `sessionIds` 含该会话（反之 `unbind` 后只保留待办侧历史）。
3. **I3**：一个会话至多是一个待办的活跃驱动者（§2.1）。
4. **I4**：`done`/`cancelled` 不被会话事件改写；会话归档不改变这两态。
5. **I5**：待办状态为 `launching/running/waiting_user` ⇒ `activeSessionId` 指向未归档会话；否则（归档、解绑）降为 `ready`。
6. **I6**：写租约只属于会话，不属于待办；会话归档或手动释放即释放，待办完成**不**自动释放（用户可能还想在该会话里追问），但完成提示里给「释放写入」。
7. **标题携带待办**：新建会话 `title = "☑ " + 待办文字`（超长截断）；聊天列表因此一眼可见。attach 不改名（避免覆盖你起的名字），靠关联待办条和左栏分组表达。
8. **活 chip**：待办行 `TodoSessionChip` 显示「状态 · Agent」，随会话状态实时变化；等你/待验收/受阻/失败时用警示色；点击跳到会话。
9. **「结果」消息**：会话里任一条 agent 消息可被标为结果（`ChatMsg.result`，Agent 的最终汇报默认自动标）；标记即把其文本写入 `todo.resultSummary`，多次标记取最后一次；取消标记清空。
10. **完成写回**：待办 `done` 时把 `resultSummary` 与本次运行的**变更集**（文档改动、代码改动摘要、产出文件）写回待办文档：勾选 `[x]`、追加完成日期、在下方缩进一段 `> [!agent] 结果`；整轮变更集可一键撤销（沿用 §5 的变更集撤销）。写入走统一管线，不合规被校验器拒绝并反馈。
11. **重开用 `engineRef`**：`done/review/failed/blocked` 的待办点「重新打开」默认 `mode=resume`，用最近一个未归档会话的 `engineRef` 恢复上下文；会话已归档先取消归档（`sessions.md` §3.6 可恢复）；引擎侧记录丢失才回退新建。
12. **归档解绑但保留历史**：会话归档 → 待办 `activeSessionId` 清空、活跃态降为 `ready`、`sessionIds` 历史保留、`session.todoIds` 保留；待办详情的「历史会话」仍可打开已归档会话（只读）。
13. **解绑（`todo_unbind`）**：只断关联：清 `activeSessionId`，从该会话的 `todoIds` 移除，待办活跃态降为 `ready`；**不停止**会话，**不**回滚已写入内容；`sessionIds` 历史保留。

## 6. 边界情况

### 6.1 设备离线 → 排队
会话 `queued`、待办 `launching`，对话框/chip 显示「已排队」。设备上线后节点补发 `node.session.open/send`。超过任务允许的等待时间（`sessions.md` §3.4）：总管提案「改派到 X / 继续等」，待办保持 `launching`；你拒绝改派且超时上限 → `blocked`（`blockedReason: 设备离线`）。设备端 Agent 的涉密待办**不改派**到服务器。

### 6.2 重复启动
见 §4.3①。已有活跃会话时对话框顶部显示「已有会话在处理这条待办」并禁用开始，主按钮变「打开会话」；确需并行（对比两个 Agent）用 `attach` 或先解绑。

### 6.3 Agent 中途挂了
节点心跳丢失/引擎退出：会话保持原状态但标 `engine_lost`，待办 → `failed`（`blockedReason: agent_died`）。出口：「重试」= `resume`（有 `engineRef`）；「换 Agent」= `new`。引擎崩溃不丢会话记录（`sessions.md` §3.6）。

### 6.4 运行中用户编辑待办
- 改文字/完成标准/备注：**不**打断当前轮；把差异作为一条队列消息「待办已更新：…」排到会话（`sessions.md` §3.1 一轮不被打断），带 `from:'you'` 和 `todoId`。
- 改截止/优先级：只更新待办，不通知会话。
- 删除或取消：先 `agent_stop` 再 `cancelled`；会话保留并解绑。
- 勾选完成（人手点勾）：等价 `markTodo(done)`，会话若仍在运行，弹窗「同时停止会话？」。

### 6.5 子任务
`parentId` 指向父待办。父待办启动时可选「拆成子待办」（由 Agent 通过 `todo_create` 回写，来源 `by:'agent'`）；子待办各自可独立启动与绑定。父状态：任一子 `running/waiting_user` → 父显示进行中；全部 `done` → 父进入 `review`（不自动 done）。子待办可复用父会话（`attach`），受 I3 约束。

### 6.6 重复待办
`recur` 非空：`done` 时生成下一期的新待办（`open`，无绑定，沿用 `launch` 默认值与 `acceptance`），本期保留历史。`launch.auto` + `recur` = 例行任务（如每周整理周报）；自动启动每期新建会话，**不**复用旧会话（避免上下文无限增长），除非 `launch.mode='resume'`。

### 6.7 同一 cwd 的多个待办
- 同时只允许一个**写**会话（I3 + 租约）；其余待办启动时 `E_WRITE_LEASE_TAKEN`，对话框建议只读或「排在后面」。
- 排队语义（可选 v1.1）：`onLeaseTaken:'queue'` —— 会话 `queued`，持有者结束释放租约后自动接力。
- 多个只读待办可并行共享一个目录。

### 6.8 其他
- 总管同时提案启动同一待办：按 §4.3① 幂等，后到的提案标「已被处理」。
- 待办在文档里被人手改成不合规格式：绑定元数据缺失 → 退化为无绑定，会话照常保留，下次同步按 `🆔` 重建关联。
- 语言切换：mock 重建演示数据时保留绑定与新建会话（已在 `setLang` 处理）。

## 7. 事件与 API

### 7.1 平台 / 总管工具

| 调用 | 参数 | 返回 |
|---|---|---|
| `todo_launch(todoId, opts)` | `opts`：`agentId deviceId cwd writes mode('new'\|'resume'\|'attach') sessionId approval budget startedBy onLeaseTaken sendContext` | `{sessionId, taskId, queued}` 或错误码 |
| `todo_attach(todoId, sessionId, {sendContext})` | `todo_launch` 的 `mode:'attach'` 别名 | 同上 |
| `todo_unbind(todoId, sessionId?)` | 缺省为 `activeSessionId` | `ok` |
| `todo_mark(todoId, 'done'\|'review'\|'cancelled'\|'blocked', reason?)` | 人工状态变更；Agent 只能 `review/blocked` | `ok` |
| `session_mark_result(sessionId, messageId, on)` | 标结果 | `ok` |
| `agent_send(agentId, msg, {session?, cwd?, title?, writes?, task?})` | **`task` 参数与待办关联**：`task=tk_td_…` 时中枢据此找到待办并按 §3.2 同步状态；`session:'new'` 且带 `task` 时新会话自动绑定该待办 | 账本条目 |

错误码：`E_TODO_NOT_FOUND`、`E_ALREADY_LAUNCHED`、`E_WRITE_LEASE_TAKEN`、`E_NO_AGENT`、`E_AGENT_UNAVAILABLE`、`E_SESSION_NOT_FOUND`、`E_SESSION_BOUND_ELSEWHERE`、`E_NO_ENGINE_REF`。

总管用 `agent_send` 开的会话若带 `task` 且该任务由某待办派生，自动 `bind`；总管不得对 `done/cancelled` 待办的会话再发新活。

### 7.2 事件总线

`todo.launched`、`todo.state_changed {from,to,cause:'session'|'human'|'agent'}`、`todo.bound`、`todo.unbound`、`todo.result_marked`、`todo.completed {changesetId}`。收件箱/首页订阅 `state_changed` 渲染「待验收」「受阻」。

### 7.3 节点协议（沿用 `sessions.md` §5）

| 阶段 | 调用 |
|---|---|
| 拿租约 | `node.lease.acquire(device, cwd)`，失败返回持有者 → `E_WRITE_LEASE_TAKEN` |
| 新建/恢复 | `node.session.open({agentId, cwd, engineRef?, approval, budget})` → `engineRef` |
| 发提示 | `node.session.send(sessionId, prompt)`；忙则节点排队 |
| 状态流 | `node.session.event`：`started / output / approval_request / turn_end / error / blocked` → 驱动 §3.2 |
| 归档/解绑 | `node.lease.release`（归档会话） |

## 8. 界面

### 8.1 待办行与启动对话框

```
 ☐ 补交叉实验（小规模）            论文项目A · 今天        [● 等你 · Mac·Claude Code]
 ☐ 回复审稿人 2 的两个问题          论文项目A · 明天        [▶ 开始]
 ☐ 整理评测环境路径                 评测基础设施            [▶ 开始]
 ☑ 读完两篇待读论文
```

```
┌ 开始待办 ───────────────────────────────┐
│ 回复审稿人 2 的两个问题                   │
│ 交给谁                                   │
│  (●) 研究助理 · 推荐   服务器 — 擅长整理与写作│
│  ( ) Mac·Claude Code  我的 MacBook Pro   │
│  ( ) 办公室·Codex     离线 — 当前离线，会先排队│
│ 会话  [新会话 | 关联已有会话]              │
│ 工作目录  ~/code/experiments  (建议 chips) │   ← 仅 CLI 类
│ 权限  [可写 | 只读]                        │
│ ┌ ⚠ 该目录正由「评测脚本加 seed 参数」写入 [改为只读] ┐
│ 审批  [每步询问 | 自动改文件 | 全自动]       │
│ 预算  30 分钟 · 200k token                │
│ ▸ 将发送的第一条消息                       │
│                         [取消]  [开始]    │
└─────────────────────────────────────────┘
```

桌面为居中对话框，手机为底部抽屉（复用 `Overlay`）。「开始」在设备离线时变「排队开始」，在 `attach` 时变「关联并继续」。

### 8.2 会话头「关联待办」条（聊天页）

```
 ☑ 补交叉实验（小规模）                         [等你] 
 ┌ 关联待办  补交叉实验（小规模） · 完成标准 1/3  [请我验收] [标记完成] [取消关联] ┐
 │ 状态 · Mac·Claude Code · 我的 MacBook Pro · ~/code/experiments · 总管发起      │
```

- 仅会话有 `activeSessionId` 指向它的待办时出现；多个关联待办折叠成「N 个待办」。
- 「请我验收」→ `todo_mark(review)`，通知进入收件箱；「标记完成」→ `done`（会话运行中则确认是否停止）；「取消关联」→ `todo_unbind`。
- 每条 agent 消息的更多菜单有「设为结果」；已标记的消息显示淡色「结果」角标。

### 8.3 聊天左栏按待办分组
在 `sessions.md` §6 的 Agent 分组之外，增加一个**视图切换**「按 Agent / 按待办」：按待办时，有绑定待办的会话归入「待办：xxx」组（组头显示待办状态点，等你/待验收优先排在最上），无待办的归入「其他会话」。折叠规则与状态点沿用 v2（有「等你/运行中」默认展开）。会话行标题已带「☑」，两种视图下都可辨认。

### 8.4 首页 / 收件箱 / 控制台
- **首页（今天）**：待办行用 `TodoSessionChip`；顶部「待验收」计数（`review`）与「等你」（`waiting_user`）；总管提案的待办启动出现在待处理里。
- **收件箱**：`review` → 一张「验收」卡（结果摘要 + 完成标准勾选 + [通过][再改改（重开）]）；`blocked/failed` → 提问卡（换 Agent/重试/放弃）；写租约冲突不入收件箱，只在对话框里处理。
- **控制台**：任务列表中由待办派生的任务带「来自待办」链接；会话/租约视图显示「持有者：☑ 待办名」。「全部停止」同时把受影响待办降到 `ready`（沿用 `stopAll` 对任务置 `paused` 的做法）。

## 9. 与现有设计的衔接

1. **提案（§7.4）**：待办启动是提案的一种执行形态，批准绑定内容哈希；启动参数（Agent/目录/审批/预算）进入哈希，批准后改动需重新批准。
2. **自动批准（`autoApprove`）**：`launch.auto` 只在 `autoApprove` 对应类别开启且满足 §4.1 安全条件时生效。
3. **`sessions.md`**：本文不改会话规则；只增 `Session.todoIds`、`agent_send.task` 的待办联动、归档的解绑钩子。

### 9.1 离线期间的租约预占（说明）
前端无法在节点离线时拿到最终租约，预判用已知会话状态；离线启动先登记「期望租约」，上线后由节点裁决，冲突则会话转 `blocked` 并通知「目录已被占用」。

## 10. 验收用例

| # | 场景 | 期望 |
|---|---|---|
| A1 | 对 `ready` 待办点「开始」，默认参数 | 新会话（标题「☑ …」）、待办 `launching`→0.7s 后 `running`；会话 `todoIds` 含该待办；账本里有第一条提示，内容含文字/完成标准/来源/约定 |
| A2 | 会话 `waiting_user` | 待办 chip 变「等你」警示色；收件箱出现对应审批 |
| A3 | 会话一轮结束 | 待办 `review`，`resultSummary` 写入；会话里最后一条 agent 消息带「结果」 |
| A4 | 点「标记完成」 | 待办 `done`、`done:true`；已落定列表出现回执；`recur` 待办生成下一期 `open` |
| A5 | 对运行中待办再次「开始」 | `E_ALREADY_LAUNCHED`，返回现有 `sessionId`，不产生第二个会话；快速双击也只有一个 |
| A6 | 目标目录已有写会话，请求可写 | `E_WRITE_LEASE_TAKEN` 且带持有者；改只读后成功，新会话 `writes=false` |
| A7 | 选离线设备的 Agent | 启动成功 `queued:true`，会话 `queued`，待办 `launching`；不会自行进入 `running` |
| A8 | 验收不过点「重新打开」 | 默认 `resume`，复用原会话与 `engineRef`，首条消息含「重新打开」；无 `engineRef` → `E_NO_ENGINE_REF` 并可选新建 |
| A9 | attach 一个空闲会话 | 仅绑定，待办 `ready`（空闲）；`sendContext` 默认发一条上下文消息；会话正驱动别的待办 → `E_SESSION_BOUND_ELSEWHERE` |
| A10 | 归档绑定会话 | 待办 `activeSessionId` 清空、活跃态→`ready`、`sessionIds` 保留；会话写租约释放；`done` 待办仍为 `done` |
| A11 | 解绑 | 会话继续运行不受影响；待办回 `ready`；会话 `todoIds` 去掉该待办 |
| A12 | 运行中改待办文字 | 当前轮不被打断；会话队列多一条「待办已更新」 |
| A13 | `sensitive` 待办 | 推荐列表中服务器 Agent 不可选；提示只含设备端可见内容 |
| A14 | 中英切换 | 已启动的待办、新建会话、消息与任务保持；文案切换为对应语言 |
| A15 | `tsc --noEmit` 与 `npm run check:i18n` | 通过；`todoLaunch` 命名空间中英键一致 |

## 11. 后续（不在 v1）
排队接力租约（§6.7）、一个待办多 Agent 并行对比、自动验收的完成标准可机检语法、待办的批量启动（「今天 ready 的都跑」）。

## 12. Markdown 表示（文档为事实来源，2026-11-18）

v1.3 的原则落到待办与日程：**文档是事实来源，`store.todos` / `store.events` 只是对所有文档正文解析出来的派生索引**。人、Agent 改的是同一份文本；任何 store 动作（勾选、启动、绑定、确认日程……）都是对某个文档的一次 patch（经 `putDocumentBody`，一次用户手势 = 每个文档一次改动，撤销即恢复改前文本）。在文档页（或 Agent）直接改正文，会立刻反映到首页 / 日历 / 聊天待办条。

### 12.1 待办行

```md
- [ ] 补交叉实验 @due(2026-11-20) @prio(high) <!-- todo:t1 state=running sessions=se_cc1 active=se_cc1 task=tk_2 by=agent launch={"agentId":"ag_cc","cwd":"~/code/experiments","writes":true} -->
```

- 可见部分是普通 GFM：`- [ ]` / `- [x]` 决定 `done`；`@due(YYYY-MM-DD)` `@prio(high|medium|low)` `@project(名)`（在项目文档里默认就是该项目，不写）；行尾可有 `<!-- agent:名字@35m -->` 来源标记（保持在最末，校验器要求）。
- 行尾机器注释 `<!-- todo:ID key=value … -->` 存稳定 id 与机器字段，**本文 §2.2 的绑定状态靠它在“文档 → 索引 → 文档”之间无损往返**：

| key | 对应字段 | 备注 |
|---|---|---|
| `state` | `state` | 缺省 = 由勾选推导（已勾 → `done`，未勾 → `open`）；已勾选时忽略 |
| `by` | `by` | 缺省 `human`；有 `agent:` 来源标记也视为 `agent` |
| `sessions` `active` `task` | `sessionIds`（逗号分隔）`activeSessionId` `taskId` | §3、§5 的绑定 |
| `launch` | `launch` | JSON：`agentId deviceId cwd writes approval budget auto …` |
| `notes` `accept` `links` `src` | `notes` `acceptance` `links` `source` | 值含空格 / 引号时写成 JSON；`>` 转义为 `\u003e`，永远不会提前闭合注释 |
| `sensitive` `blocked` `result` `parent` `recur` | 同名字段 | |

- 值是**裸词**（无空白）或 **JSON 字面量**（`"…"` / `[…]` / `{…}`）。不认识的 key 原样保留。
- 没有注释的行（人手写的 `- [ ] 买牛奶`）同样是待办：id = `md_` + hash(文档路径 + 文本)；第一次被 patch 且需要落机器字段（或改了文字）时才把 id 固化进注释，所以勾选一条手写行不会多出任何注释。
- 同一文档里 id 重复，后出现的不进索引（校验 `E_TODO_ID_DUP`）。围栏代码块与 frontmatter 里的行不算待办。
- 新待办的去向：有 `project` 且存在同名项目文档 → 该项目文档；否则 `inbox/tasks`（不存在则创建）。追加位置：「待办 / Open tasks / Tasks」章节里最后一条任务之后，没有该章节则文末。

### 12.2 日程行

```md
- 2026-11-20 09:30-10:30 组会 @loc(会议室) @with(张三,李四) @project(论文项目A) <!-- event:e1 status=confirmed by=agent -->
- 2026-11-20 all-day 讨论期截止 <!-- event:e6 status=confirmed by=human -->
- 2026-11-20..2026-11-22 all-day 会议周 <!-- event:e9 status=pending by=agent -->
- 2026-11-21 23:00-2026-11-22 01:00 夜班
```

- 每月一篇 `calendar/YYYY-MM`（frontmatter `type: calendar`），行按开始时间排序；也可内嵌在任意文档里——**非日历文档里只有带 `<!-- event:… -->` 的行才算日程**。
- `status`：`pending | confirmed | cancelled`（缺省 `confirmed`）；`by`：`human | agent | sync`；其他机器 key：`synced` `local` `conflict`。时间为本地时间、分钟精度。
- 全部动作都是 patch：确认 = `status=confirmed`；改期 = 改时间段（跨月则从旧月文档删行、在新月文档追加）；新建 = 追加到当月文档（不存在则创建并挂到「日历」目录下）。

### 12.3 代码与校验

| 位置 | 说明 |
|---|---|
| `lib/mdCore.ts` | 注释 / 标签 / 行操作的共用纯函数；`MdIssue { code line params expected fix }` |
| `lib/mdTodos.ts` | `parseTodos(docPath, md)` `serializeTodo` `applyTodoPatch(md, id, patch)` `appendTodo` `removeTodo` `validateTodos` |
| `lib/mdEvents.ts` | `parseEvents` `serializeEvent` `applyEventPatch` `appendEvent` `removeEvent` `validateEvents` `eventDocPath` |
| `lib/mdIndex.ts` | `buildIndex(docs, bodyOf)`：所有文档 → `{ todos, events }` |
| `data/seedMd.ts` | 演示数据（`data/mock.ts`）转成 Markdown 行写进演示文档，id 不变，所以 §10 的绑定用例照常可跑 |
| `pages/docs/validate.ts` | 编辑保存时附加调用：`E_TODO_META` `E_TODO_PRIO` `E_TODO_STATE` `E_TODO_ID_DUP`、`E_EVENT_FORMAT` `E_EVENT_TIME` `E_EVENT_STATUS` `E_EVENT_META` `E_EVENT_ID_DUP`（`type: calendar` 的文档里，日期开头却不合语法的行也报错） |
| `scripts/md-roundtrip.mjs` | `node scripts/md-roundtrip.mjs`：解析 / patch / 追加 / 往返 / 校验自检（含真实演示文档） |

patch 的无损约定：只改目标那一行；其余字节原样返回；行内未知文字、未知机器 key、`agent:` 来源标记、缩进与项目符号样式、CRLF 都保留；patch 不改变任何东西时返回原字符串。
