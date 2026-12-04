# 部署、引导、配对与打包 QA 遗留跟踪与未验证项

> 本文档记录在 `qa/deploy-onboarding` 全链路 QA 加固轮（提交 `a938bd9`）中发现、但因跨模块所有权边界、基线既有状态或本机环境限制而未在当次提交中修改或实测的事项，作为后续迭代的直接输入。
>
> **验证诚实原则**：凡受环境限制未真实执行的项目，均在 §3 显式标注「未验证」并给出后续验收方式。

---

## 1. 需跨组修复的遗留问题

以下 5 项均已对照源码核实真实存在，但所在文件位于本轮 QA 之外的模块边界，未直接修改：

| # | 归属模块 | 文件与符号 | 风险等级 | 核心现象 |
|---|---|---|---|---|
| 1 | `agents/` | `agents/runtime/preflight.mjs`（`TIMEOUT_MS`、`cleanup`） | 低 | 非数字 `AA_PREFLIGHT_TIMEOUT_MS` 退化为 `NaN`（立即超时）；缺 `SIGINT`/`SIGTERM` 清理钩子导致临时目录残留 |
| 2 | `node/` | `node/src/adapters/acp-dialects.ts`（`RESERVED_CUSTOM_IDS`、`validateCustomAcpAgent`） | 中 | 仅校验 `id` 保留字，未校验 `command` 路径/软链/PATH 是否指向内置 `dsh`/`ds-bot` |
| 3 | `server/core/` | `server/core/src/chief/model-config.ts`（`normalizeUrl`） | 中 | 未剥离端点后缀（`/chat/completions`、`/responses`、`/messages`、`/models`）及 Anthropic 末尾 `/v1` |
| 4 | `agents/` | `agents/runtime/models.mjs`（`discoverProviderModels`） | 低 | 仅跟踪 `has_more` + `last_id` 分页，缺 `next_page`/`nextPageToken` 支持与同源 SSRF/环路保护 |
| 5 | `node/` | `node/src/manager.ts`（`build`、`start`、`stop`） | 低 | 设备令牌被吊销（`node.auth.revoked` / `E_TOKEN_REVOKED`）后 `HubLink` 停机，但 `VaultReplica` 持续运行至 `manager.stop()` |

### 1.1 `agents/runtime/preflight.mjs`：`NaN` 超时退化与中断清理缺失

- **归属模块**：`agents/`（安装期离线总管预检）
- **位置与符号**：`agents/runtime/preflight.mjs:34`（`TIMEOUT_MS`）、`L36–L57`（`scratch` / `cleanup` / `hardTimer`）
- **现象与根因**：
  1. 第 34 行 `Math.max(10_000, Number(process.env.AA_PREFLIGHT_TIMEOUT_MS || 35_000))` 在环境变量为非数字字符串（如 `"abc"`）时 `Number(...)` 返回 `NaN`，`Math.max(10_000, NaN)` 仍为 `NaN`，导致 `setTimeout(..., NaN)` 退化为约 `1ms` 立即超时失败。
  2. 脚本仅在正常结束、`catch` 分支及 `hardTimer` 回调里执行 `cleanup()`，未监听 `SIGINT`/`SIGTERM`；若外部调用方在预检执行中强行终止进程，系统临时目录会遗留 `aa-chief-preflight-*` 目录。
- **影响范围**：外部传入非法超时值或安装期中断预检进程时触发，正常安装流程不受影响。
- **建议修复方向**：校验 `Number.isFinite(parsed)` 并在无效时回落 `35_000`；注册一次性 `SIGINT`/`SIGTERM` 处理器调用 `cleanup()` 后再退出。

### 1.2 `node/src/adapters/acp-dialects.ts`：自定义 ACP `command` 缺少 `dsh`/`ds-bot` 防护

