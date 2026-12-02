<h1 align="center">
  <img src="docs/assets/readme/logo.png" alt="AnywhereAI" width="56" valign="middle" />&nbsp; AnywhereAI
</h1>

<p align="center">
  <a href="https://github.com/Fanzy27/AnywhereAI/stargazers"><img src="https://img.shields.io/github/stars/Fanzy27/AnywhereAI?style=flat-square&label=%E2%98%85&color=d97757" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-171717?style=flat-square" alt="开源协议：Apache 2.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.9-266b44?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 24.9" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-525252?style=flat-square" alt="桌面端：macOS、Windows、Linux" />
  <img src="https://img.shields.io/badge/iOS%20%7C%20Android%20%7C%20PWA-d97757?style=flat-square" alt="移动端：iOS、Android、PWA" />
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <strong>简体中文</strong></sub>
</p>

<h2 align="center">替你盯住工作与生活的 AI 总管</h2>

<p align="center">
  AnywhereAI 盯着你选定的邮箱和群聊，把要紧的事整理成待办、日程和提案，<br />
  交给你自己设备上的 Agent 去做，结果都写进你自己掌握的 Markdown 文档。<br />
  开源、自托管，只在真正需要你拍板时才打扰你。
</p>

<h3 align="center">
  <a href="#快速开始"><ins>一键安装</ins></a> &nbsp;·&nbsp;
  <a href="docs/AGENT_INSTALL.md"><ins>交给 AI Agent 自动装</ins></a> &nbsp;·&nbsp;
  <a href="docs/guide/getting-started.md"><ins>自托管指南</ins></a> &nbsp;·&nbsp;
  <a href="#文档导航"><ins>完整文档 →</ins></a>
</h3>

<!-- 带解说的宣传视频可以紧跟其后，单独一行放 github.com/user-attachments/assets/… 链接（≤ 10 MB，H.264）。
     docs/assets/readme/videos/hero-loop-zh.mp4 是这段动图的 H.264 版本，可直接上传。 -->
<p align="center">
  <picture><source srcset="docs/assets/readme/demos/hero-loop-zh.webp" type="image/webp"><img src="docs/assets/readme/demos/hero-loop-zh.poster.jpg" alt="20 秒看懂 AnywhereAI：诊所短信变成收件箱卡片，批准后写进日历；总管把实验交给 Mac 上的 Claude Code，你批准 GPU 任务，结果记进项目文档" width="960" /></picture>
</p>

## 工作方式

<table>
<tr>
<td width="33%" valign="top">

