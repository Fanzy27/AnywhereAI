# 设备上 Agent 的多会话管理（规格 v1，2026-11-18）

补充平台方案 v1.3 §6（Super Agent）。前端已按本规格实现（`web/src/data/types.ts` 的 `Session`、`web/src/pages/chat/`）；后端接入时以本文为准。

## 1. 为什么需要「会话」这一层

Claude Code、Codex CLI、dsh 这类 Agent 原生就是多会话的：每个会话有自己的引擎会话 id 和工作目录，可以恢复（例如 `claude --resume <id>`）。DS-Bot 的本地 Agent 接入也是「一个 Bot 会话对应一个 CLI 会话」。

如果平台把「一个 Agent」当成「一条对话」，会出现三个问题：同一台 Mac 上的 Claude Code 同时在做两件事时无处安放；总管派的活和你自己开的活混在一起；在设备终端里直接打开的会话平台看不到。

## 2. 模型

```
设备 Device ──< Agent（引擎 + 账号，如「Mac 上的 Claude Code」）──< 会话 Session ──< 消息
```

| 字段 | 说明 |
|---|---|
| `id` | 平台会话 id |
| `agentId` | 所属 Agent |
| `title` | 人能看懂的名字（总管或你起；设备上发起的取首条消息摘要） |
| `cwd` | 工作目录（CLI 类 Agent） |
| `engineRef` | 引擎自己的会话 id，用于恢复上下文 |
| `state` | `running` 运行中 / `waiting_user` 等你 / `idle` 空闲 / `queued` 排队（设备离线或轮次未结束）/ `archived` 已归档 |
| `startedBy` | `you` / `chief` / `device`（在设备上直接打开，被节点发现并同步） |
| `writes` | 是否持有该目录的**写入租约** |
| `taskId` | 关联的平台任务（总管开的会话一般都有） |
| `queued` | 排队中、等当前轮次结束再发的消息数 |

总管（Super Agent）只有**一个长期会话**，由 DS-Bot 的上下文管家负责压缩与换段，用户看到的始终是一条对话。

消息增加两个字段：`sessionId`，以及 `from: 'you' | 'chief'`（用户角色的消息是谁说的）。

## 3. 规则

1. **一轮不被打断**：会话正在运行时，新消息（不论来自你还是总管）进入队列，显示「排队中」，当前轮次结束后按顺序发出。停止是单独的动作（「停止」按钮 / `agent_stop`）。
2. **一个目录一个写者**：同一设备上同一工作目录，同一时间最多一个会话持有写入租约；其他会话只能只读。新建会话时若目录已有写者，写入选项不可选并说明是哪个会话在写。租约随会话归档或你手动释放而释放。
3. **谁说的话要标清楚**：总管发进其他 Agent 会话的话以「总管 →」显示在左侧，带细线，与你的话（右侧淡底）区分；会话头部写明「总管为任务开的会话」。
4. **设备离线**：会话保留，状态为排队；发出的消息排队，设备上线后投递。超过任务允许的等待时间，由总管改派或问你。
5. **设备上直接打开的会话**：节点定期扫描引擎的会话目录（如 Claude Code 的项目会话记录），把新会话以 `startedBy: device` 同步上来；默认只同步元数据和最近消息，从平台继续发消息时使用 `engineRef` 恢复。
6. **归档不删除**：归档的会话从列表隐藏，可恢复；引擎侧的会话记录不动。
7. **列表默认只显示活跃会话**：运行中、等你、排队，或 24 小时内有动静；其余折叠为「更早 N 个」（Hick / Miller）。

## 4. 总管的工具（对平台方案 §6.3 的修订）

```
agent_sessions(agentId, {active?: boolean})            → 会话列表（含 state、cwd、writes、queued）
agent_send(agentId, msg, {
  session?: string | 'new',                            // 指定会话；'new' 新建
  cwd?: string, title?: string, writes?: boolean,      // 新建时使用
  task?: string
})                                                      → { sessionId, queued: boolean }
agent_ask(agentId, msg, {session?, timeout})            → 同步等待简短回答（不持有写租约）
agent_transcript(sessionId, range)                       → 会话记录片段
agent_stop(agentId | sessionId)
session_archive(sessionId)
```

不指定 `session` 时，总管按顺序选择：
1. 同一 `task` 的未归档会话；
2. 同一 `cwd`、空闲、权限满足的会话；
3. 新建（需要写入且目录已有写者时，返回 `E_WRITE_LEASE_TAKEN`，总管应排队或问你，不能抢占）。

每次 `agent_send` 都记入消息账本，用户在该会话里能看到原文。

## 5. 节点协议增加的方法

| 方法 | 方向 | 说明 |
|---|---|---|
| `node.session.list` | 中枢 → 设备 | 列出某 Agent 的引擎会话（含设备上直接打开的） |
| `node.session.open` | 中枢 → 设备 | 新建或按 `engineRef` 恢复会话，返回 `engineRef` |
| `node.session.send` | 中枢 → 设备 | 发送一条消息；会话忙时由节点排队 |
| `node.session.event` | 设备 → 中枢 | 流式输出、状态变化、审批请求、轮次结束 |
| `node.lease.acquire / release` | 中枢 → 设备 | 目录写入租约（节点为最终裁决方，避免中枢与设备时钟/状态不一致） |

## 6. 界面对应（已实现）

- 对话页左栏：按 Agent 分组，组标题 = 状态点 + Agent 名 + 设备名 + 「新建会话」按钮；行 = 会话名 + 状态/发起方/目录 + 时间。总管固定在最上。
- 会话头：会话名，下方一行灰字（状态 · Agent · 设备 · 目录）；运行中才出现「停止」；「…」菜单含查看任务、查看 Agent、归档。
- 上下文行（仅非总管会话）：由谁发起、是否持有写租约或因他人写入而只读。
- 新建会话对话框：名称、工作目录（带已用目录建议）、权限（可写/只读，目录被占用时可写不可选）。
