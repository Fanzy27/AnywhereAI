# Fluidity B: DS-Bot / deepseek-harness / 开源项目调研

## 1 DS-Bot

## 2 deepseek-harness

## 3 Web 项目

## 4 推荐排序与风险

## 附：本地代码调研要点（DS-Bot / deepseek-harness，均 Apache-2.0 / MIT，可参考或 vendor）

### DS-Bot（data/research/DS-Bot，Apache-2.0）
- feed.js（146 行）：单条 SSE `feed`，事件 revision/live/message/stream/notice/room；`hello` 带 revision/seq，重连后客户端据此补漏；20s keepalive；150ms 合并 live 通知；单客户端队列 >512 即踢出，由客户端重连 + `hello`/`notices` 补齐（背压 = 丢弃慢客户端而非阻塞）。
- local-agents/claude.js：每会话一个 `claude --print --input-format stream-json --output-format stream-json --verbose` 进程，`--resume <id>`；resume 失败（stderr "no conversation found" / 0 turn is_error）标 resumeMissing，退化为重放最近 12 条/24KB；kill = SIGTERM，5s 后 SIGKILL；adapter.js 空闲 10 分钟关进程，下次提示 resume。
- discover.js：找 CLI（PATH+登录 shell PATH+常见安装目录），cleanEnv 去掉 API key/ANTHROPIC_BASE_URL 等变量以免串号。codex.js/acp.js/jsonrpc.js：codex 与 ACP 引擎适配。discover 不扫描 ~/.claude/projects（未核实，仅见 CLI 发现）。
- docs/plans/2026-11-13-parallel-sessions.md：同 Bot 并行会话 = 新开 Session，旧的后台继续跑；运行中的 part 只读 + Stop。
- 未核实：DS-Bot 对 CLI 内部 sub-agent（Task 工具）的专门处理，未在上述文件中见到。

### deepseek-harness（MIT）
- docs/subsystems/session-projection.md：会话 = 追加事件日志，`snapshot(session)` 同步返回 `{asOfSeq, values}`，与 page 切片同 tick 读取，保证 seq 一致；变更 feed 带 seq。适合模仿：快照 + seq 水位 + 增量。
- packages/client/connection：浏览器端 Remote RPC + 事件流重连，指数退避 base 500ms ×2 上限 10s（recovery-config.ts），connection generation 概念，`offline` 事件触发重连。
- docs/subsystems/agent-team.md + packages/subagent：sub-agent 是普通 Session 树（root SessionId 作 TeamId），消息带真实发送者 Session id；任务板协调。可模仿“子智能体 = 带 parent 的普通会话”。
- packages/acp：对外暴露 ACP server（JSON-RPC stdio），可 create/list/resume/close 会话。

## 3 Web 项目笔记（WebFetch 读 GitHub/文档页；GitHub API 被限流，提交日期多为 未核实）

