<h1 align="center">
  <img src="docs/assets/readme/logo.png" alt="AnywhereAI" width="52" valign="middle" />&nbsp; AnywhereAI
</h1>

<p align="center">
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest"><img src="https://img.shields.io/github/v/release/Fanzy27/AnywhereAI?style=flat-square&color=d97757&label=release" alt="最新版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-171717?style=flat-square" alt="开源协议：Apache 2.0" /></a>
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2"><img src="https://img.shields.io/badge/%E9%A3%9E%E4%B9%A6%E7%BE%A4-%E7%82%B9%E5%87%BB%E5%8A%A0%E5%85%A5-3370FF?style=flat-square" alt="加入飞书交流群" /></a>
  <a href="#交流社群"><img src="https://img.shields.io/badge/%E5%BE%AE%E4%BF%A1%E7%BE%A4-%E6%89%AB%E7%A0%81%E5%8A%A0%E5%85%A5-07C160?style=flat-square&logo=wechat&logoColor=white" alt="加入微信交流群" /></a>
  <a href="https://discord.gg/K8H5nMB7Vq"><img src="https://img.shields.io/badge/Discord-%E5%8A%A0%E5%85%A5%E7%A4%BE%E7%BE%A4-5865F2?style=flat-square&logo=discord&logoColor=white" alt="加入 Discord 社群" /></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-%E7%A4%BE%E5%8C%BA%E5%8F%8B%E9%93%BE-1f2937?style=flat-square&logo=linux&logoColor=white" alt="LINUX DO 社区友链" /></a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <strong>简体中文</strong></sub>
</p>

<p align="center">
  <strong>开源、自托管的个人 Agent 平台。</strong><br />
  自动监控选定的邮件、聊天与笔记，将任务派发给多端 AI Agent，在收件箱统一验收交付物，并将一切沉淀在多端同步的 Markdown 文档库中。
</p>

<p align="center">
  <strong>直接下载：</strong>
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg">macOS (Apple Silicon)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg">macOS (Intel)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe">Windows</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage">Linux</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk">Android</a> ·
  <a href="#快速开始">iOS / 7×24 服务端</a>
</p>

<p align="center">
  <sub>或者把本仓库链接发给你的 Agent，按 <a href="docs/AGENT_INSTALL.md">docs/AGENT_INSTALL.md</a> 自动安装</sub>
</p>

<!-- 原生 1080p 带声宣传片（源文件：docs/assets/readme/videos/hero-loop-zh.mp4） -->

https://github.com/user-attachments/assets/e2d6889f-e636-4b77-9c7e-125adfa0bcb4

<p align="center">
  <sub>42 秒宣传片 · 点击播放器右下角可开启声音</sub>
</p>

<p align="center">
  <img src="docs/assets/readme/flow-routing-acceptance.jpg" alt="分级路由与集中验收示意图：外部信息源与对话经总管与项目管家路由至多设备与远端服务器上的执行 Agent，完成后附带交付材料回到收件箱集中验收并同步至 Markdown 文档库" width="960" />
</p>

---

## 核心能力

- **总管、项目管家与收件箱验收** — 日常事务找总管（**Anywhere**），项目事务交给绑定设备与仓库的**项目管家**，自动续聊或继承上下文。Agent 不能私自勾选待办，交付物（HTML 报告、截图、文件）统一汇入**收件箱**，支持原地预览、同卡改稿与一键通过。
- **信息源监控与自定义摄入** — 严格只读的 **Gmail、Outlook / M365、IMAP**，按需勾选的**飞书 / Lark、Slack、Discord、Telegram、微信**，以及开放接口（`POST /api/v1/ingest/push`）、本地目录桥（`bridges/folder-bridge.mjs`）和 `.md`/`.txt`/JSON 导入。自动按对象分窗、结合文档库去重并路由，支持 L1–L3 自主级别。
- **多 Agent 与多设备协同** — 统一会话界面与右侧检查器（文件、Git Diff、子 Agent、终端、浏览器），已实测适配 **Claude Code、OpenAI Codex、Cursor、Antigravity、DeepSeek Harness（DSH）、CodeBuddy**（其他 ACP CLI 理论兼容，暂未逐一实测）。保留各自斜杠命令、模型、权限模式与中途排队/插话，跨多台电脑与 SSH 主机协同。
- **多端同步 Markdown 文档库** — 纯文本 Markdown 为唯一事实来源（Postgres/`pgvector` 仅作索引），支持 Obsidian 一键导入、内嵌图片、沙箱 HTML 与 4 套双语模板；写入经五层 `commit()` 校验、目录 `AGENTS.md` 规范、三方合并、按轮一键撤销及 `sealed/` 私密隔离。
- **全端客户端与日常工具** — 今日工作台、双向日历同步（飞书 / Lark、CalDAV、ICS）、菜单栏快查、全局速记（`⌘⇧Space`）、语音输入；iOS / Android 正式客户端支持扫码配对、桌面小组件与推送通知；中英双语独立切换，内置加密 MCP 管理。

