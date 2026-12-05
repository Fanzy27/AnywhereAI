# 为 AnywhereAI 贡献代码

[English](CONTRIBUTING.md)

感谢你关注并愿意参与 **AnywhereAI** 的共建！本文说明项目的贡献优先级、仓库结构、本地开发与测试流程、PR 规范，以及代码评审与合并机制。

---

## 1. 贡献优先级

我们大致按以下优先级评审与合并 PR：

1. **缺陷修复与数据安全** — 崩溃、文档同步/合并异常、会话丢失、状态机错误。始终最高优先级。
2. **跨平台兼容性** — macOS、Windows、Linux、iOS、Android 差异问题（路径处理、PTY/SSH 传输、桌面打包、移动端适配）。
3. **安全加固** — SSRF、符号链接/路径穿越、凭据防泄露、文档库五层写入校验、鉴权与令牌吊销。**如发现未公开安全漏洞，请勿提公开 Issue，参见 [SECURITY.md](SECURITY.md)。**
4. **性能与弱网韧性** — 断线重连连续性、低空闲 CPU/内存占用、大文档库与超长会话流畅度。
5. **生态扩展与体验打磨** — 新信息源桥接、ACP Agent 适配、MCP 预设、起步模板（Starter Packs）与 UI/UX 细节优化。
6. **文档与双语完善** — 排障指南、使用说明与中英文文案完善。

### 什么放外部桥接/Skill，什么合入主仓核心？

- **优先做成 Skill 或外部桥接（`skills/`、`bridges/` 或独立仓库）**：面向特定小众聊天工具、笔记软件或自定义数据流，通过标准 `/api/v1/ingest/push` 推送事件即可接入（见 [自定义信息源指南](docs/guide/custom-sources.zh-CN.md)）。
- **合入主仓核心连接器/适配器**：仅当该能力对大多数用户通用、且必须深度接入流式传输、OAuth 凭据保管或双向同步时才进入主仓。动手前请先提 Issue 对齐方案。

---

## 2. 动手前先搜索

为避免重复造轮子，开始写代码前请先花一分钟：