| 项目 | 许可 | 热度/活跃 | 发现/恢复 | 流式/重连 | 子智能体 | 可复用 |
|---|---|---|---|---|---|---|
| slopus/happy https://github.com/slopus/happy | MIT | 24.7k★，5093 commits，最近提交日期 未核实 | `happy claude/codex` 包装 CLI，手机端接续；发现/恢复机制页面未写（未核实，需读 packages/happy-cli） | happy-server 做 E2E 加密中继同步，协议细节未核实；push 用独立 Worker | README 称可委派子智能体，内部实现 未核实 | 模仿其“CLI 包装 + 加密中继 + 手机端”架构；MIT 可 vendor 代码，但需先读源码 |
| coder/agentapi https://github.com/coder/agentapi | MIT | **2026-09-13 已归档**，1.5k★ | 无会话持久化/resume | 终端模拟抓屏，/events SSE，/message、/status | 无 | 不建议依赖（归档 + 启发式抓 TUI）；仅借鉴 stable/running 状态思路 |
| opcode https://github.com/winfunc/opcode | **AGPL-3.0** | 22.5k★ | 扫 ~/.claude/projects 列会话，可从会话浏览器 resume，checkpoint/分支时间线 | Tauri(Rust) process 模块起 CLI 子进程，捕获输出 | 自定义“CC Agents”（隔离进程），非 CC 内部 sub-agent | **只模仿，不 vendor**（AGPL 传染） |
| d-kimuson/claude-code-viewer https://github.com/d-kimuson/claude-code-viewer | MIT | 1.3k★，798 commits | 读 ~/.claude/projects/<proj>/<id>.jsonl，自动发现新会话；Zod 严格 schema；可 --claude-dir 改目录；resume 会生成新 session id | /api/sse 实时看日志，不依赖 Agent SDK（实现细节未核实） | Explorer 有 “agent sub-sessions” 与 sub-session modal | **最值得读的 jsonl 解析参考**，MIT 可 vendor schema/解析器 |
| sst/opencode https://github.com/sst/opencode；docs https://opencode.ai/docs/server/ | MIT | 227.8k★，22.9k commits | HTTP: GET /api/session（cursor 分页、parentID 过滤）、fork、interrupt、message 分页(cursor/type) | /api/event SSE，文档明说 “volatile”：慢消费者溢出即断、断线期间事件丢失；per-session log 接口 `after=seq&follow=true` 可续传 | 子会话 = parentID 链接的 session，删父级联删子 | 是自家 agent 不是外部 CLI 桥；**模仿** API 形态（cursor 分页 + seq 续传 + parentID 子会话） |
| ACP 协议 https://agentclientprotocol.com/protocol/session-setup | Apache-2.0(规范) | — | session/new、session/load（**必须经 session/update 回放全部历史**，需 loadSession 能力）、session/resume（不回放，需 sessionCapabilities.resume）；session/list 稳定性未核实 | session/update 通知流；prompt/cancel | — | 采用其语义作为 device node↔hub 会话抽象 |
| agentclientprotocol/claude-agent-acp（原 zed claude-code-acp）https://github.com/zed-industries/claude-code-acp | Apache-2.0 | 2.8k★ | v2 支持 new/list/resume(带回放)/close/delete/fork/status；可指定 CLAUDE_CODE_EXECUTABLE | 基于官方 Claude Agent SDK；prompt/cancel | v2 有 “Nested subagent transcripts”，见其 docs/subagent-sessions.md（未读） | **可作依赖/vendor**：Claude 侧最成熟的 ACP 适配 |
| zed codex-acp https://github.com/zed-industries/codex-acp | Apache-2.0 | 873★，**2026-07-22 已归档**，迁至 agentclientprotocol/codex-acp（基于 Codex App Server） | 页面未提 load/resume（未核实） | 未核实 | 未核实 | 依赖新仓库 @agentclientprotocol/codex-acp，需实测 |

注：未核实 coder 之外项目的 CC 内部 sub-agent（Task/sidechain）jsonl 落盘格式细节；claude-code-viewer 与 claude-agent-acp 的 subagent-sessions.md 是下一步最该读的两处。

## 4 推荐排序与风险

1. **ACP 语义 + claude-agent-acp / 新 codex-acp（依赖）**：device node 把各 CLI 统一成 ACP，会话 new/list/load(回放)/resume 现成；Apache-2.0。
2. **claude-code-viewer（vendor 解析/schema，MIT）**：做“CLI 自己开的会话”发现（扫 ~/.claude/projects jsonl，含 sub-agent 子会话），用于历史页；codex 的 ~/.codex/sessions 需自写（未核实有现成库）。
3. **DS-Bot feed.js + local-agents（模仿/少量 vendor，Apache-2.0）**：SSE hello+revision+seq、150ms 合并、512 队列踢慢客户端、20s keepalive；claude 进程 stream-json + --resume + 失败回放 + 10min 空闲回收 + SIGTERM→SIGKILL。
4. **deepseek-harness session-projection / connection（模仿，MIT）**：快照 `asOfSeq` + 分页同水位，退避 500ms×2→10s。
5. **opencode server API 形态（模仿）**：cursor 分页、parentID 子会话、`after=seq&follow` 续传，避免其 “volatile SSE” 缺陷——我们要事件带 seq 并可补发。
6. **happy（MIT，参考 E2E 中继/推送）**：若 hub 要端到端加密再深读；先别 fork（代码体量大、与 Expo 手机端耦合，未核实）。
- 不用：opcode（AGPL）、agentapi（已归档、抓屏）。

风险：① ACP 适配层对 Codex 迁移期不稳定；② 不同 CLI 的 jsonl 格式随版本变，需 Zod 容错；③ resume 会生成新 session id（viewer 所述），需做 id 映射/血缘；④ 慢客户端策略必须 hub 侧有 seq 补发，否则丢事件；⑤ CC 内部 sub-agent 只在 jsonl/SDK 中以 sidechain/子会话出现，hub 须按 parent 关联；⑥ 许可：DS-Bot Apache-2.0 需保留 NOTICE，AGPL 项目严禁拷贝。