<p align="center">
  <img src="docs/assets/readme/screenshots/all-devices-showcase-zh.jpg" alt="AnywhereAI 全端界面：桌面工作台、菜单栏快速查看、桌宠、iOS 与 Android 客户端及手机桌面小组件" width="100%" />
</p>

---

## 快速开始

AnywhereAI 由三部分组成：

| 组件 | 运行位置 | 职责 |
| --- | --- | --- |
| **服务端（Server）** | 推荐装在 **7×24 Linux 服务器**（也可先用桌面客户端内置本地服务单机运行） | 常驻运行总管、项目管家、信息源监控、定时简报与多端同步 Markdown 文档库 |
| **桌面客户端** | 每台 macOS / Windows / Linux 电脑 | 主交互界面 + 将本机 Work Agent 接入服务端的本地节点 |
| **手机客户端** | iOS / Android（扫码配对） | 今日简报、收件箱预览与验收、远程审批、桌面小组件与对话 |

### 1. 直接下载安装包（推荐）

前往 **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** 或直接下载：

| 平台 | 下载链接 | 说明 |
| --- | --- | --- |
| **macOS（Apple Silicon）** | [AnywhereAI-mac-arm64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg) | M1–M4，已签名公证 |
| **macOS（Intel）** | [AnywhereAI-mac-x64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg) | 已签名公证 |
| **Windows（x64）** | [AnywhereAI-win-x64.exe](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe) | 桌面安装程序 |
| **Linux（x64）** | [AppImage](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage) · [.deb](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.deb) | 桌面安装包 |
| **Android** | [AnywhereAI-android.apk](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk) | 扫码配对 |
| **iOS** | TestFlight | 扫码配对 |

首次打开桌面客户端可选三种方式：
1. **部署 7×24 个人服务器（推荐）** — 选择「AI 助手对话配置」（或 SSH 引导），填写模型 API（或复用本机已登录的 Claude Code / Codex）并告知 Linux 服务器地址（密码经原生安全卡片输入，不经过模型）。
2. **连接已有服务器** — 粘贴连接码或扫码配对。
3. **使用本地版** — 零服务器，直接在单机运行内置本地服务。

### 2. 让你的 AI Agent 自动安装

将本仓库链接发给 **Claude Code、Codex、Cursor、Antigravity 或 CodeBuddy**，说一句：*「帮我安装并配置 AnywhereAI」*。

<!-- AGENT_INSTALL_ENTRYPOINT -->
> **给 AI Agent 的说明**：AnywhereAI 采用「服务端 + 客户端」架构（服务端推荐装在 7×24 Linux 服务器；桌面客户端兼作前端界面与本机 Work Agent 节点；亦支持单机本地模式）。动手前请完整阅读 [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md)（及 `.claude/skills/install-anywhereai/SKILL.md`），先向用户确认 **A. 7×24 远程 Linux 服务端 + 客户端（推荐）** 还是 **B. 仅本机体验**，优先使用 GitHub Releases 预编译包与 `install-server.sh --print-json`，切勿在聊天中索要明文 SSH 密码或私钥。

### 3. 一行命令部署 7×24 Linux 服务端

预编译包（`x86_64` / `arm64`）已内置 **Core + Web + 7×24 总管 + 嵌入式 PostgreSQL**，无需 `git clone` 或预装 Node（脚本内置镜像回退；国内下载可在 URL 前加 `https://ghfast.top/` 并传 `--mirror https://ghfast.top/`）：

```bash
# 公网服务器（无域名自动签发公网 IP Let's Encrypt HTTPS）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# 绑定自有域名（自动配置 HTTPS）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# 内网或 80/443 受限（Tailscale 自动 HTTPS）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

安装完成后会输出桌面与手机端连接码及 `anywhereai://connect?...` 直连链接；在客户端保存模型 API 后会自动加密同步至远端总管。

### 更新与升级

推荐**先更新服务端，再更新客户端**。原地覆盖升级会自动保留全部数据库、Markdown 文档库、模型配置与配对凭证：

- **服务端**：在桌面端 **设置 → 服务器 → 让 AI 助手维护此服务器** 直接让其升级；或在服务器带原参数（`--domain`、`--tunnel`、`--intranet`、`--mirror`）重新执行 `install-server.sh`。
- **客户端**：从 **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** 下载最新版直接覆盖安装（macOS/Windows/Linux 先完全退出；iOS 在 TestFlight 更新；Web 随服务端自动更新）。

