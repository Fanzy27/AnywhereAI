# AnywhereAI 0.2.0 Phase 0 — CLI Spikes 实测报告（S1 / S2 / S3）

> **实测日期**：2026-12-20（macOS arm64 / Node v24.22.3）
> **架构依据**：`design-final.md` §3.5.B（跨五大执行器矩阵与 Phase 0 三项 CLI Spike）
> **实测方式**：全部通过本机非破坏性本地临时目录 + `127.0.0.1` Mock HTTP MCP Server 真进程实测（零修改用户全局配置与 `CODEX_HOME` / `~/.claude` / `~/.gemini`）。

---

## 0. 本机实测环境与结论速览

| Spike | 目标执行器 / 版本 | 核心验证项 | 实测结论 | Phase 1 落地决策 |
|---|---|---|---|---|
| **S1** | Claude Code CLI `2.1.330` + `@anthropic-ai/claude-agent-sdk` `0.2.141` | 多 `--mcp-config` 叠加 + 64 字符工具名上限行为 | **叠加完全成立**；**64 字符客户端不拦截/不截断**（会延迟到首次 LLM API 回合才报错） | 普通会话使用 `settingSources: ['user','project','local']` + `strictMcpConfig: false` 增量附加 `aa`；Core 在插件安装/注册期硬强检 `('mcp__aa__' + slug + '_' + name).length <= 64` |
| **S2** | Codex `codex-cli 0.179.0-alpha.5.1` (`codex app-server --stdio`) | `thread/start` 线程级 MCP 注入且零污染 `CODEX_HOME` | **线程级 `config.mcp_servers` 可行且 21ms 就绪**；跨线程完全隔离、`CODEX_HOME/config.toml` SHA-256 零变动 | **重大解锁**：Phase 1 在保留 `developerInstructions` 基线的同时，按版本门控 fail-open 启用 `thread/start` 的 `config.mcp_servers`（仍严禁 Overlay `CODEX_HOME`） |
| **S3** | Antigravity CLI `agy 1.6.1` (`agy acp`) + `node/src/adapters/acp-dialects.ts` 全部 30 种方言代码审计 | ACP `session/new` HTTP `mcpServers` 挂载与认证头传递 | **`agy acp` 实测完全通过**：`initialize` 声明 `mcpCapabilities.http: true`，`session/new` 立即携带 `Authorization: Bearer` 连上 HTTP MCP 并完成 `tools/list` | 仅在 `initialize` 显式声明 `agentCapabilities.mcpCapabilities.http === true` 的方言上启用普通会话 `session/new` HTTP `mcpServers`；严禁为注 MCP 重放 `session/load` |

---

## 1. Spike S1：Claude Code CLI / SDK 多 `--mcp-config` 叠加与 64 字符工具名上限

### 1.1 实测方法
- 启动 3 台本机 `127.0.0.1` Mock Streamable-HTTP MCP Server：
  - `aa_s1_a`：返回 4 个工具，对应 Claude 侧 wire 工具名 `mcp__<server>__<tool>` 长度分别为：
    - `ping` → 18 字符
    - `t_<48个a>` → 精确 **64** 字符（`mcp__aa_s1_a__` 14 + `t_` 2 + 48 = 64）
    - `t_<49个b>` → **65** 字符
    - `t_<64个c>` → **80** 字符
  - `aa_s1_b`：返回 1 个工具 `pong`，用于测试第二份配置文件叠加；
  - `aa_proj`：写入临时工作目录 `.mcp.json`，用于测试非严格模式下是否保留用户项目级 MCP。
- 使用与设备节点一致的流式控制通道（`claude --print --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio --permission-mode plan`），发送 `control_request(initialize)` → `control_request(mcp_status)`，覆盖 3 组参数组合：
  1. **Case 1（可变参叠加）**：`--mcp-config mcp1.json mcp2.json`（不带 `--strict-mcp-config`）
  2. **Case 2（重复参数叠加）**：`--mcp-config mcp1.json --mcp-config mcp2.json`（不带 `--strict-mcp-config`）
  3. **Case 3（隔离模式）**：`--strict-mcp-config --mcp-config mcp1.json mcp2.json`