1. **搜索已有 Issue 与 PR（含已关闭/已合并）**：[Issues](https://github.com/Fanzy27/AnywhereAI/issues) · [Pull Requests](https://github.com/Fanzy27/AnywhereAI/pulls)。
2. **大功能、架构改动或新增数据库迁移（`server/core/migrations/`）**：请先开 Issue 或 [Discussion](https://github.com/Fanzy27/AnywhereAI/discussions) 讨论方案，确认方向后再写代码。
3. **认领已有 Issue**：在对应 Issue 下留言说明准备跟进，避免多位贡献者重复开发。

---

## 3. 仓库结构

| 目录 | 包名 | 职责 |
| --- | --- | --- |
| `packages/protocol/` | `@anywhereai/protocol` | 共享 Zod 协议契约、持久化时间线事件（`seq`）、MCP、项目与错误码 |
| `packages/docs/` | `@anywhereai/docs` | Markdown 解析、五层写入校验、预设包、Obsidian 导入与 ICS/RRULE |
| `server/core/` | `@anywhereai/core` | 个人中枢（Fastify + Postgres 16 / `pgvector`）、`commit()`、SSE 重放、MCP 与云端信源 |
| `agents/` | `@anywhereai/agents` | 服务端 Agent 运行时与 `anywhere-bridge` 插件（总管、只读监控员、项目管家） |
| `node/` | `@anywhereai/node` | 设备节点：出站 WSS、Claude/Codex/ACP 适配器、SSH Relay、写租约与 PTY |
| `web/` | `anywhereai-web` | Vite + React 19 + TypeScript 多端客户端与 PWA |
| `desktop/` | `anywhereai-desktop` | Electron 44 桌面壳（macOS / Windows / Linux） |
| `mobile/` | Capacitor 壳 | Android / iOS 原生移动客户端 |
| `bridges/` | CLI 桥接器 | 零依赖 Node 24 信息源桥接脚本 |
| `skills/` | 共享技能 | Agent 可读的 `SKILL.md` 指南 |
| `ops/` | 运维与发布 | 一键安装脚本（`install-server.sh`）、systemd、Nginx 与发布脚本 |

> 注：`web/`、`desktop/`、`mobile/` 和 `agents/` 各自独立维护 `package.json`，不在根 npm workspaces 内。详细架构见 [架构与安全](docs/guide/architecture.zh-CN.md) 与 [开发测试工作流](docs/DEV_TESTING_WORKFLOW.md)。

---

## 4. 本地开发与验证命令

环境要求：**Node.js `>= 24.9`**。

```bash
# 1. 安装并构建核心 workspaces（protocol / docs / core / node）
npm install
npm run build
npm run typecheck

# 2. 运行受影响的单元测试
npm --prefix packages/protocol test
npm --prefix packages/docs test
npm --prefix server/core test
npm --prefix node test

# 3. 服务端 Agent 运行时
(cd agents && npm install && npm run build && npm test)

# 4. 前端全套检查（中英文键对称、常驻指南、预设包、单测、生产构建）
(cd web && npm install && npm run check:i18n && npm run check:guides && npm run check:presets && npm test && npm run build)

# 5. 桌面壳单测
(cd desktop && npm install && npm test)

# 6. 桥接器与一键安装脚本语法检查（涉及改动时）
node --test bridges/test/*.test.mjs
bash -n ops/install-server.sh
```

桌面端与移动端打包详见 [BUILD.md](BUILD.md) 和 [mobile/README.md](mobile/README.md)。

---

## 5. 提交 PR 规范

### 分支命名

从 `main` 拉出语义清晰的短分支：

```text
fix/<简短描述>       # Bug 修复
feat/<简短描述>      # 新功能
docs/<简短描述>      # 文档改进
test/<简短描述>      # 测试补齐
refactor/<简短描述>  # 重构（不改外部行为）
perf/<简短描述>      # 性能优化
chore/<简短描述>     # 构建、CI、依赖维护
```

### 提交信息（Conventional Commits）

采用 `<type>(<scope>): <简明描述>` 格式（例如 `fix(node): ...`、`feat(web): ...`、`docs(guide): ...`）。常用 scope：`core`、`node`、`protocol`、`docs`、`agents`、`web`、`desktop`、`mobile`、`sources`、`bridges`、`skills`、`ops`、`release`。

### PR 质量红线

- **一个 PR 只做一件事**：不要把 Bug 修复、顺手重构和不相关功能混在同一个 PR 里。
- **Bug 修复必须附带回归测试**：证明修复前会失败、修复后通过；新功能同样强烈建议补充单测。
- **中英文文案对称**：修改或新增 `web/src/i18n/` 界面文案时，必须同时补齐 `en/` 和 `zh/`，且 `npm --prefix web run check:i18n` 必须通过。
- **外部贡献者无需修改 `AGENTS.md` §4 变更日志**：为避免并发 PR 互相冲突，外部 PR 不要求改动 `AGENTS.md` 日志表，由维护者按需整理。
- **第三方代码登记**：若复制或改编了第三方代码、协议或图标，必须在 [NOTICE](NOTICE) 注明来源与协议，并在 `LICENSES/` 附带对应许可全文。
- **零个人隐私与敏感信息**：严禁提交真实公网 IP、个人主机名、`/Users/<你的用户名>` 路径、个人邮箱、API Key、私钥或含个人信息的截图。测试一律使用 RFC 5737 示例 IP（`198.51.100.x`、`203.0.113.x`）、`hub.example.com`、`/Users/alice` 等占位数据。

### AI 辅助代码政策

我们欢迎使用 AI 编程助手（Claude Code、Codex、Cursor、Antigravity 等）协助开发，但要求贡献者对提交代码**负完全责任**：

- 在 PR 模板中如实勾选 AI 辅助披露项；
- **拒绝未经人工审查与实测的“批量丢 PR”**：提交前你必须亲自阅读全部 diff、跑通本地测试、并能在评审中解释清楚每一处实现决策。

---

## 6. 仓库治理：谁来审、怎么合并

### 维护者与代码所有权

- **项目主维护者（Project Lead）**：[@Fanzy27](https://github.com/Fanzy27) — 负责整体架构方向、安全边界、版本发布与维护者任命。
- **自动指派评审（CODEOWNERS）**：仓库通过 [.github/CODEOWNERS](.github/CODEOWNERS) 自动触发维护者评审；其中 `.github/`、`ops/`、鉴权/SSRF/SSH 安全模块、Agent 运行时安全围栏、依赖清单（`package*.json`）及许可证文件属于高敏感路径，必须经过核心维护者审核通过方可合并。
- **成为核心维护者**：持续贡献高质量 PR、积极参与 Issue 排查与 Code Review 的社区贡献者，会被邀请成为模块 Reviewer 或 Maintainer。

### 评审与合并流程

1. **CI 自动门禁先行**（`.github/workflows/ci.yml`）：PR 提交后自动跑构建、类型检查、i18n/预设包校验、单测及基础隐私/密钥 diff 检查。请先修绿所有必选检查项。
2. **响应周期**：维护者通常在 **3–5 个工作日** 内对新 Issue 做分类、对聚焦清晰的 PR 给出评审反馈（安全问题与严重回归会优先处理）。
3. **审批与合并方式**：
   - 合并到 `main` 需要 **至少 1 位维护者 / Code Owner 批准（Approve）** 且 **CI 全绿**；
   - 默认采用 **Squash and Merge**（保持 `main` 历史线性整洁，PR 标题遵循 Conventional Commits）；
   - 等待作者修改超过 30 天无响应的 PR 可能会被礼貌关闭，准备好后随时可以重新打开。

---

## 7. 社区与开源协议

- **设计讨论**：[GitHub Discussions](https://github.com/Fanzy27/AnywhereAI/discussions)
- **飞书交流群（中文）**：[点击加入飞书群](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2)
- **Discord（国际）**：[加入 Discord](https://discord.gg/K8H5nMB7Vq)
- **行为准则**：所有社区成员需遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

向本仓库提交贡献即表示你同意你的贡献按 **[Apache License 2.0](LICENSE)**（第 5 条）授权发布。