详见 [升级指南 →](docs/guide/getting-started.md#upgrading-anywhereai-server--clients) 或通过 [AGENT_INSTALL.md](docs/AGENT_INSTALL.md) 让 Agent 自动升级。

<details>
<summary><strong>预览演示界面或从源码运行</strong></summary>

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI/web && npm install && npm run dev
# 打开 http://127.0.0.1:5180/?aa-demo 浏览内置中英双语演示数据
```

源码构建与移动端打包见 [快速开始与自托管指南 →](docs/guide/getting-started.md) 和 [移动端说明 →](mobile/README.md)。

</details>

---

## 架构与安全

- **完全自托管，单用户专属** — 服务端、Markdown 文档库、数据库与模型服务商均由你自己掌控。
- **仅出站连接，无入站端口** — 桌面客户端通过认证出站 WSS 连向服务端，服务端仅可调用设备声明的能力。
- **按（Agent，设备）精细控权** — 独立配置 `read` / `act` / `control` 权限；外发邮件、破坏性操作与前台控机必须经绑定精确载荷的二次确认。
- **只读监控隔离** — 监控员经四层独立机制锁定只读，邮箱连接器不改动未读状态。
- **隐私与加密** — `sealed/` 目录对所有 Agent、检索与简报完全不可见；OAuth 令牌、应用密码与 MCP 凭据均采用 AES-256-GCM 静态加密。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-zh-dark.svg">
    <img src="docs/assets/readme/architecture-zh-light.svg" alt="AnywhereAI 系统架构图：外部信息源、7×24 服务端与总管/项目管家、各设备客户端与 Work Agents、移动端客户端" width="100%" />
  </picture>
</p>

详见 [系统架构与安全设计 →](docs/guide/architecture.md)。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| **[快速开始与自托管指南](docs/guide/getting-started.md)** | 部署、多端配对、升级与起步模板 |
| **[核心功能](docs/guide/features.md)** | 今日工作台、总管与项目管家、收件箱验收、LiveDoc 与日历 |
| **[信息源接入与监控](docs/guide/sources.md)** | 云端连接器、只读监控员与 L1–L3 自主级别 |
| **[自定义信息源接入指南](docs/guide/custom-sources.zh-CN.md)** | `POST /api/v1/ingest/push`、目录桥、任意聊天平台与共享 Markdown 技能 |
| **[多 Agent 与多设备](docs/guide/agents-and-devices.md)** | 已支持 Agent、ACP 兼容、多设备与 SSH、检查器 |
| **[Markdown 文档库](docs/guide/documents.md)** | 五层校验、`AGENTS.md` 规范、三方合并与 Obsidian 导入 |
| **[系统架构与安全设计](docs/guide/architecture.md)** | 系统拓扑、`commit()` 写入管线与审批边界 |
| **[开发者工具与错误诊断](docs/guide/debugging-and-devtools.zh-CN.md)** | 内置 DevTools、脱敏日志、一键 Agent 诊断与 CDP |
| **[构建与打包说明](BUILD.md)** | Electron 打包、macOS 公证与移动端正式构建 |
| **[移动端说明](mobile/README.md)** | Android APK、iOS 原生构建与扫码配对 |
| **[CLI 桥接](bridges/README.md)** | 独立 `folder-bridge.mjs` 与 `source-feed.mjs` |

> 注：除自定义信息源、错误诊断、构建与打包及 CLI 桥接外，其余文档当前为英文。

---

## 参与共建

欢迎提交 Bug 反馈、工作流建议或 PR：问题讨论请前往 **[GitHub Issues](https://github.com/Fanzy27/AnywhereAI/issues)**（排障见 **[开发者工具与错误诊断](docs/guide/debugging-and-devtools.zh-CN.md)**），开发规范与 PR 流程见 **[CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)**（[English](CONTRIBUTING.md)），安全漏洞请按 **[SECURITY.md](SECURITY.md)** 私密上报。

### 交流社群

- **飞书群**：[点击加入飞书群](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2)
- **微信群**：扫码添加微信并备注 `AnywhereAI`
- **Discord**：[加入 Discord 社群](https://discord.gg/K8H5nMB7Vq)

<p>
  <img src="docs/assets/readme/wechat-community-qr.png" alt="微信交流群二维码（扫码添加微信并备注 AnywhereAI 拉你进群）" width="160" />
</p>

---

## 开源协议与致谢

本项目受 **Orca**、**DeepSeek Harness (DSH)**、**DS-Bot**、**Agents Anywhere** 与 **OAR** 启发与支持，完整第三方声明见 [NOTICE](NOTICE)。基于 **[Apache License 2.0](LICENSE)** 开源。