- **归属模块**：`node/`（设备节点自定义 ACP Agent 校验）
- **位置与符号**：`node/src/adapters/acp-dialects.ts:1311`（`RESERVED_CUSTOM_IDS`）、`L1315–L1331`（`validateCustomAcpAgent`）
- **现象与根因**：桌面端 `desktop/src/setup.cjs`（`isBuiltinDshCommand`）与 `desktop/src/device-node.cjs`（`sanitizeConfiguredAgents`）已拦截通过绝对路径、`.exe`/`.cmd`、软链及 `PATH` 指向内置 `dsh`/`ds-bot` 的自定义命令；但 `node/` 共享入口 `validateCustomAcpAgent` 目前仅按 `RESERVED_CUSTOM_IDS` 拦截 `id === 'dsh'`（未含 `'ds-bot'`），未检查 `command` 的 basename、`PATH` 解析结果与 `realpath`。
- **影响范围**：仅影响绕过桌面 IPC、直接调用 `@anywhereai/node` 注册自定义 ACP Agent 的独立节点或脚本调用方。
- **建议修复方向**：在 `RESERVED_CUSTOM_IDS` 补充 `'ds-bot'`，并将 `command` 的 basename / 扩展名 / `PATH` / `realpathSync` 校验下沉至 `validateCustomAcpAgent`（保持桌面端与独立节点策略一致）。

### 1.3 `server/core/src/chief/model-config.ts`：`normalizeUrl` 未剥离端点路径与 Anthropic 末尾 `/v1`

- **归属模块**：`server/core/`（中枢侧 Chief 模型配置存储）
- **位置与符号**：`server/core/src/chief/model-config.ts:57–70`（`normalizeUrl`）
- **现象与根因**：`normalizeUrl` 仅校验 `http:`/`https:`、拒绝带认证信息的 URL 并裁剪末尾 `/`，未剥离误粘贴的 `/chat/completions`、`/completions`、`/responses`、`/messages`、`/models` 后缀及 query/fragment，也未在 `protocol === 'anthropic'` 时去掉末尾 `/v1`。桌面端（`desktop/src/model-gateway.cjs`）和 Web 端（`web/src/pages/settings/modelGateways.ts`）已完成协议感知规范化，但直接请求 `PUT /api/v1/server/chief-model` 的非桌面调用方仍可能落库造成下游 SDK 请求 `/v1/v1/messages`（404）的地址。
- **影响范围**：仅影响绕过桌面/Web 表单直接调用 `PUT /api/v1/server/chief-model` 的 API 调用方。
- **建议修复方向**：将 `normalizeUrl(raw, protocol)` 升级为协议感知规范化（与 `desktop/src/model-gateway.cjs` 和 `web/src/pages/settings/modelGateways.ts` 对齐），并在 `server/core/test/chief-model-config.test.ts` 补齐回归用例。

### 1.4 `agents/runtime/models.mjs`：`discoverProviderModels` 分页格式与安全守卫未与桌面端对齐

- **归属模块**：`agents/`（Chief 运行时模型目录自动发现）
- **位置与符号**：`agents/runtime/models.mjs:221–292`（`discoverProviderModels`）
- **现象与根因**：当前分页循环仅识别 `has_more === true` + `last_id`（拼接 `after_id=`），不支持部分兼容网关返回的 `after_id` / `next_cursor` / `next_page` 或 Gemini 风格 `nextPageToken`；未来扩展 `next_page` 跳转时也需与桌面端保持一致的同源 SSRF 校验（禁止携带 `Authorization`/`x-api-key` 跳往第三方源）和已访问 URL 环路守卫。
- **影响范围**：使用多页模型目录且采用非 `last_id` 分页协议的第三方网关时，Chief 运行时发现的模型列表可能只覆盖首页。
- **建议修复方向**：复用 `desktop/src/model-gateway.cjs` 的 `resolveNextPageUrl` + `visitedUrls` 分页机制，并在 `agents/test/` 增加分页与跨源 SSRF 拒绝单测。

### 1.5 `node/src/manager.ts`：设备令牌吊销后未主动停止 `VaultReplica`

