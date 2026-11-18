# AnywhereAI 平台（客户端）

个人多设备 Agent 平台的客户端部分。设计见上级目录的 `AnywhereAI_平台方案_v1.3.html`。

| 目录 | 内容 |
|---|---|
| `web/` | 界面（Vite + React + TS），目前使用演示数据。设计规范见 `web/DESIGN.md` |
| `desktop/` | Electron 壳：macOS / Windows / Linux |
| `mobile/` | Capacitor 壳：Android / iOS |
| `docs/` | 规格文档（`sessions.md`：设备上 Agent 的多会话管理） |
| `BUILD.md` | 构建、签名、安装步骤 |

质量检查（在 `web/` 下，需 Playwright + Chromium）：`scripts/audit.mjs`（可用性/可访问性审计，`--batch` 批量）、`scripts/noise.mjs`（色块密度）、`scripts/e2e.mjs`（跨页面流程）、`scripts/contract.mjs`（手机壳原生调用契约）；桌面壳 `desktop/scripts/smoke.mjs`。
