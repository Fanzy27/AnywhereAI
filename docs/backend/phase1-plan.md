# 后端第一阶段（P1）实施计划

日期：2026-11-19。依据：`architecture.md`（已定决策）、`dev-standards.md`（所有子智能体必读）。
目标：**打通最小闭环**——一个设备 + 一个 CLI Agent，经中枢，在 Web/桌面界面里看到会话并发消息；文档库与待办/日程走同一条写入管线。不求功能全，求骨架正确、协议稳、可测。

## 阶段划分与依赖

```
A 共享协议包 packages/protocol ─┬─► B core: 会话/时间线库 + 设备注册 + WS
                                 ├─► C 设备节点 node/（OAR + 会话发现 + 租约 + DSH 子进程）
                                 └─► E 前端接入（替换演示数据层）
D 共享文档包 packages/docs ──────► F core: 文档库 commit() 管线
B+F ──► G 总管桥接（anywhere-bridge、MCP 工具、摘要簿）  ← P2
```

P1 做 A、B、C、D、F 的骨架与测试；E 做最小接入；G 放 P2（依赖 B/F 稳定）。

## 任务拆分（文件所有权互不重叠）

| 任务 | 所有权目录 | 先决条件 | 验收 |
|---|---|---|---|
| **A 协议包** | `packages/protocol/**`、根 `package.json`（workspaces）、`tsconfig.base.json` | 无 | Zod schema：设备握手 `node.hello`、RPC 信封、事件信封（sessionId/agentPath/seq）、`AgentEvent`、错误码表（含 `E_WRITE_LEASE_TAKEN` `E_DEVICE_OFFLINE` `E_FORK_UNSUPPORTED` `E_GUIDE_UNREAD` `E_STALE_BASE`）；引入 AA `contracts/protocol/1.1` 的相关 schema 并标注来源；版本握手；往返/拒绝用例 |
| **D 文档包** | `packages/docs/**`；改 `web/src/lib/*`、`pages/docs/{validate,guides}.ts` 为依赖该包 | A 的 tsconfig 骨架 | 迁入 workbenchDoc/navDoc/md*/shard/guides/docTree/approval/allFiles/validate/guides，**行为不变**：前端 tsc、i18n、5 个脚本、build、桌面 smoke 全绿；Node 下可单测 |
| **B 会话库+WS** | `server/core/src/{sessions,devices,ws,db}/**`、`server/core/migrations/**` | A | Postgres schema（devices、tokens、sessions、events(seq)、digest 预留表）；设备配对与令牌（哈希、吊销）；WS 双向 RPC；事件写入→快照 `asOfSeq`→`/events?after=seq`；慢消费者断开后补发；集成测试（含断线重连、乱序、重复） |
| **F 文档库管线** | `server/core/src/docs/**` | A、D | `commit(changeset)`：解析→五层校验→修订→变更集→索引→事件；`E_STALE_BASE`；agent 写入读指南校验；撤销=逆变更集；Markdown 为事实来源，待办/日程为派生索引；测试沿用前端自检用例 |
| **C 设备节点** | `node/**`、`desktop/src/**`（仅新增 `dsh-host.cjs`、`device-node.cjs`、IPC 白名单扩展） | A | WS 客户端（重连、令牌）、`node.hello` 能力声明、OAR 接入（探测/开会话/事件→协议）、CLI 会话发现（claude-code-viewer 解析；Codex 列表）、目录写租约、DSH+ds-bot 子进程宿主（`fork(host.mjs)`，Electron 44）、数据位置解析与校验（`data-locations.md` §2）；**用 OAR testing 运行时做脚本化回放测试**；不执行 Hub 下发的任意命令 |
| **E 前端接入** | `web/src/lib/{store,api}*.ts` 新增 `lib/api/**`；`pages/settings/` 新增「存储位置」「设备」 | A、B 的接口 | 有 `VITE_AA_API` 时走真实后端，否则保持现有演示数据；会话页订阅真实事件；离线缓存沿用 `lib/cache.ts` |

## 并行与冲突控制

1. **先做 A（单智能体，半天）**：它产出 workspaces 骨架，其它任务都依赖它。A 完成并我核对通过后，B、C、D 才能同时开。
2. **A 之后并行**：B、C、D 三个子智能体，所有权目录互不重叠。F 等 D 完成后再开（它用 D 的包）。E 等 B 的接口稳定后开。
3. 公共文件（根 `package.json`、`tsconfig.base.json`、`.nvmrc`、根 `NOTICE`、`docs/upstream-patches.md`）**只由我或 A 修改**，其他智能体通过报告提出改动请求。
4. 每个任务完成后我读证据（命令输出）再放行下一步，不转述子智能体的结论。

## 每个任务统一要求（来自 `dev-standards.md`）

- 先读相关设计文档与参考实现，交付里标注每个模块来源（fork/依赖/引入/参考/自写）。
- 通用性：无个人路径/用户名/密钥；位置走 `data-locations.md`；仅用隔离目录与 mock 模型。
- 质量门槛：strict TS、Zod 入口校验、单测与集成测试、前端与桌面回归不退步、安全基线、结构化日志。
- 报告按模板：已验证（命令+输出）/ 未验证 / 偏离设计 / 需要决策 / 对他人文件的改动。

## 需要你提前知道的取舍

- **core 的 Postgres 在本机开发如何跑**：用 Docker？本机未确认已装；备选 `pg-mem`/embedded-postgres 做测试。我会让 B 先查本机可用的方式，不行就用 embedded-postgres，不替你装系统软件。
- **文档包迁移是行为保持的重构**，是风险最集中的一步（前端 5 个脚本 + build + smoke 就是它的回归网）。
- P1 **不含**：总管桥接、MCP 工具、摘要簿、摄入、推送、飞书/CalDAV、CLI 真 fork、computer use 实测。这些在 P2+。