- **归属模块**：`node/`（设备管理器与本地 Vault 副本同步）
- **位置与符号**：`node/src/manager.ts:69–94`（`build`）、`L122–L130`（`start` / `stop`）
- **现象与根因**：`build()` 构造 `new DeviceNode(...)` 时未传入 `onRevoked` 回调。当 Hub 发送 `node.auth.revoked` 或重连遭遇 `E_TOKEN_REVOKED` 时，`HubLink` 会立即进入 `revoked` 状态并清空 `device-token.json`（已实测零热循环重连），但 `start()` 拉起的 `VaultReplica`（`replica`）仍保持运行，直到上层显式调用 `manager.stop()` 才释放。
- **影响范围**：设备被远程吊销后、用户尚未手动断开或重启桌面应用前，`VaultReplica` 仍维持文件监听与同步循环（不会上传，因 token 已清空，但浪费后台资源）。
- **建议修复方向**：在 `manager.ts` 的 `build()` 中为 `DeviceNode` 接线 `onRevoked`，触发 `void replica?.stop(); replica = undefined` 并向上层透传可选的 `o.onRevoked?.()` 回调。

---

## 2. 存量基线问题（未改动文件，来自基线 `HEAD`）

以下 3 项问题在 `qa/deploy-onboarding` 启动前的基线 `HEAD`（`d6afbd2`）即已存在，涉及文件在本轮 QA 中均未修改：

1. **`@anywhereai/node` 测试文件 TypeScript 报错（5 处）**
   - **复现命令**：`npm run typecheck`（执行 `node/` 的 `tsc -p tsconfig.json --noEmit`；`docs`/`protocol`/`core` `typecheck` 与全工作区 `npm run build` 均为 0 错误）
   - **错误位置与现象**：
     - `node/test/agent-auth-recheck.test.ts:104,189,269`：`TS2571: Object is of type 'unknown'`
     - `node/test/link-resilience.test.ts:40`：`TS2741: Property 'closeSession' is missing in type ... TerminalController`
     - `node/test/session-reconcile.test.ts:88`：`TS2352` 强制转换为 `SessionEventDraft` 类型不重叠
   - **建议方向**：补齐上述 3 个测试文件中的 mock 类型标注与 `TerminalController.closeSession` stub。

2. **`@anywhereai/agents` 测试文件 TypeScript 报错（7 处）**
   - **复现命令**：`(cd agents && npm run typecheck)`（`agents` `npm run build` 与 `npm test` 218/218 均通过）
   - **错误位置与现象**：
     - `agents/test/chief-lifecycle.test.ts:6`：`TS7016` 缺少 `../runtime/chief-lifecycle.mjs` 类型声明
     - `agents/test/host-side-ask.test.ts:4`：`TS2307` 找不到 `@anywhereai/node` 声明（`agents/` 不在根 `workspaces`）
     - `agents/test/runtime-bot-host.test.ts:136,139,140`：`TS2339` `Error` 类型缺少 `code`/`details` 属性
     - `agents/test/runtime-project-bot-policy.test.ts:153`：`TS2554` 期望 2 个参数但传入 3 个
     - `agents/test/server-bundle-integrity.test.ts:10`：`TS7016` 缺少 `../../ops/verify-server-bundle.mjs` 类型声明
   - **建议方向**：为测试导入的 `.mjs` 补齐 JSDoc/声明或调整 `agents/tsconfig.json` 测试配置，并修复 `runtime-bot-host` / `runtime-project-bot-policy` 测试类型。

3. **`web/scripts/live-api.mjs:337`：`submitAnswer` 503 重试次数与断言不一致**
   - **复现命令**：`node web/scripts/live-api.mjs`
   - **错误位置与现象**：`web/scripts/live-api.mjs:337` 断言 503 `E_DEVICE_OFFLINE` 时 `submitAnswer` 仅请求 `1` 次（不自动重试），但实际请求 `3` 次（`actual: 3, expected: 1`）。原因是 `web/src/lib/api/answers.ts:53` 调用 `client.post(path, body, { idempotentRetry: 'safe_status_only', retries: 2 })`，而 `web/src/lib/api/client.ts:117` 对 `safe_status_only` 且状态为 `503`/`E_DEVICE_OFFLINE` 执行了 2 次重试。
   - **建议方向**：明确产品契约——若保留带幂等键的 503 安全重试，应更新 `answers.ts` 注释与 `live-api.mjs:337` 断言；若要求 `submitAnswer` 仅重试 429，应移除 `answers.ts:53` 的 `idempotentRetry`/`retries` 参数。

---

## 3. 受本机环境限制未验证项

以下项目因开发机平台（macOS arm64）、既有服务器端口占用或外部在线服务依赖限制，**本轮明确未验证**：

