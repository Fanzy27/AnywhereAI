# 开发者工具与错误诊断指南（DevTools · 日志 · Agent 排障）

> [English](debugging-and-devtools.md) · **简体中文**

当你在使用 **AnywhereAI**（桌面端、网页端、移动端或自托管 Linux 服务端）遇到 Bug 时，可以通过内置的 **开发者工具（DevTools）**、**脱敏本地日志**、**前端 Source Map** 以及 **一键诊断报告**，让自己或你的 AI Coding Agent（Claude Code、Codex、Cursor、Antigravity 等）快速定位根因，同时避免泄露密钥和隐私内容。

---

## 一、最快上手：一键复制诊断报告给你的 Agent

1. 打开 **设置 → 关于**（`#/settings/about`），或在桌面端顶部菜单点击 **帮助 → 诊断与开发者工具**。
2. 在 **「开发者工具与错误诊断」** 卡片中点击 **「复制诊断报告」**。
3. 将复制出的 Markdown 报告粘贴给你的 AI Agent（或贴到 GitHub Issue），并补充你的复现步骤。

诊断报告会自动包含：
- 客户端版本、Web 热更新版本、操作系统与架构、Electron/Node 版本、运行模式（本机一体 `local` / 远程服务器 `remote`）、脱敏后的中枢地址、设备 ID 与当前页面路由；
- 本机日志文件的准确路径（`main.log`、`core.log`、`node.log`），本地 Coding Agent 可以直接读取；
- 本次会话自动捕获的前端异常（`window.onerror`、`unhandledrejection`、React 错误边界）与失败的 `/api/` 请求（请求方法、路径、HTTP 状态码、协议错误码）；
- 桌面端 `main.log`、`core.log`、`node.log` 最近的脱敏日志尾部。

### 推荐给 Agent 的提示词模板

```text
我在使用 AnywhereAI 时遇到了一个 Bug：<简述现象和复现步骤>。
下面是从「设置 → 关于」复制出的脱敏诊断报告。
请结合报错信息并直接读取报告中 "Local Log Files" 列出的本地日志文件
（如有需要可对照 AnywhereAI 源码），帮我定位具体报错原因。

<粘贴诊断报告>
```

---

## 二、打开桌面端内置开发者工具（DevTools）

正式版 AnywhereAI 桌面端已开放 Chromium DevTools，且前端构建已附带 **TypeScript Source Map**，报错堆栈可直接定位到原始源码文件与行号：

- **快捷键**：
  - **macOS**：`Cmd + Option + I`（`⌘⌥I`）
  - **Windows / Linux**：`Ctrl + Shift + I`
- **顶部菜单**：**视图 → 开发者工具**
- **应用内入口**：**设置 → 关于 → 开发者工具与错误诊断 → 打开开发者工具**

打开后建议优先看两个面板：
- **Console**：查看未捕获 JS 异常、React 渲染报错、SSE 流状态警告；
- **Network**：按 `/api/` 或 `EventStream` 过滤，查看失败请求的 HTTP 状态码、`{ "error": { "code": "...", "message": "..." } }` 错误体以及 SSE 重连情况。

---

## 三、查看本地诊断日志（主进程 · 本地 Core · 设备节点）

很多问题发生在 Electron 主进程、本机内嵌 Core 服务、Device Node 或本地 Agent 适配器（Claude Code / Codex / ACP / DSH）里，单看前端 DevTools 往往只能看到 500 或连接断开。此时直接看落盘的脱敏 JSONL 日志最有效。

### 打开日志目录
- **顶部菜单**：**帮助 → 打开日志目录**
- **应用内入口**：**设置 → 关于 → 开发者工具与错误诊断 → 打开日志目录**

### 各系统默认日志路径