**1 · [监听](#信息进来任务出去)**

云端连接器 7×24 小时盯着你选定的邮箱、聊天和日历，笔记本合上也照常工作。

</td>
<td width="33%" valign="top">

**2 · [判断](#一位总管调度你所有的个人-agent)**

只读的监控员（Monitor Bot）把对话整理成待办、日程和笔记；真正要做的事交给**总管**（Super Agent），由它直接处理，或写成提案等你批准。

</td>
<td width="33%" valign="top">

**3 · [执行与沉淀](#agent-用得上也改不坏的文档系统)**

总管把任务派给你各台设备上的 Claude Code、Codex 等 30+ 个 Agent；结果经由同一条校验写入通道进入 Markdown 文档库，每一步都能撤销。

</td>
</tr>
</table>

Agent 做完的事会写回你的文档，下一轮就从上一轮留下的内容接着做。

---

## 信息进来，任务出去

**信息源监控，自动收集并执行任务。** 接入那些真正会冒出承诺和截止日期的渠道。AnywhereAI 按完整对话来读，找出你欠别人的和别人欠你的事，再把每一条送到该去的地方。

<p align="center">
  <a href="docs/guide/sources.md"><picture><source srcset="docs/assets/readme/demos/source-monitoring-zh.webp" type="image/webp"><img src="docs/assets/readme/demos/source-monitoring-zh.poster.jpg" alt="从群聊、邮件和短信提取出的收件箱卡片；诊所短信作为原文引用，批准后写进日历并可撤销，时间冲突被标出" width="100%" /></picture></a>
</p>

- **只看你选定的内容。** Gmail、Outlook / M365 和 IMAP 全部只读；飞书、Slack、Discord、Telegram 和微信只读取你勾选的会话和频道。范围在服务端强制过滤，没勾选的消息不会被存储。
- **按对话读，而不是按单条消息读。** 先把消息切成窗口（静默 10 分钟、满 50 条或会议结束），再做抽取。
- **每个窗口分三路。** 沙箱里的只读监控员把待办、日程和笔记写进文档，把真正要做的事上报给总管，其余噪音静默归档。
- **自主程度按信息源分别设置。** L1 每次都问（默认）；L2 自动执行只追加的改动；L3 由你明确开启后自动执行结构化修改。发邮件、跑脚本等对外操作永远要先问你。
- **一个安静的收件箱。** 每张卡片写清谁来执行、改哪些内容、会不会对外发送、能不能撤销。可以批量处理，也可以用 `j` `k` `x` `a` 快捷键。

<p>
  <kbd><img src="web/src/ui/brands/gmail.svg" alt="" width="15" valign="middle" /> Gmail</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/microsoft.svg" alt="" width="15" valign="middle" /> Outlook / M365</kbd> &nbsp;
  <kbd>通用 IMAP 邮箱</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/feishu.svg" alt="" width="15" valign="middle" /> 飞书 / Lark</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/slack-color.svg" alt="" width="15" valign="middle" /> Slack</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/discord.svg" alt="" width="15" valign="middle" /> Discord</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/telegram.svg" alt="" width="15" valign="middle" /> Telegram</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/wechat.svg" alt="" width="15" valign="middle" /> 微信（ClawBot / WeFlow）</kbd> &nbsp;
  <kbd>CalDAV / ICS 日历</kbd> &nbsp;
  <kbd>CLI 桥接与 Webhook</kbd>
</p>

[信息源接入与监控管线 →](docs/guide/sources.md)

---

## 一位总管，调度你所有的个人 Agent

**总管（Chief）** 是常驻在你服务器上的 Super Agent，全天在线。**个人 Agent（Personal Agent）** 是在你自己机器上干活的 Agent：Mac、PC、Linux 工作站或 GPU 服务器上的 Claude Code、Codex、DeepSeek Harness 以及另外 28+ 个命令行 Agent，加上你分配给各个项目的 Project Bot。总管负责规划，个人 Agent 就在你的代码和文件所在的机器上动手。

<p align="center">
  <a href="docs/guide/agents-and-devices.md"><picture><source srcset="docs/assets/readme/demos/super-agent-chat.webp" type="image/webp"><img src="docs/assets/readme/demos/super-agent-chat.poster.jpg" alt="总管跨 MacBook Pro 上的 Claude Code 与办公室 PC 分派任务，并使用自适应斜杠命令" width="100%" /></picture></a>
</p>

- **交代目标，而不是写提示词。** *「审稿人 2 想要一个小规模交叉实验，让我 Mac 上的 Claude Code 跑一下，结果记到 Paper-A 里。」* 总管会读项目文档，选好 Agent 和设备，定下完成标准，盯着进度，最后向你汇报。
- **哪台机器做了什么，一目了然。** 总管发进其他会话的消息标有 `Chief →`，每次设备操作都留下回执，例如 `On My MacBook Pro: Edited 2 files`。
- **每个 Agent 保持原生体验。** 它自己的斜杠命令、模型、思考强度和权限 / 计划模式集中在一个选择器里。正在执行时也能排队或插话，不打断当前这一轮。
- **笔记本休眠，工作照常进行。** 通过 SSH 中继在 Linux 工作站、云主机和 GPU 集群上运行 Agent。
- **随时随地审批。** 需要你确认的请求（比如一次 40 分钟的 GPU 任务）会以推送通知和收件箱卡片的形式到达你的手机。

<p>
  <kbd><img src="web/src/ui/brands/anywhere-color.svg" alt="" width="15" valign="middle" /> 总管 Super Agent（Chief）</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/claude-color.svg" alt="" width="15" valign="middle" /> Claude Code（SDK / CLI）</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/codex-color.svg" alt="" width="15" valign="middle" /> OpenAI Codex</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/deepseek-color.svg" alt="" width="15" valign="middle" /> DeepSeek Harness（DSH）</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/google.svg" alt="" width="15" valign="middle" /> Gemini CLI</kbd> &nbsp;
  <kbd>Antigravity</kbd> &nbsp;
  <kbd>OpenCode</kbd> &nbsp;
  <kbd>Cursor Agent</kbd> &nbsp;
  <kbd>GitHub Copilot</kbd> &nbsp;
  <kbd>Grok</kbd> &nbsp;
  <kbd>Hermes Agent</kbd> &nbsp;
  <kbd>Oh My Pi</kbd> &nbsp;
  <kbd>Kimi CLI</kbd> &nbsp;
  <kbd>Qwen Code</kbd> &nbsp;
  <kbd>CodeBuddy</kbd> &nbsp;
  <kbd>Goose</kbd> &nbsp;
  <kbd>Cline</kbd> &nbsp;
  <kbd>Devin CLI</kbd> &nbsp;
  <kbd>Factory Droid</kbd> &nbsp;
  <kbd>Kiro CLI</kbd> &nbsp;
  <kbd>Kilo Code</kbd> &nbsp;
  <kbd>Augment Code</kbd> &nbsp;
  <kbd>MiMo Code</kbd> &nbsp;
  <kbd>Mistral Vibe</kbd> &nbsp;
  <kbd>Junie</kbd> &nbsp;
  <kbd>+ 任意自定义 ACP Agent</kbd>
</p>

[多 Agent 与多设备联邦 →](docs/guide/agents-and-devices.md)

---

## Agent 用得上、也改不坏的文档系统

**与 Agent 联动的原生文档与生活管理系统。** 日记、项目、人物、研究、待办、日历，连首页布局都是普通的 Markdown 文件。你、Agent 和应用界面改的是同一份文本，走的是同一套检查。

<p align="center">
  <a href="docs/guide/documents.md"><picture><source srcset="docs/assets/readme/demos/markdown-vault.webp" type="image/webp"><img src="docs/assets/readme/demos/markdown-vault.poster.jpg" alt="Markdown 文档库：目录树、LiveDoc 就地编辑、信息面板与 AGENTS.md 写作指南" width="100%" /></picture></a>
</p>

- **Markdown 是唯一的事实来源。** Postgres 和 `pgvector` 只是用于搜索和同步的索引。你的笔记始终可读、可迁移、方便备份。
- **内置模块都是带类型的文档。** 日历（`calendar/YYYY-MM.md`）、待办、日记、最多三层子项目的项目文档、人物，都遵循平台能理解的结构。
- **所有写入只走一道门。** 来自 LiveDoc、总管、命令行 Agent、日历同步和监控管线的修改，全部经过 `commit()` 的五层校验。不合规的修改会被退回 `{ code, line, expected, fix }`，Agent 可以据此自己改正。
- **Agent 按你的规矩办事。** 每个目录可以放一份 `AGENTS.md` 写作指南，Agent 写入前必须读过最新版本（否则报 `E_GUIDE_UNREAD`），也不能替你勾掉你自己的待办。
- **每一轮 Agent 修改是一个变更集**，标明来源，一键撤销。你打字时 Agent 并发修改同一文件，LiveDoc 会逐行自动合并。
- **旧笔记带得进来，隐私守得住。** 一步导入 Obsidian 库；`sealed/` 下的文档对 Agent 和搜索完全不可见。可以从四套中英双语起步模板开始：通用、研究者、开发者、学生。

[Markdown 文档库与起步模板 →](docs/guide/documents.md)

---

## AnywhereAI 的一天

| 时间 | 发生了什么 | 用到 |
| --- | --- | --- |
| **08:00** | 打开**今日**：日程、重点待办，以及夜里已经替你处理好的事，每条都能撤销。 | 文档 |
| **10:20** | 导师在飞书群里说：*「周五前把消融实验结果发我。」* 群里安静下来后，一条带截止日期的待办已经在收件箱里等你。 | 信息源 |
| **12:40** | 地铁上，Mac 里的 Claude Code 请求启动一次 40 分钟的 GPU 任务，你在手机上点了批准。 | Agent |
| **15:00** | 你让总管安排办公室 PC 上的 Codex 修好 `paper-a` 里挂掉的测试。总管派出任务、跟进进度，把结果记进项目文档。 | Agent · 文档 |
| **18:30** | 诊所发邮件确认周四的牙科复诊。日历上出现一条待确认日程，并提示它和你的健身时间冲突。 | 信息源 · 文档 |
| **周日** | 本周沉淀列出 AI 在项目、人物和日记里替你处理的每件事，每条都能撤销。 | 文档 |

---

## 更多内置能力

<table>
<tr>
<td width="33%" valign="top">
  <a href="docs/guide/features.md#1-today-workbench-home"><picture><source srcset="docs/assets/readme/demos/today-workbench.webp" type="image/webp"><img src="docs/assets/readme/demos/today-workbench.poster.jpg" alt="今日工作台打开待办详情与 Cmd+K 命令面板" width="100%" /></picture></a><br />
  <sub><strong>今日工作台与 <code>⌘K</code></strong>：日程、一键启动 Agent 的待办、实时 Agent 状态、全局命令面板</sub>
</td>
<td width="33%" valign="top">
  <a href="docs/guide/features.md#5-unified-calendar--two-way-sync"><picture><source srcset="docs/assets/readme/demos/calendar-console.webp" type="image/webp"><img src="docs/assets/readme/demos/calendar-console.poster.jpg" alt="统一日历中的待确认 AI 日程与冲突检测，随后切到 Agent 控制台" width="100%" /></picture></a><br />
  <sub><strong>日历与 Agent 控制台</strong>：带冲突检测的待确认 AI 日程、实时 Agent 与设备状态、一键全部停止</sub>
</td>
<td width="33%" valign="top">
  <a href="mobile/README.md"><picture><source srcset="docs/assets/readme/demos/mobile-companion.webp" type="image/webp"><img src="docs/assets/readme/demos/mobile-companion.poster.jpg" alt="手机端在首页、收件箱与总管对话之间切换，浅色与深色主题" width="100%" /></picture></a><br />
  <sub><strong>手机伴侣端</strong>：iOS 与 Android 上的晨间简报、审批与 Agent 对话，浅色与深色</sub>
</td>
</tr>
</table>

- **统一日历**：月、周、日和三日视图；与飞书、CalDAV、ICS 双向同步。
- **MCP 服务器注册表**：统一管理 stdio、SSE 和 Streamable HTTP 服务器，凭据加密存储，支持 OAuth 授权和按 Bot 绑定。
- **右侧检查器**：每个会话旁边都有文件树、git diff、子 Agent 树、真实终端和内嵌浏览器。
- **每台设备都能用**：Electron 桌面端覆盖 macOS、Windows、Linux，带托盘和全局速记快捷键（`⌘⇧Space`）；iOS 与 Android 应用支持扫码配对和本地提醒；PWA 支持 Web Push（包括 iOS 16.4+）。
- **中英双语**：界面、文档模板和 Agent 回复语言都可以分别选择中文或英文。

---

## 隐私与掌控

AnywhereAI 会读你的邮件和聊天，所以下面这些护栏默认开启：

- **自托管，单一主人。** 中枢跑在你自己的服务器上，数据留在你自己的 Postgres 和 Markdown 文档库里。模型服务商也由你自己选。
- **设备只向外连接。** 每台电脑与中枢之间只有一条经过认证的 WSS 连接，不开任何入站端口；中枢也不能向设备下发任意 shell 命令，设备只暴露一份明确的能力清单。
- **按 Agent 和设备分别授权。** 每一对（Agent，设备）都可以单独设为 `read`、`act` 或 `control` 档。Agent 提问、外发邮件、破坏性操作和前台电脑操控永远需要你确认，且确认绑定到具体内容。
- **只需要读的地方就只读。** 监控员被四层相互独立的机制锁定为只读；邮箱连接器不会改动你的未读状态。
- **私密内容保持私密。** `sealed/` 下的文档不会出现在 Agent、搜索和周报里。OAuth 令牌、应用专用密码和 MCP 凭据以 AES-256-GCM 加密存储。

---

## 平台架构

AnywhereAI 把**状态与规则**（`@anywhereai/core`）、**调度**（`@anywhereai/agents`）和**本地执行**（`@anywhereai/node`）分开。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-zh-dark.svg">
    <img src="docs/assets/readme/architecture-zh-light.svg" alt="AnywhereAI 系统架构图：信息源、自托管中枢与总管、多设备联邦执行层、各端客户端" width="100%" />
  </picture>
</p>

`commit()` 写入管线、跨设备审批时序和完整的安全模型见 **[系统架构与安全设计 →](docs/guide/architecture.md)**。

---

## 快速开始

### 方式 1：直接下载客户端（最推荐，零命令行）

前往 **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** 下载预打包好的桌面安装包（内置完整本地服务端，下载即用）：

- **macOS**：`AnywhereAI-mac-arm64.dmg`（Apple Silicon）或 `AnywhereAI-mac-x64.dmg`（Intel）
- **Windows**：`AnywhereAI-win-x64.exe`
- **Linux**：`AnywhereAI-linux-x64.AppImage` / `AnywhereAI-linux-x64.deb`
- **Android**：`AnywhereAI-android.apk`
- **iOS**：通过 TestFlight 正式版安装，或用 Safari 打开服务器 HTTPS 地址 → **分享 → 添加到主屏幕**（PWA）

打开客户端后，在「选择服务端」界面可三选一：
1. **配置远程 7×24 服务器（推荐）**：点击 **「让 AI 助手帮我配置」**，只需接入一个模型 API（或复用本机已登录的 Claude Code / Codex），在对话中告诉助手服务器信息即可自动探测、通过原生加密卡片安全输入密码、一键装好服务端与 HTTPS（无域名公网机也自动配好受信任 HTTPS 供手机直连）并自动接入本机。
2. **连接已装好的服务器**：粘贴连接码或扫码即可接入；已连接后也可随时在 **设置 → 服务器** 让 AI 助手升级或维护配置。
3. **只使用本地版**：零服务器、点一下 **「启动本机服务」** 直接在本机运行完整版（也支持让 AI 助手协助配置）。

---

### 方式 2：把本页面发给你的 AI Agent 自动装 🤖

如果你已经在用 **Claude Code、Codex、Cursor、Antigravity 或 OpenCode**，直接把本 GitHub 链接发给它并说一句：

> **「帮我安装并配置 AnywhereAI」**

<!-- AGENT_INSTALL_ENTRYPOINT -->
> **给 AI Agent 的执行说明**：请先完整阅读 [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md)（仓库亦内置标准技能 `.claude/skills/install-anywhereai/SKILL.md`）。
> **强制第一步**：动手前必须先向用户确认部署模式——**A. 全本地版（仅本机运行）** 还是 **B. 远程 7×24 Linux 服务器 + 客户端**；优先使用 GitHub Releases 预编译安装包与一行安装脚本，不要要求用户在聊天中发送 SSH 密码或私钥原文，装完后验证健康状态并完成配对。

---

### 方式 3：Linux 7×24 服务端一行命令安装（无需 `git clone` / 无需预装 Node）

预编译单包已内置 **Core + Web + 7×24 总管（Chief）+ 嵌入式 PostgreSQL**，自动适配 `x86_64` / `arm64`（国内服务器内置自动镜像回退，也可显式加 `--mirror https://ghfast.top/`）：

```bash
# 公网服务器（无域名自动签发 Let's Encrypt 公网 IP 短期 HTTPS，手机可直接连）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# 绑定自有域名（自动 Caddy HTTPS）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# 内网主机 / 国内未备案服务器（走 Tailscale 自动 HTTPS，无需开放 80/443）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

安装完成后会打印**电脑/手机连接码**与一键配对链接（`anywhereai://connect?...`）。连接后在客户端保存一次模型 API，即自动加密同步激活远端 7×24 总管，无需手改任何 `.env`。

<details>
<summary><strong>只想先看 UI 演示，或从源码开发运行？展开查看</strong></summary>

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI/web && npm install && npm run dev
# 浏览器打开 http://127.0.0.1:5180/?aa-demo 体验内置中英双语演示数据
```

完整自托管进阶配置、Cloudflare Tunnel 与移动端安装说明见 **[快速开始与自托管指南 →](docs/guide/getting-started.md)** 与 **[移动端说明 →](mobile/README.md)**。

</details>

---

## 界面截图

<details>
<summary><strong>展开桌面端与手机端截图</strong></summary>
<br />

<table>
<tr>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/today-light.jpg" alt="今日工作台（浅色）" width="100%" /><br />
    <sub><strong>今日工作台（浅色）</strong>：日程、待办、运行中的 Agent、本周沉淀与一键撤销</sub>
  </td>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/chat-dark.jpg" alt="多设备 Agent 对话（深色）" width="100%" /><br />
    <sub><strong>多设备对话（深色）</strong>：总管派活给 Mac 上的 Claude Code，内联 GPU 审批与原生模式选择器</sub>
  </td>
</tr>
<tr>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/inbox-light.jpg" alt="人在回路收件箱" width="100%" /><br />
    <sub><strong>收件箱</strong>：阻塞确认、提案、日程冲突与安全的批量处理</sub>
  </td>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/docs-light.jpg" alt="Markdown 文档库与 LiveDoc" width="100%" /><br />
    <sub><strong>Markdown 文档库与 LiveDoc</strong>：嵌套项目、AI 写入标记、双链与大纲</sub>
  </td>
</tr>
<tr>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/calendar-light.jpg" alt="带 AI 抽取日程的统一日历" width="100%" /><br />
    <sub><strong>统一日历</strong>：你的日程与虚线标出的 AI 待确认日程同屏，冲突标记与外部同步</sub>
  </td>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/console-light.jpg" alt="多设备 Agent 控制台" width="100%" /><br />
    <sub><strong>Agent 控制台</strong>：服务端 Bot 与设备 CLI、每日 token 预算与紧急全部停止</sub>
  </td>
</tr>
</table>

<p align="center">
  <img src="docs/assets/readme/screenshots/mobile-showcase.jpg" alt="手机端：首页、收件箱与总管对话（iOS 与 Android）" width="920" /><br />
  <sub><strong>手机伴侣端（iOS &amp; Android）</strong>：晨间简报、随时审批与远程 Agent 对话</sub>
</p>

</details>

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| **[快速开始与自托管指南](docs/guide/getting-started.md)** | 本地演示、一键部署 Linux 中枢、桌面与手机配对、起步模板 |
| **[核心功能](docs/guide/features.md)** | 今日工作台、总管、收件箱、LiveDoc、日历与 `⌘K` |
| **[信息源接入与监控管线](docs/guide/sources.md)** | 云端连接器、本机 WeFlow 桥接、只读监控员、L1 / L2 / L3 自主等级 |
| **[多 Agent 与多设备联邦](docs/guide/agents-and-devices.md)** | Claude / Codex / DSH 适配、28+ ACP 命令行 Agent、SSH 中继、MCP 注册表、检查器 |
| **[Markdown 文档库与起步模板](docs/guide/documents.md)** | 五层校验、`AGENTS.md` 写作指南、LiveDoc 三方合并、Obsidian 导入 |
| **[系统架构与安全设计](docs/guide/architecture.md)** | 中枢、总管与设备节点拓扑，数据流，权限边界 |
| **[桌面与移动端构建](BUILD.md)** | Electron 打包、macOS 公证、Windows / Linux 安装包、原生通知 |
| **[移动端说明（Android / iOS）](mobile/README.md)** | Android APK 签名、iOS Swift Package Manager、扫码配对 |
| **[CLI 桥接](bridges/README.md)** | 无界面环境下的 `source-feed.mjs` 与 `weflow-bridge.mjs` |

> 目前各篇指南为英文版。

---

## 参与贡献

欢迎在 [Issues](https://github.com/Fanzy27/AnywhereAI/issues) 提交 bug、想法和 pull request。仓库结构、构建与测试命令、双语检查见 [CONTRIBUTING.md](CONTRIBUTING.md)。
<!-- COMMUNITY：社群建好后在这里加 Discord / 微信群链接。 -->

## 致谢与开源协议

AnywhereAI 的设计与实现受益于 **Orca**、**DeepSeek Harness (DSH)**、**DS-Bot**、**Agents Anywhere** 和 **OAR** 等开源项目。完整的第三方版权与改编声明见 [NOTICE](NOTICE)。

本项目采用 **[Apache License 2.0](LICENSE)** 开源。

<p align="center">
  <a href="https://star-history.com/#Fanzy27/AnywhereAI&Date"><img src="https://api.star-history.com/svg?repos=Fanzy27/AnywhereAI&type=Date" alt="Star 增长曲线" width="600" /></a>
</p>