| # | 未验证项 | 状态 | 受限原因 | 建议验证方式（具备目标环境时） |
|---|---|---|---|---|
| 1 | Windows 桌面端打包与运行（`npm --prefix desktop run dist:win`） | **未验证** | 本机为 macOS arm64，未编译 NSIS 安装包，也未在真实 Windows 主机运行（跨平台路径/命令分支已做静态审计与单测） | 在 Windows x64 Runner 或实机执行 `npm --prefix desktop run dist:win`，安装 NSIS 包后冷启动验证 Local Edition、连接远端与重启持久化 |
| 2 | Linux 桌面端打包与运行（`npm --prefix desktop run dist:linux`） | **未验证** | 本机为 macOS arm64，未构建 AppImage / `.deb` 并在 Linux 桌面环境实测（注：Linux 服务端单包与 `install-server.sh` 已在真实 Linux x86_64 主机验证） | 在 Ubuntu/Fedora x64 桌面环境执行 `dist:linux`，安装 `.deb`/AppImage 验证启动、托盘、内嵌 PG 及远端配对 |
| 3 | Android Gradle / iOS Xcode 原生编译与真机联调 | **未验证** | 本轮未运行 Android APK 构建、iOS Xcode Archive 或真机扫码/深链联调（版本号对齐已纳入 `packaging-runtime-invariants.test.cjs` 自动校验） | 在带 Android SDK / Xcode 环境运行 `npx cap sync` + Gradle/Xcode 编译，并用真机扫描 `anywhereai-code` 二维码及点击 `anywhereai://` 深链完成配对 |
| 4 | 真实公网 Let's Encrypt IP / 域名证书签发与 6 小时自动续期 | **未验证** | 避免干扰现有公网主机 80/443 服务与触发 Let's Encrypt 线上速率限制（已验证 `--dry-run`、80/443 占口识别与 Caddyfile 生成逻辑） | 在 80/443 空闲的独立公网 Linux 主机执行默认 `install-server.sh`（公网 IP HTTPS）与 `--domain <fqdn> --email <addr>`，校验 `https://<host>/healthz` 证书链及 `anywhereai-ip-renew.timer` 续期执行 |
| 5 | 真实 Tailscale / Cloudflare Tunnel 隧道接入 | **未验证** | 测试环境未绑定真实 Tailscale 账号或 Cloudflare Tunnel 凭证（已验证 `--tunnel tailscale\|cloudflare` 参数解析、末尾 `/` 剥离与 dry-run 输出） | 在已登录 Tailscale 或配置 Cloudflare Tunnel 的 Linux 主机执行 `install-server.sh --tunnel tailscale\|cloudflare`，并从外部网络验证客户端直连与 WebSocket 建链 |
| 6 | 真实在线付费 LLM 驱动的 AI 配置助手端到端多轮装服 | **未验证** | 完整工具链、429/500 恢复、中止、脱敏与真实 SSH/SCP 均已通过可控本地 Mock LLM + 真实 Linux 主机分步验证，但未调用真实商用 LLM API 跑完无人值守多轮装服 | 使用独立测试 API Key（OpenAI / Anthropic）在隔离 `AA_SHELL_DATA` 桌面实例打开「AI 助手配置」，驱动其完成一台空白 VPS 的探测、安装、连服与模型同步全流程 |

---

## 4. 已知架构 / 裁剪边界备忘

- **`@trycua/cua-driver` 刻意裁剪与懒加载说明**（`desktop/scripts/runtime.mjs:124,144`）：
  - 桌面运行时瘦身步骤有意删除 `node_modules/@trycua` 以节省安装包体积，同时保留 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native`。
  - 该包仅在用户显式触发实验性 CUA（Computer Use Agent）能力时，才通过动态 `await import("@trycua/cua-driver")` 按需加载；不会在桌面应用启动、DSH 无头启动、`agents/runtime/preflight.mjs` 离线预检或常规对话/工具调用期间触发报错。
  - 若后续版本决定正式启用桌面端 DSH CUA 能力，需同步将 `join(nmRoot, "@trycua")` 从 `desktop/scripts/runtime.mjs` 的裁剪列表移出，并在 `desktop/scripts/verify-package.mjs` 中补充对应的二进制完整性校验。