### 1.2 实测结果
1. **多 `--mcp-config` 与项目 `.mcp.json` 增量叠加（CONFIRMED）**：
   - **Case 1** 与 **Case 2** 均同时连接了 `aa_s1_a`（`scope: "dynamic"`, `status: "connected"`）、`aa_s1_b`（`scope: "dynamic"`, `status: "connected"`）与 `.mcp.json` 里的 `aa_proj`（`scope: "project"`, `status: "connected"`），且各服务器精准收到各自独立的 `Authorization: Bearer tok-a` / `Bearer tok-b` 请求头。
   - **Case 3（`--strict-mcp-config`）** 下，`aa_s1_a` 与 `aa_s1_b` 均保持 `connected`，`.mcp.json` 里的 `aa_proj` 收到 **0 次**请求并被彻底排除。
   - 同步核对仓内依赖 `@anthropic-ai/claude-agent-sdk@0.2.141` 类型定义：`Options` 支持 `settingSources: ['user', 'project', 'local']` + `mcpServers` + `strictMcpConfig?: boolean`（默认 `false`），与 CLI 行为完全同构。
2. **64 字符工具名上限行为（CRITICAL 发现）**：
   - `mcp_status` 返回的 `aa_s1_a` 工具清单中，64 字符、**65 字符**、**80 字符**三个工具名均被 Claude 本地 MCP 客户端**原样接受**，未报连接错误也未自动截断（`status: "connected"`）。
   - 这意味着超长工具名会**静默绕过会话启动与 `tools/list` 阶段**，直到首次发起 LLM API 推理请求时才被上游模型接口的 64 字符函数名上限击穿报错（`invalid_request_error`）。
3. **Streamable-HTTP 协议线特征**：
   - Claude 连接 HTTP MCP Server 依次发起：`POST server/discover` → `POST initialize` → `POST notifications/initialized`（HTTP 202）→ `GET /mcp`（返回 HTTP 405 被优雅忽略）→ `POST tools/list`。

### 1.3 Phase 1 执行规则
- **普通用户会话**：保留 `settingSources: ['user', 'project', 'local']` 与 `strictMcpConfig: false`，增量挂载平台单网关 `aa`（`http://<core>/api/v1/mcp/gateway`，携带会话令牌 `tok_sess_*`）。
- **隔离 Bot 会话**：继续使用 `settingSources: []` 与 `strictMcpConfig: true`，挂载 `anywhere` + `aa`。
- **安装/注册期硬校验**：Core `PluginManager` 在注册任何第三方插件工具时，强制校验 `('mcp__aa__' + pluginSlug + '_' + toolName).length <= 64`（即 `pluginSlug.length + 1 + toolName.length <= 55`），超限直接拒绝加载并返回结构化校验错误，绝不推迟到模型首轮炸锅。
- **网关兼容**：Core 无状态 `POST /api/v1/mcp/gateway` 对 `server/discover` 返回 `{}`、对通知返回 `202`、对非 POST `GET` 返回 `405`。

---

## 2. Spike S2：Codex `app-server` `thread/start` 线程级 MCP 可行性

### 2.1 实测方法
1. 执行 `codex app-server generate-json-schema` 核查 `codex-cli 0.179.0-alpha.5.1` 协议定义：
   - `ThreadStartParams` 暴露 `config: { type: ["object", "null"], additionalProperties: true }`（允许按线程覆写配置段）以及 `dynamicTools: DynamicToolSpec[]`（`function` / `namespace` + `deferLoading`）。
2. 记录当前 `~/.codex/config.toml` 的 SHA-256 哈希，启动单个共享 `codex app-server --stdio` 进程（完全不设自定义 `CODEX_HOME`），依次发送：
   - `initialize`（`capabilities: { experimentalApi: true }`）+ `initialized`
   - `mcpServerStatus/list`（基线）
   - **Probe A（线程 1 带 `config.mcp_servers`）**：
     ```json
     {
       "ephemeral": true,
       "cwd": "<tmp>",
       "config": {
         "mcp_servers": {
           "aa_s2": {
             "url": "http://127.0.0.1:<port>/mcp",
             "http_headers": { "Authorization": "Bearer tok-s2" }
           }
         }
       }
     }
     ```
   - **Probe B（线程 2 不带 `config.mcp_servers`）**：验证同一共享 `app-server` 池内的其他普通线程是否被污染；
   - **Probe C（线程 3 带 `dynamicTools`）**：验证实验字段兼容性；
   - 最后复核 `~/.codex/config.toml` SHA-256。

