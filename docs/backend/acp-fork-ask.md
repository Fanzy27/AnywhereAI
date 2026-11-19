# ACP fork / ask-without-disturbing 调研

## 1. ACP 规范（agentclientprotocol.com/protocol/schema 与 /protocol/draft/schema，WebFetch，部分页面被截断）
- 稳定：session/list(sessionCapabilities.list)、session/resume(.resume，不重放历史)、session/load(顶层 loadSession)、session/cancel(通知)、session/close(.close)、session/request_permission、terminal/*(client terminal 能力)。
- session/fork：draft 页标 UNSTABLE，需 agent 声明 fork 能力（flag 确切路径未核实，kimi 文档显示为 sessionCapabilities.fork）。请求 sessionId/cwd/mcpServers/cursorId(UNSTABLE)，响应新 sessionId，立即可 prompt。
- plan、子会话/嵌套 subagent：未核实规范层；claude-agent-acp v2 README 称支持 nested subagent transcripts（docs/subagent-sessions.md，未读）。

## 2. 各 agent 实际支持
- claude-agent-acp (github.com/agentclientprotocol/claude-agent-acp)：v2 提供 list/resume/fork；fork 不支持 cursorId(-32602)；fork 内部机制（新 id、是否写原 jsonl）未核实。Claude CLI/SDK 的 forkSession/--fork-session 是“用已有历史创建新身份”(oar claude.md:102)；并发控制同一 id、重复 transcript 在 OAR 中 unverified。
- kimi 0.42：advertises loadSession + list/resume/close/delete/fork (oar kimi.md:165)；fork 忽略 mcpServers。
- grok：用私有扩展 x.ai/session/fork，非标准 ACP。
- opencode acp：OAR 用 ACP；fork 未核实。gemini --acp：未核实（本机未装）。
- codex-acp：README 未见 fork/list（未核实）。Codex 原生有 `codex fork` CLI（本机 0.167.0-alpha.3.2），app-server 有 thread/fork，OAR 未探测（codex.md:1444,1816）。
- dsh：OAR 不走 ACP，用私有 plugin bridge（dsh.md:3）；DSH 内部有 session fork API（deepseek-harness notes 2026-06-30/2026-08-18 session-fork）。

## 3. ACP-direct vs OAR
- OAR：claude=stdin stream-json，codex=app-server，dsh=plugin host，仅 opencode/kimi/grok 等走 ACP（isolated，shared 全未准入，acp-shared-connection.md）。OAR 明确“不暴露 fork/list”。
- 换 ACP 会丢：steer/queue/withdraw、崩溃恢复、attribution（均为 OAR 对原生协议的映射）；ACP 无 steer（claude-agent-acp steering 仅 v1）。
- 可行：主路径保留 OAR，仅 fork/ask 另起 ACP（或原生 CLI）进程——旁路，不干扰主会话。

## 4. DS-Bot /btw
- docs/plans/2026-10-21-btw.md：/btw 卡片已移除，替换为 /side 侧边对话。取当前会话快照（截到工具调用均有结果的边界），同路由/思考强度/工具声明以复用前缀缓存，提示“只回答不调工具”，返回的工具调用不执行（重试一次，再犯即失败），不写入主会话历史，计 usage kind=side。
- 限制：快照落后于在飞步骤；无工具；人对 Bot，Bot 对 Bot 的 ask_bot 明确未做（需另行提案）。可作为 dsh 的 agent-to-agent ask 的实现基础，需宿主新增工具。

## 5. 建议（ask without disturbing 阶梯）
| agent | 首选 | 降级 |
|---|---|---|
| dsh | 宿主 side-chat 快照调用（暴露成工具） | DSH session fork API |
| Claude Code | 复制/fork 会话（claude -p --resume X --fork-session，或 claude-agent-acp session/fork）在新 id 上问 | 读 jsonl 摘要后新开只读会话 |
| Codex | app-server thread/fork（ephemeral）或 `codex fork` | 读 rollout 摘要新会话 |
| 其他 ACP(kimi 等) | session/fork（声明才用） | 新会话+摘要 |
## 需要构建
fork 适配层（按 agent 选路径）、只读/无工具策略、能力探测、清理 fork 产物、主会话并发锁风险测试。
## PoC
本机 claude 未装；codex 0.167 已装。用一次性拷贝的 CODEX_HOME/测试 session（不碰真实会话）验证 codex fork 与 app-server thread/fork；claude 需先装后用临时 HOME 测 --fork-session 是否写原 jsonl。