| 系统 | 默认日志目录 |
| --- | --- |
| **macOS** | `~/Library/Application Support/AnywhereAI/logs/` |
| **Windows** | `%APPDATA%\AnywhereAI\logs\` |
| **Linux** | `~/.config/AnywhereAI/logs/` |

*（如果通过环境变量 `AA_SHELL_DATA` 指定了自定义数据目录，日志会写在 `$AA_SHELL_DATA/logs/` 下。）*

### 日志文件说明

| 文件名 | 记录内容 |
| --- | --- |
| `main.log` | Electron 主进程异常、渲染进程 Console 警告/错误、渲染进程崩溃（`render-process-gone`）、页面加载失败、本地 Core 异常退出/重启事件，以及前端上报的关键错误。 |
| `core.log` | 本机一体模式下 `@anywhereai/core` 后端日志（HTTP/API 报错、嵌入式数据库与迁移异常、Vault 写入冲突、SSE 推送错误）。 |
| `node.log` | 本机 `@anywhereai/node` 设备节点、DSH 宿主、中枢 WebSocket 断线重连、Outbox 投递失败以及各 Work Agent 适配器（Claude Code、Codex、ACP 等）报错。 |

每个日志文件满 **5 MB** 自动轮转（最多保留 1 份 `*.log.1`，单通道上限约 10 MB），随时可以在 **设置 → 关于 → 清空日志** 一键清理。

### 开启「详细诊断日志（Verbose）」
默认仅记录 **`warn` 与 `error`** 级别，尽量减少磁盘写入。如果遇到**没有明显报错但状态不对**的问题（例如一直卡在连接中、同步未触发、适配器探测异常）：

1. 进入 **设置 → 关于 → 开发者工具与错误诊断**；
2. 打开 **「详细诊断日志（Verbose）」** 开关（立即对正在运行的本地 Core、设备节点和主进程生效，无需重启）；
3. 复现一次问题，再复制诊断报告或让 Agent 读取日志目录；
4. 排查完后关闭该开关即可。

也可以在终端启动桌面端时通过环境变量强制开启：
```bash
AA_DIAGNOSTICS_VERBOSE=1 /Applications/AnywhereAI.app/Contents/MacOS/AnywhereAI
# 如需包含更细的 debug 级日志：
AA_DIAGNOSTICS_DEBUG=1 /Applications/AnywhereAI.app/Contents/MacOS/AnywhereAI
```

---

## 四、远程 Linux 服务端日志（服务器 + 客户端模式）

如果你使用的是 **7×24 远程 Linux 服务器 + 桌面/手机客户端**，Core 和总管运行在远程服务器上，此时本机 `core.log` 为空，请通过 SSH 查看服务端日志：

- **systemd 托管**：
  ```bash
  journalctl -u anywhereai-core -n 100 --no-pager
  journalctl -u anywhereai-chief -n 100 --no-pager
  ```
- **容器 / supervisor 托管**：
  ```bash
  /opt/anywhereai/bin/anywhereai-ctl status
  tail -n 100 /var/log/anywhereai/core.log /var/log/anywhereai/chief.log
  ```

---

## 五、进阶：通过远程调试端口（CDP）让外部 Agent 直连桌面端

如果你希望外部 Coding Agent（例如通过 **Chrome DevTools MCP**、Playwright 或其他 CDP 客户端）直接连进正在运行的 AnywhereAI 桌面端界面，实时读取 Console、Network 和 DOM 状态，可以临时带 Electron 远程调试参数启动（仅绑定本机回环 `127.0.0.1`）：

- **macOS**：
  ```bash
  # 先彻底退出 AnywhereAI（Cmd+Q），再从终端带参数启动：
  /Applications/AnywhereAI.app/Contents/MacOS/AnywhereAI --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
  ```
- **Windows（PowerShell）**：
  ```powershell
  # 先从系统托盘彻底退出 AnywhereAI，再执行：
  & "$env:LOCALAPPDATA\Programs\AnywhereAI\AnywhereAI.exe" --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
  ```
- **Linux**：
  ```bash
  ./AnywhereAI.AppImage --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
  ```

启动后，**设置 → 关于 → 开发者工具与错误诊断** 会显示 **`CDP :9222`** 标记，Agent 可通过 `http://127.0.0.1:9222/json/list` 发现并挂载主窗口页面。

> **安全提示**：切勿在日常使用时常驻开启 `--remote-debugging-port`，更不要绑定 `0.0.0.0`。任何能访问该端口的本机进程都可以在渲染进程执行 JS 并调用桌面端 IPC 桥。仅在临时排障时使用，排查结束后请彻底退出并正常重新打开 AnywhereAI。

---

## 六、网页端与移动端排障

- **网页浏览器**：直接使用浏览器自带 DevTools（`F12` / `Cmd+Option+I`），同时可在 **设置 → 关于 → 复制诊断报告** 一键导出本次会话捕获的前端与 API 错误。
- **Android**：
  - 任意构建版本都支持在 **设置 → 关于** 一键复制诊断报告；
  - Debug 构建默认开启了 `WebView.setWebContentsDebuggingEnabled(true)`，USB 连接电脑后可在桌面 Chrome 打开 `chrome://inspect` 调试 WebView。
- **iOS**：
  - 应用内支持 **设置 → 关于 → 复制诊断报告**；Xcode 调试构建可通过 macOS Safari **开发 → `<你的 iPhone>`** 挂载检查。

---

## 七、隐私与自动脱敏说明

AnywhereAI 的本地诊断日志与一键诊断报告会自动对以下信息进行脱敏，**不会写入磁盘或复制到剪贴板**：
- `Bearer` / `Basic` 认证头、Cookie 及常见令牌前缀（`aa-admin-*`、`aa-dev-*`、`aa-tok-*`、`aai-*`、`sk-*`、`ghp_*`、`AIza*` 等）；
- 私钥 PEM 内容与 URL 查询参数中的敏感字段（`token`、`ticket`、`code`、`key`、`secret`、`password`、`api_key` 等）；
- 聊天消息原文与请求体内容。

在将诊断报告发到**公开** GitHub Issue 前，仍建议快速扫一眼，确认其中不包含你不希望公开的本地目录名、服务器域名或项目名称。