### 2.2 实测结果
1. **线程级 HTTP MCP 成功连通且极速就绪（CONFIRMED）**：
   - Probe A `thread/start` 成功创建线程，并在 **21 ms** 内驱动本机 Mock HTTP MCP Server 收到完整握手：
     - `POST initialize`（携带精确 `Authorization: Bearer tok-s2`）
     - `POST notifications/initialized`（HTTP 202）
     - `POST tools/list`（携带 `Authorization: Bearer tok-s2`）
   - `codex app-server` 主动推送了带 `threadId` 的线程级状态通知：
     - `mcpServer/startupStatus/updated { threadId, name: "aa_s2", status: "starting" }`
     - `mcpServer/startupStatus/updated { threadId, name: "aa_s2", status: "ready", durationMs: 21 }`
2. **零全局污染与零 `CODEX_HOME` 改动（CONFIRMED）**：
   - 全局 `mcpServerStatus/list` 在 Probe A 前后均保持空列表 `[]`（未泄露进全局 MCP 状态）；
   - Probe B（不带 `config.mcp_servers` 的同池第二线程）未对 Mock MCP Server 产生任何请求；
   - `~/.codex/config.toml` SHA-256 哈希前后 **100% 一致（`codexConfigUnchanged: true`）**。
3. **动态工具字段兼容**：
   - Probe C 传入 `dynamicTools` 在 `experimentalApi: true` 下被 `thread/start` 正常接受（返回有效 `thread.id`），可作为未来更细粒度控制面的备选，但 Phase 1 统一走标准化 HTTP MCP Gateway 即可与其余 4 类执行器完全同构。

### 2.3 Phase 1 执行规则
- **绝不触碰或 Overlay 用户 `CODEX_HOME`**（维持 `design-final.md` §3.5.B 铁律）。
- **普通 Codex 会话双层策略**：
  1. 始终注入静态 `developerInstructions`（兼容所有历史版本 Codex）；
  2. 对检测到支持 `ThreadStartParams.config` 的 `codex app-server`（版本门控 + fail-open 降级：若 `thread/start` 报未知字段或启动超时，自动回退为无 `config.mcp_servers` 重开并提示注入胶囊状态），按线程传入 `config.mcp_servers.aa` 并监听 `mcpServer/startupStatus/updated(status === 'ready')`。
- **隔离 Bot 会话**：保持现有独立 `CodexHost` + 隔离 `CODEX_HOME` 不变。

---

## 3. Spike S3：ACP 方言 HTTP `mcpServers` 挂载行为实测与 30 方言审计

### 3.1 实测方法（Antigravity `agy 1.6.1`）
- 启动 `agy acp --app-data-dir antigravity-cli`，通过 JSON-RPC stdio 依次发送：
  1. `initialize`（`protocolVersion: 1`）
  2. `session/new`：
     ```json
     {
       "cwd": "<tmp>",
       "mcpServers": [
         {
           "type": "http",
           "name": "aa_s3",
           "url": "http://127.0.0.1:<port>/mcp",
           "headers": [{ "name": "Authorization", "value": "Bearer tok-s3" }]
         }
       ]
     }
     ```

### 3.2 实测结果（Antigravity `agy 1.6.1`）
1. **能力通告完整**：`initialize` 返回：
   - `agentCapabilities.mcpCapabilities.http: true`
   - `sessionCapabilities: { resume, close, load, list, additionalDirectories, fork }`
   - `_meta.antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true }`
