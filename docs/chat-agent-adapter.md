# 聊天：智能体适配接口（chat-agent-adapter）

前端只认两样东西：`AgentEvent` 事件流（`web/src/lib/agentEvents.ts`）和检测结果（`web/src/lib/agentAdapter.ts`）。
真实适配器跑在设备节点里，经 `node.session.*` 与 hub 通信；目前前端用 `lib/mockAgentRun.ts` 模拟事件源。
设计依据：`docs/agent-chat-reference.md` §3/§5。引擎表与权限映射参考 DS-Bot `local-agents/engines.js`（Apache-2.0），事件折叠逻辑参考 DSH（MIT）。

## 数据流

```
引擎(Claude Code / Codex / DSH / ACP) → AgentAdapter.events → hub → web: appendEvent() → foldEvents() → TNode[] → Transcript
```

`foldEvents` 把事件折成显示节点：user、assistant（流式）、thought（折叠）、tool（单行，可展开详情和 diff）、plan、approval（接管输入区）、question、notice，以及排队消息、结果标记、`from: 'chief'` 标签。事件按 `id`/`callId`/`requestId` 幂等合并，重放同一批事件结果不变。

## 接口

```ts
interface AgentAdapter {
  kind: 'claude' | 'codex' | 'acp'
  detect(): Promise<{ found; path?; version?; signedIn?: 'yes'|'no'|'unknown' }>
  listModels(): Promise<ModelInfo[]>
  listSessions?(cwd?): Promise<EngineSessionMeta[]>      // 发现设备上直接开的会话
  open({ cwd, engineRef?, mode, model?, effort? }): Promise<{ engineRef }>
  close(engineRef): Promise<void>
  prompt(engineRef, input: UserInput[]): Promise<void>    // text / image(base64) / file(path)
  steer?(engineRef, input): Promise<boolean>              // 运行中插话；不支持则前端禁用「立即插话」
  cancel(engineRef): Promise<void>
  setMode(engineRef, mode: 'read'|'write'|'full'): Promise<void>
  setModel?(engineRef, model): Promise<void>
  answerApproval(requestId, 'allow_once'|'allow_always'|'deny'): void
  answerQuestion?(requestId, answers): void
  compact?(engineRef): Promise<void>
  events: AsyncIterable<AgentEvent>
}
```

## 权限映射（`ENGINES[].modes`）

| 档位 | Claude Code | Codex | DSH | ACP |
|---|---|---|---|---|
| read | `plan` | `read-only` | `read-only` | `ask` |
| write | `acceptEdits` | `workspace-write` | `workspace-write` | `accept-edits` |
| full | `bypassPermissions` | `danger-full-access` | `full-access` | `bypass` |

「完全访问」在界面上需二次确认。effort 仅 `efforts: true` 的引擎显示（Claude Code、Codex）。

## AgentEvent 类型

`user`、`message`、`turn.start/end`（reason：done/cancelled/error/overflow）、`text.delta/end`、`thought.delta`、`tool.start/update`（kind：read/edit/run/search/web/other；update 可带 output、diff、exitCode）、`plan`、`approval.request/resolve`、`question.request/resolve`、`usage`、`compaction`、`state`、`result`。完整定义见 `agentEvents.ts`。

适配器职责：把引擎原生事件翻成上述类型；每个 `approval.request` 必须带 `options`（引擎给的选项名原样展示）；会话中断时前端会用 `sealInterrupted` 收尾未完成的工具和审批。

## 接入新引擎

1. 在 `ENGINES` 加一条（id、command、loginHint、modes、models）。
2. 节点侧实现 `AgentAdapter`，ACP 类引擎可复用通用 ACP 适配器（`<agent> --acp`）。
3. `detect()` 返回的状态映射到界面：`ready` 可用；`needs_login` 显示登录命令；`missing` 显示安装命令；`unknown` 未检测。
4. 把 `mockAgentRun` 换成真实事件源即可，Transcript/Composer 不用改。

## 连接智能体界面

`features/chat/ConnectAgent.tsx`：按设备列出引擎与状态，入口在「新建会话」对话框的「连接智能体」按钮。检测数据当前来自 `mockDetect(deviceId, platform)`，替换成各设备节点的 `detect()` 结果即可。

## 许可

逻辑参考 DSH（MIT）、DS-Bot 与 Agents-Anywhere（Apache-2.0）；未拷贝 AGPL 项目代码。若后续直接复制代码，需保留原版权声明。

## OAR：接入其他 Agent 的首选底座（2026-11-18 补充）

参考仓库 `botiverse/oar`（Apache-2.0，已克隆到 `data/research/oar`）。OAR 是「所有 Agent harness 的统一编程接口」，dsh 文档里也有 dsh runtime 适配（`docs/runtimes/dsh.md`）。覆盖 Claude Code、Codex、DSH、Cursor、OpenCode、Pi、Kimi、Qwen、Grok、CodeBuddy、Devin、Factory 等。

**结论：设备节点不再自己写每个 CLI 的驱动，改为在节点里用 `@botiverse/oar`，把它的事件转成我们的 `AgentEvent`。** 这取代前文「用 TypeScript 重写 DS-Bot local-agents」的方案（DS-Bot 仍作为权限档位映射、CLI 探测的参考）。

| 我们的需求 | OAR 对应 |
|---|---|
| 探测引擎是否安装/登录 | `runtime.installation()`、`inventory`、`login`（`docs/spec/install.md`、`login.md`） |
| `node.session.open` + `engineRef` 恢复 | `runtime.session(installation, { cwd, model, resume: session.id })`，可跨进程恢复 |
| 一轮不被打断、排队、steer | `session.deliver()`：能 steer 就插话，不能就排队；`prompt/steer/queue/withdraw/abort` 都返回 accepted/rejected + 类型化错误码 |
| 停止 | `abort` |
| 压缩 | `compact`（运行时原生支持时） |
| 事件流 | `session.events()`：每条带 `seq` 与 `agentPath`（`[]` 为根，子智能体带路径），`rawEvents()` 保留原生载荷 |
| 不支持的选项 | 打开前即拒绝（`refusedSessionOptions`），不会静默丢弃——前端据此隐藏选择器，不按引擎名判断 |
| 我们自己的工具（doc_*、task_*） | `serveMcpTools` 把宿主工具挂给任何运行时 |
| 总管派活给其他 Agent | `@botiverse/oar/agents` |
| 前端折叠视图 | `@botiverse/oar/observe`（浏览器内可用）；我们自己有 `foldEvents`，两者可对照 |
| 测试 | `@botiverse/oar/testing`：脚本化运行时，无需二进制或登录 |

**事件映射**：`web/src/lib/oarBridge.ts`（纯函数 `createOarMapper`）。`turn_started/turn_ended` → `turn.start/end` + `state`；`text_delta` → `text.delta`；`reasoning` → `thought.delta`（redacted 不显示）；`tool_call_started/ended` → `tool.start/update`；`app_request` → `approval.request`；`usage`、`compaction_*` 直通。`agentPath` 非空（子智能体）的事件不进根转写。

**未核实 / 需要在接真实后端时处理**
- `app_request` 只带 `requestId` 与原生 `type`，审批/提问的具体内容要由节点从原生请求里解析后再转发。
- `tool_call_input`（完整参数）与 `tool_call_input_delta` 目前不映射，由节点合并进 `tool.start` 再转发。
- OAR 的 `session.list`（发现设备上直接打开的会话）能力因运行时而异，未逐个核对；sessions.md 第 5 条的扫描规则仍需确认每个运行时是否支持。
- 以上映射依据 `contracts/records.ts` 的类型阅读，没有实际跑过 OAR。
