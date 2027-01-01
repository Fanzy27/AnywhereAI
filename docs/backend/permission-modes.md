# 权限档位与各 Agent 原生权限模式

> 唯一事实源：`packages/protocol/src/permission-modes.ts`（`ENGINE_PERMISSION_CATALOGS`）。
> 设备适配器、派活工具和 Web 显示都读这一张表；改映射只改那个文件，本文档随之更新。
> 平台全局默认权限档位为 **`full`（完全访问权限 / 免审批）**（`DEFAULT_SESSION_PERMISSION_TIER = 'full'`），覆盖新建会话、新建项目、Super Agent / Project Bot / Todo / Proposal 派活与设备节点默认配置（服务端受限 Bot 与 `agent_ask` 旁路只读边界保持不变）。

## 1. 平台三档

| 档位 | 中文名 | 含义 | 写租约 |
|---|---|---|---|
| `read` | 只读 | 只读探索 / 计划，不改文件 | 不取 |
| `write` | 工作区可写 | 工作区内可改；越界或高风险操作仍要审批 | 取 |
| `full` | 完全访问（免审批，**全局默认**） | 命令与文件修改不再逐条弹审批卡；**提问类请求仍等用户回答** | 取 |

档位只描述「平台期望」。会话里**实际**生效的是下表的原生模式，界面优先显示原生模式名（设备实时上报的值），档位名作为解释。

## 2. 映射表

| Agent | `read` | `write` | `full` | 免审批实现 | 备注 |
|---|---|---|---|---|---|
| Claude Code | `plan` | `acceptEdits` | `bypassPermissions` | CLI 原生 | 另有 `default`（全部询问）；CLI 还接受 `dontAsk`、`auto`。启动参数始终带 `--allow-dangerously-skip-permissions`，所以会话中途可切到 `bypassPermissions` |
| Codex | `read-only` | `workspace-write` | `danger-full-access` | CLI 原生 | 沙箱 + 审批策略成对下发：前两档 `approvalPolicy=on-request`，`full` 为 `never` |
| DSH / Super Agent | `read-only` | `workspace-write` | `danger-full-access` | CLI 原生 | 通过运行时 `setSandboxMode` 生效（全局默认 `danger-full-access`） |
| Antigravity (`agy acp`) | `default` | **`auto`**（不可用时回退 `accept-edits`） | **`turbo`**（wire `accept-edits` / 回退 `default` + `--dangerously-skip-permissions` + 平台自动批准） | 启动参数 + 平台自动批准 | 模式列表：`default` / `accept-edits` / `auto` / `plan` / `turbo`。`turbo` 为完全访问模式（Run all commands without restrictions），底层向 `agy` 下发 `accept-edits`（不可用时回退 `default`）并由平台自动批准权限请求（不依赖 `auto` 的 OS 终端沙箱与灰度开放；提问类 `interaction_*` 仍发给用户）。见 §3 |
| Gemini CLI | `plan` | `autoEdit` | `yolo` | CLI 原生 | `yolo` 需要启动参数 |
| 其他 ACP Agent | 各 dialect 的 `permissionModes` | 同左 | 同左 | 平台自动批准 | 见 `node/src/adapters/acp-dialects.ts` |

## 3. Antigravity 为什么卡住，以及修了什么

**实测（agy 1.5.19，经平台 ACP 适配器，同一提示词跑两条独立 shell 命令）：**

| 原生模式 | shell 调用 | 审批卡 |
|---|---|---|
| `accept-edits`（旧的 `write` 映射） | 2 | 2（`ls -la`、`cat a.txt`） |
| `auto`（新的 `write` 映射） | 2 | 0 |

`accept-edits` 只自动批准**文件编辑**，每条命令（连 `ls`）仍发 `session/request_permission`，平台原样转成审批卡 → 会话卡在等待批准。修复：

1. `write` 档位改映射到 `auto`（批准编辑和安全命令，不可逆操作仍询问）。
2. `full` 档位：新会话启动时带 `--dangerously-skip-permissions`；会话中途切到 `full` 时启动参数已无法补加，由平台对 `session/request_permission` 自动选 allow。
3. 所有档位：ACP 工具类型为 `read` / `search` / `think` 的请求由平台直接批准（首次在时间线里提示一次）。
4. 提问类请求（Antigravity `interaction_*`）**任何档位都不自动批准**。

## 4. 安全回退与提示（不会静默卡住）