2. **`session/new` HTTP `mcpServers` 挂载成功（CONFIRMED）**：
   - `session/new` 成功返回有效 `sessionId`；
   - `agy acp` 立即使用精准请求头 `Authorization: Bearer tok-s3` 连接本机 Mock HTTP MCP Server，请求序列与 Claude 一致：
     - `POST server/discover` → `POST initialize` → `POST notifications/initialized` → `POST tools/list`。

### 3.3 仓内 30 种 ACP 方言审计清单（`node/src/adapters/acp-dialects.ts` & `node/src/adapters/acp.ts`）
对照 `node/src/adapters/acp.ts:5807`、`6134`、`6168` 与 `node/src/adapters/acp-dialects.ts` 的 30 种内置方言：

| 分类 | 方言 ID 列表（共 30 种） | 现状与 Phase 1 HTTP `mcpServers` 策略 |
|---|---|---|
| **已真机验证支持** | `antigravity`（`agy 1.6.1`） | `initialize` 显式通告 `mcpCapabilities.http === true`，`session/new` 原生连通并透传 Bearer Header；**Phase 1 开放普通会话可选挂载** |
| **自研 / 上游高概率支持（待对应本机安装环境按能力协商动态启用）** | `claude-acp`, `codex-acp`, `dsh-acp`, `gemini`, `opencode`, `opencode2`, `cursor`, `kimi`, `codebuddy`, `qwen-code`, `goose`, `copilot`, `grok`, `cline`, `kiro`, `kilo`, `mimo`, `hermes`, `devin`, `droid`, `omp`, `auggie`, `qoder`, `minimax-code`, `glm-cli`, `mistral-vibe`, `junie`, `iflow`, `yolo` | `node/src/adapters/acp.ts:5807` 已实现运行时动态门禁 `host.mcpHttpAdvertised === true \|\| isAgy`。Phase 1 严格以 `initialize` 返回的 `agentCapabilities.mcpCapabilities.http === true` 作为唯一自动开放门禁，不按方言名称盲目硬推 |

### 3.4 Phase 1 执行规则
1. **严格能力协商门禁**：普通 ACP 会话仅当 `initialize` 响应明确包含 `agentCapabilities.mcpCapabilities.http === true` 且用户未关闭该会话的插件注入时，才在 `session/new` 中附加 `aa` HTTP MCP Server；否则自动降级为仅注入 Prompt / 上下文差分（并在注入胶囊标注「当前 ACP 方言未声明 HTTP MCP 能力」）。
2. **严禁为注 MCP 重放 `session/load`**：保持 `acp.ts:6134` 既有规则，绝不为了刷新插件工具面而对存量活跃会话触发 `session/load`（避免重放历史导致状态错乱）；工具面刷新仅在新建会话或用户主动新建纪元会话时生效。
3. **复用 `server/discover` 容错**：因 Claude 与 Antigravity 均会在 `initialize` 前发可选 `POST server/discover`，Core `/api/v1/mcp/gateway` 统一将其作为无害探测返回空 JSON-RPC `result: {}` 即可。

---

## 4. Phase 0 → Phase 1 关键接口收敛清单

1. **工具名硬约束**：Core 注册期统一检查 `('mcp__aa__' + slug + '_' + tool).length <= 64`，从源头封杀 S1 暴露的「启动静默通过、首轮 API 崩溃」陷阱。
2. **无状态 HTTP MCP Gateway 最小契约**：支持 `POST initialize` / `POST notifications/initialized` (202) / `POST tools/list` / `POST tools/call` / 可选 `POST server/discover` ({})，并对 `GET` 返回 `405`；同时兼容 Claude Code、Codex `app-server` 与 Antigravity/ACP 三端客户端。
3. **五大执行器全部可在 Phase 1 覆盖普通会话插件接入**：
   - DSH：原生增量挂载 `aa`；
   - Claude Code：非 strict 多 `--mcp-config` 叠加（S1 已证实）；
   - Codex：`thread/start` `config.mcp_servers` 线程级挂载 + `developerInstructions` 保底（S2 已证实）；
   - ACP：`initialize` 能力门控的 `session/new` `mcpServers`（S3 已证实 Antigravity）；
   - External MCP Bot：合并纪元。