| 情况 | 行为 | 时间线提示 code |
|---|---|---|
| 派活 / 切换指定了 Agent 不支持的原生模式 id | 拒绝该 id，按档位默认模式运行 | `E_CLAUDE_MODE_UNKNOWN` / `E_ACP_MODE_UNKNOWN` |
| CLI 拒绝切换（如 Claude 旧版本未带启动参数时的 `bypass_not_launched`） | 界面回滚到 CLI 确认过的模式 | `E_CLAUDE_MODE_REJECTED` / `E_ACP_MODE_REJECTED` |
| ACP Agent 没有该档位的原生模式 | 保持当前模式，平台侧仍按档位处理审批 | `E_ACP_MODE_UNSUPPORTED` |
| `full` 但 dialect 不允许自动批准 | 仍显示审批卡，并一次性说明原因 | `E_ACP_FULL_MODE_UNSUPPORTED` |
| 只读类请求被自动批准 | 一次性说明 | `E_ACP_READ_AUTO_APPROVED`（info） |
| 设备上报了表里没有的模式名 | 原样显示，tooltip 标注「未登记」，不猜档位 | — |

## 5. 派活接口

`agent_send`、`session_open`、`todo_launch`、`project_dispatch` 新增两个可选参数（旧的 `writes` 保留为简写）：

| 参数 | 取值 | 说明 |
|---|---|---|
| `permission` | `read` \| `write` \| `full` | 新会话的档位，优先于 `writes`。`full` = 免审批 |
| `mode_id` | 原生模式名，如 `bypassPermissions`、`auto` | 精确指定原生模式；Agent 不认识时按 §4 回退 |

- 对**已有**会话：`agent_send` 带 `permission` 且与当前不同 → 空闲时原地切换（`node.session.configure`），运行中返回 `E_CONFLICT`。
- 不带 `permission` 的旧调用行为不变（例如对只读会话 `writes=true` 仍报 `E_VALIDATION`）。
- 档位校验沿用每 Agent × 设备权限：`write` / `full` 需要 `act`。
- `project_dispatch` 把权限要求写进给项目管家的派单文本，由管家开执行会话时带上。

## 6. 平台显示位置

| 位置 | 显示 |
|---|---|
| 会话列表 | 悬停提示「档位 · 原生模式」（列表行内不额外显示 `full` 小标签） |
| 会话详情（输入框模式按钮） | 模式名 + 原生 id；菜单底部可切换「显示 CLI 原生模式名」（本机记住） |
| 无原生模式列表的 Agent | 输入框显示「档位 · 原生模式」 |
| 收件箱审批卡 | 详情行附「档位 · 原生模式」，说明这张卡为什么会出现 |
| 派单 / 提案卡 | 档位后附目标 Agent 的原生模式 |
| 项目设置（默认权限） | 选项为「档位 · 原生模式」，选 `full` 时附免审批说明 |
| 设置 › Agent | 「权限档位与 CLI 原生模式」对照表（直接渲染本表） |

## 7. 项目 `root_path` 与文档目录解耦

**限制在哪里实现**（全部在中枢，不在设备）：

- `server/core/src/hub/hub.ts` `openSessionOnce`：带 `projectId` 打开会话时，`cwd` 必须在 `projects.root_path` 内，否则 `E_FORBIDDEN cwd must be inside project root_path`；不传 `cwd` 时默认用 `root_path`。
- `server/core/src/chief/tools.ts`：项目管家（Project Bot）调用 `agent_send` / `session_open` 时同样校验；`todo_launch` 对归属项目的待办也校验。
- Web 端工作区菜单 / 目录浏览器按 `rootPath` 锁定（`WorkspaceControl` 的 `lockedProject`）。

**原因**：`projects` 表本来就有两个独立字段——`root_path`（设备上的代码目录）和 `doc_path`（Vault 文档）。问题是 `root_path` 被配成了文档目录，而此前 `PATCH /projects/:id` 不接受 `rootPath`，只能删项目重建。

**解耦方式**：`PATCH /api/v1/projects/:id` 现在接受 `rootPath`（规范化后写入；与其他活动项目冲突时返回 `E_CONFLICT`），改完自动把 `auto` 归属的会话按新目录重新归集（手动钉住的不动），并写审计 `project.root_path`。`doc_path` 不受影响。

修复现有项目：`PATCH /api/v1/projects/<id>` body `{"rootPath": "<设备上的仓库路径>"}`。这一步要改的是**中枢里那条项目记录**，本仓库代码改完后仍需在运行中的中枢上执行一次（见交付说明）。
