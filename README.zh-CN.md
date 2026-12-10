<h1 align="center">
  <img src="docs/assets/readme/logo.png" alt="AnywhereAI" width="52" valign="middle" />&nbsp; AnywhereAI
</h1>

<p align="center">
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest"><img src="https://img.shields.io/github/v/release/Fanzy27/AnywhereAI?style=flat-square&color=d97757&label=release" alt="最新版本" /></a>
  <a href="https://github.com/Fanzy27/AnywhereAI/stargazers"><img src="https://img.shields.io/github/stars/Fanzy27/AnywhereAI?style=flat-square&label=%E2%98%85&color=525252" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-171717?style=flat-square" alt="开源协议：Apache 2.0" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-525252?style=flat-square" alt="桌面端：macOS、Windows、Linux" />
  <img src="https://img.shields.io/badge/iOS%20%7C%20Android-d97757?style=flat-square" alt="移动端：iOS、Android" />
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2"><img src="https://img.shields.io/badge/%E9%A3%9E%E4%B9%A6%E7%BE%A4-%E7%82%B9%E5%87%BB%E5%8A%A0%E5%85%A5-3370FF?style=flat-square" alt="加入飞书交流群" /></a>
  <a href="#加入交流社群"><img src="https://img.shields.io/badge/%E5%BE%AE%E4%BF%A1%E7%BE%A4-%E6%89%AB%E7%A0%81%E5%8A%A0%E5%85%A5-07C160?style=flat-square&logo=wechat&logoColor=white" alt="加入微信交流群" /></a>
  <a href="https://discord.gg/K8H5nMB7Vq"><img src="https://img.shields.io/badge/Discord-%E5%8A%A0%E5%85%A5%E7%A4%BE%E7%BE%A4-5865F2?style=flat-square&logo=discord&logoColor=white" alt="加入 Discord 社群" /></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-%E7%A4%BE%E5%8C%BA%E5%8F%8B%E9%93%BE-1f2937?style=flat-square&logo=linux&logoColor=white" alt="LINUX DO 社区友链" /></a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <strong>简体中文</strong></sub>
</p>

<h2 align="center">不用再一个个盯 AI 窗口了——你的个人 AI 总管</h2>

<p align="center">
  AnywhereAI 是一个开源、自托管的个人 Agent 平台，用来一起管理你的日常、工作与多个 AI Agent。<br />
  它替你盯着选定的邮件和群聊，把要做的事自动派到对应的项目和会话；<br />
  平时你只用跟总管或项目管家对话，任务做完后带着验证材料送到收件箱统一验收，结果沉淀在多端同步的 Markdown 文档库里。
</p>

<p align="center">
  <strong>直接下载：</strong>
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg">macOS (Apple Silicon)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg">macOS (Intel)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe">Windows</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage">Linux</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk">Android</a> ·
  <a href="#安装与使用">iOS / 7×24 服务端</a>
</p>

<p align="center">
  <sub>或者把本仓库链接发给你的 Agent，让它按 <a href="docs/AGENT_INSTALL.md">安装指南</a> 帮你自动装好</sub>
</p>

<!-- 原生 1080p 带声宣传片（源文件：docs/assets/readme/videos/hero-loop-zh.mp4，无声动图备选：docs/assets/readme/demos/hero-loop-zh.webp） -->

https://github.com/user-attachments/assets/e2d6889f-e636-4b77-9c7e-125adfa0bcb4

<p align="center">
  <sub>42 秒 1080p 宣传片 · 点击播放器右下角可开启声音</sub>
</p>

<p align="center">
  <img src="docs/assets/readme/flow-routing-acceptance.jpg" alt="分级路由与集中验收示意图：日常与外源任务经总管与项目管家路由至多设备与远端服务器上的执行会话，完成后附带交付材料回到收件箱集中验收" width="960" />
</p>

---

## 为什么做 AnywhereAI

同时用上几个 AI 工具之后，日常里最耗精力的是在各种窗口之间来回切、搬运上下文、挨个核对结果：

| 平时常见的麻烦 | 用 AnywhereAI 之后 |
| --- | --- |
| 微信、飞书、邮件、会议纪要里随时冒出新任务和约定，全靠脑子记、手动抄待办 | **自动盯着选定的内置与自定义信息源**，滤掉群聊闲聊，日程和待办记进文档，要动手的任务自动派给对应项目 |
| 同时开好几个 Claude Code / Codex 会话，得自己记每个窗口在干什么、手抄上下文 | **只用跟管家说话**：日常找总管，集中项目只跟项目管家聊，它自己查历史会话、续聊和搬运背景 |
| Agent 跑完后，得挨个切回窗口翻终端、看截图、核对结果 | **收件箱统一验收**：Agent 不能私自勾掉待办，做完后带着报告、截图或文件进收件箱，你在一个地方看完拍板 |
| 笔记在 Obsidian，日程在日历，对话散在终端，上下文各管各的 | **多端同步的 Markdown 文档库**：待办、日程、项目、人物和知识都在同一套纯文本文件里，你和 Agent 共享上下文 |
| 合上笔记本就断联，出门在外没法审批或继续跑远程任务 | **服务端与多端客户端协同**：7×24 服务端常驻，各台电脑接入本地 Work Agent，手机随时看材料、点批准 |

---

## 1. 只跟管家说话，只在收件箱验收

很多时候你只想把事情交代出去，做完后看一眼结果，不想自己管理十几个终端会话。AnywhereAI 把**派活**和**验收**做成了一条清晰的链路：

<p align="center">
  <picture>
    <source srcset="docs/assets/readme/demos/routing-and-acceptance-zh.webp" type="image/webp">
    <img src="docs/assets/readme/demos/routing-and-acceptance-zh.poster.jpg" alt="只跟项目管家说一句目标，后台自动匹配历史会话并派给执行 Agent，完成后在收件箱原地预览 HTML 报告并一键通过" width="100%" />
  </picture>
</p>

- **日常找总管，具体项目只找项目管家。** 生活杂事、日程安排、跨项目事务直接找总管 Anywhere；每个长期推进的项目可以建一位专属的**项目管家（Project Bot）**，绑定对应设备、代码目录、默认 Agent 和项目文档。
- **不用记住每个会话在做什么。** 你只用说清目标，管家派单前会自动搜索历史会话——能接着聊的优先续聊，需要新开的会把之前摸过的代码路径、踩过的坑和已有结论一起带过去。想问正在跑的会话进度，管家会从旁路只读询问，不会打断当前工作。
- **所有结果汇到收件箱集中验收。** 平台规定任何 Agent 都不能替你勾掉未完成待办。做完后必须把验证材料——例如交互式 HTML 报告、截图、产出文件或链接——打包成验收卡发到你的收件箱。
- **原地看材料、原卡提修改。** 在电脑或手机的收件箱里就能直接预览报告和图片；哪里要改，直接在卡片下方回复即可，Agent 改完后会更新到同一张卡里，不会反复刷屏。点下「通过」后，待办自动勾选完成，结论同步记进文档。

---

## 2. 自动盯着外部信息源，把任务送到该去的地方

接入那些真正会产生待办、日程和需求的消息渠道——无论是内置的邮箱与聊天平台，还是你自己保存的会议记录、本地笔记目录或外部脚本。把服务端跑在服务器上后，合上笔记本也会 7×24 小时在后台替你看着。

<p align="center">
  <a href="docs/guide/sources.md">
    <picture>
      <source srcset="docs/assets/readme/demos/source-monitoring-zh.webp" type="image/webp">
      <img src="docs/assets/readme/demos/source-monitoring-zh.poster.jpg" alt="外部群聊与邮件自动整理成待办、日程冲突卡片，并把项目需求自动路由给对应项目管家" width="100%" />
    </picture>
  </a>
</p>

- **只看你勾选的范围。** Gmail、Outlook / M365 和通用 IMAP 全部只读，不改动未读状态；飞书、Slack、Discord、Telegram 和微信只读取你显式开启的会话和频道，范围在服务端强制过滤，未勾选的内容不会存储。
- **开放通用自定义信息源，不止内置平台。** 提供开放摄入接口（`POST /api/v1/ingest/push`，最小只需 `{"text": "..."}`）、零依赖本地目录桥（`bridges/folder-bridge.mjs`）与 `.md`/`.txt`/JSON 导入——你自己保存的会议纪要与录音转写文件夹、Obsidian/本地笔记、钉钉/企业微信/iMessage/QQ/WhatsApp 等任意平台聊天记录，以及 Webhook/RSS/自动化脚本，接入后立即享有同等的按对象分窗（会议与笔记支持 1 分钟快速防抖）、长文与标题完整透传、文档库去重、项目路由与收件箱验收。每台设备公共目录（`~/.anywhereai/skills/custom-source/SKILL.md`）同步纯 Markdown 技能文件，直接让总管或本机任意 Agent 帮你配好并跑通测试。
- **按完整对话理解，减少零碎打扰。** 系统会把同一对象的讨论合成窗口（静默 10 分钟、满 50 条或会议结束）再处理，结合你的文档库去重，过滤群里的闲聊、广告和无关广播。
- **该记的记，该做的直接派下去。** 日程和简单备忘整理进日历与待办；涉及某个项目的需求、Bug 或跟进事项，自动路由给对应的项目管家或总管处理；无关噪音静默归档。
- **自主程度按信息源自己定。** 默认每次都先问你确认（L1）；熟悉之后可以按渠道放开纯追加记录（L2）或结构化更新（L3）。发邮件、跑脚本等对外或高风险操作，永远要先经过你同意。

<p>
  <kbd><img src="web/src/ui/brands/gmail.svg" alt="" width="15" valign="middle" /> Gmail</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/microsoft.svg" alt="" width="15" valign="middle" /> Outlook / M365</kbd> &nbsp;
  <kbd>通用 IMAP 邮箱</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/feishu.svg" alt="" width="15" valign="middle" /> 飞书 / Lark</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/slack-color.svg" alt="" width="15" valign="middle" /> Slack</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/discord.svg" alt="" width="15" valign="middle" /> Discord</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/telegram.svg" alt="" width="15" valign="middle" /> Telegram</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/wechat.svg" alt="" width="15" valign="middle" /> 微信（ClawBot / 开放推送）</kbd> &nbsp;
  <kbd>CalDAV / ICS 日历</kbd> &nbsp;
  <kbd>本地会议纪要 / Markdown 文件夹</kbd> &nbsp;
  <kbd>自定义信息源 API / 任意聊天平台 / Webhook</kbd>
</p>

[查看信息源接入说明 →](docs/guide/sources.md) · [自定义信息源接入指南 →](docs/guide/custom-sources.zh-CN.md)

---

## 3. 把你常用的 Agent 都接进来，统一管理

不同任务适合不同的 Agent。AnywhereAI 把你各台电脑和服务器上的 Work Agent 收到同一个界面里，既可以直接对话，也统一纳入总管和项目管家的调度。

<p align="center">
  <a href="docs/guide/agents-and-devices.md">
    <picture>
      <source srcset="docs/assets/readme/demos/multi-agent-devices-zh.webp" type="image/webp">
      <img src="docs/assets/readme/demos/multi-agent-devices-zh.poster.jpg" alt="在一个界面里使用并调度多台设备上的 Claude Code、Codex、Cursor、Antigravity、DSH、CodeBuddy，带右侧检查器" width="100%" />
    </picture>
  </a>
</p>

- **已完成实测接入 6 款主力 Agent。** 目前已完整适配并实测 **Claude Code、OpenAI Codex、Cursor、Antigravity、DeepSeek Harness（DSH）与 CodeBuddy**；其他支持 ACP 协议的命令行 Agent 理论上也可以接入，但目前尚未逐一测试验证。
- **保留每个 Agent 原本的使用体验。** 它自己的斜杠命令、模型列表、思考强度、权限与计划模式都在输入框旁边直接切换；会话进行中也能排队发下一条消息或中途插话。
- **顺手的右侧工作台。** 每个会话旁边都有文件树、Git Diff、子 Agent 执行树、真实终端和内嵌浏览器，减少在编辑器和终端之间频繁切换。
- **多台设备协同，出门也能接着跑。** Mac、Windows、Linux 工作站和 GPU 集群都可以安装客户端（或通过 SSH 中继）接入同一台服务端；需要审批的耗时或高权限操作，会直接推送到手机。

<p>
  <kbd><img src="web/src/ui/brands/anywhere-color.svg" alt="" width="15" valign="middle" /> 总管 Anywhere</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/claude-color.svg" alt="" width="15" valign="middle" /> Claude Code</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/codex-color.svg" alt="" width="15" valign="middle" /> OpenAI Codex</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/cursor.svg" alt="" width="15" valign="middle" /> Cursor</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/antigravity-color.svg" alt="" width="15" valign="middle" /> Antigravity</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/deepseek-color.svg" alt="" width="15" valign="middle" /> DeepSeek Harness (DSH)</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/codebuddy-color.svg" alt="" width="15" valign="middle" /> CodeBuddy</kbd> &nbsp;
  <kbd>+ 其他 ACP Agent（理论兼容，暂未逐一实测）</kbd>
</p>

[查看多 Agent 与多设备说明 →](docs/guide/agents-and-devices.md)

---

## 4. 多端同步的 Markdown 文档库（像内置了 Obsidian）

工作、生活、项目进展、人物关系、日程待办和知识笔记，全部存在一套普通文本的 Markdown 文档库里，在电脑、手机和服务端之间实时同步，并且直接和你的总管、项目管家联动。

<p align="center">
  <a href="docs/guide/documents.md">
    <picture>
      <source srcset="docs/assets/readme/demos/markdown-vault-zh.webp" type="image/webp">
      <img src="docs/assets/readme/demos/markdown-vault-zh.poster.jpg" alt="多端同步的 Markdown 文档库：目录树、就地编辑、内嵌图片与 HTML 报告预览、AI 修改标记与一键撤销" width="100%" />
    </picture>
  </a>
</p>

- **纯文本 Markdown 是唯一的事实来源。** 数据库只用来做搜索和同步，你的笔记始终可读、可备份、随时能带走；除了 Markdown，也原生支持内嵌图片（含 Obsidian 双链图）和沙箱预览的交互式 HTML 文档。
- **和前面所有能力实时联动。** 外部消息提取的日程和待办、项目管家的最新状态、验收通过的交付结论，都会自动落回对应文档；下一轮会话开始时，Agent 直接从这里读上下文，不用一遍遍重新解释。
- **AI 用得上，也改不坏。** 无论你手改还是 Agent 修改，所有写入都经过统一的五层校验；每个目录都可以放一份 `AGENTS.md` 写清你的格式和规矩，Agent 写入前必须先读过。每一轮 AI 修改都是一份独立变更集，随时一键撤销；你正在打字时，并发修改会自动逐行合并。
- **旧笔记带得进来，私密内容守得住。** 支持一步导入已有的 Obsidian 库；放进 `sealed/` 目录的私密文档对所有 Agent 和搜索完全不可见。内置通用、研究者、开发者、学生四套中英双语起步模板，开箱就能用。

[查看文档库与起步模板 →](docs/guide/documents.md)

---

## 电脑、手机和日常体验

<p align="center">
  <img src="docs/assets/readme/screenshots/all-devices-showcase-zh.jpg" alt="AnywhereAI 全端界面：桌面工作台、菜单栏快速查看、桌宠、iOS 与 Android 客户端及手机桌面小组件" width="100%" />
</p>

- **今日工作台与统一日历**：早上打开就能看今天的日程、待办、正在工作的 Agent，以及昨晚 AI 替你整理好的内容（每条可撤销）；日历支持月/周/日/三日视图，可与飞书、CalDAV、ICS 双向同步并标出冲突。
- **顺手的桌面端**：支持 macOS、Windows、Linux，带菜单栏快查弹窗、全局速记快捷键（`⌘⇧Space`）、语音输入和轻量桌宠。
- **随时处理事务的手机端**：提供 iOS 与 Android 正式客户端，支持扫码配对、桌面小组件（收件箱 / 日程 / 待办）和推送通知，在外面也能随时看验收材料、回复或点批准。
- **中英双语与外部工具**：界面、文档模板和 Agent 语言均可自由切换；内置统一的 MCP 服务器管理，凭据加密保存，可按 Bot 单独授权。

---

## 安装与使用

### 先看懂部署结构：服务端 + 客户端

AnywhereAI 由**服务端**和**客户端**两部分组成，装之前先分清各自负责什么：

| 组件 | 装在哪里 | 负责什么 |
| --- | --- | --- |
| **服务端（Server）** | **推荐装在 7×24 在线的 Linux 服务器上**（云主机 / VPS / 家用常开主机）；也可先用桌面客户端内置的本地服务端体验 | 常驻运行总管 Anywhere、项目管家、外部信息源监控、定时简报与多端同步的 Markdown 文档库；合上笔记本后照常在线工作 |
| **桌面客户端（macOS / Windows / Linux）** | 装在你平时工作、需要跑 Agent 的每一台电脑上（可以装多台，都连到同一台服务端） | 既是**你平时使用的前端界面**，也是**把这台电脑上的 Work Agent（Claude Code / Codex / Cursor / Antigravity / DSH / CodeBuddy）接入平台的节点** |
| **手机客户端（iOS / Android）** | 装在你的手机上，扫码连到同一台服务端 | 出门在外查看今日简报、在收件箱预览交付材料并验收、回复总管和审批远程任务 |

```text
                ┌────────────────────────────────────────────────────┐
                │  服务端（推荐 7×24 Linux 服务器）                     │
                │  总管 Anywhere · 项目管家 · 信息源监控 · Markdown 库  │
                └──────────▲────────────────────▲────────────────────┘
                           │ 加密出站连接         │ HTTPS / 推送
            ┌──────────────┴──────────┐   ┌─────┴──────────────────┐
            │ 桌面客户端（可装多台电脑） │   │ 手机客户端（iOS/Android）│
            │ · 用户交互前端            │   │ · 随时对话与收件箱验收   │
            │ · 接入本机 Work Agents    │   │ · 桌面小组件与审批通知   │
            └─────────────────────────┘   └────────────────────────┘
```

### 方式 1：直接下载客户端（最省心，零命令行）

前往 **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** 或点击下方直链下载正式安装包：

| 平台 | 直接下载 | 说明 |
| --- | --- | --- |
| **macOS（Apple Silicon）** | [AnywhereAI-mac-arm64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg) | M1–M4，已签名公证（内置本地服务，也可连接远程服务端） |
| **macOS（Intel）** | [AnywhereAI-mac-x64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg) | 已签名公证（内置本地服务，也可连接远程服务端） |
| **Windows（x64）** | [AnywhereAI-win-x64.exe](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe) | 桌面安装程序 |
| **Linux 桌面（x64）** | [AppImage](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage) · [.deb](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.deb) | 桌面安装程序 |
| **Android** | [AnywhereAI-android.apk](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk) | 官方 APK，安装后扫码配对服务端 |
| **iOS** | 正式安装包（TestFlight） | 正式打包发布，安装后扫码配对服务端 |

首次打开桌面客户端有三种配置路径：
1. **部署 7×24 远程服务端（推荐）**：点「让 AI 助手帮我配置」，接入一个模型 API（或直接复用本机已登录的 Claude Code / Codex），在对话里告诉它服务器地址即可。密码通过原生加密卡片输入（不经过模型），自动在服务器上装好服务端、配好手机直连的 HTTPS，并把当前电脑和本机 Agent 接入。
2. **连接已装好的服务端**：粘贴连接码或扫码接入（家里和公司的第二台电脑、手机都走这一步）。
3. **先在本机单机体验**：点「启动本机服务」，直接启用客户端内置的本地服务端，零服务器立刻试用完整功能。

### 方式 2：把本页面发给你的 AI Agent 自动装

如果你正在使用 **Claude Code、Codex、Cursor、Antigravity 或 CodeBuddy**，直接把本仓库链接发给它，说一句：

> **「帮我安装并配置 AnywhereAI」**

<!-- AGENT_INSTALL_ENTRYPOINT -->
> **给 AI Agent 的说明**：AnywhereAI 采用「服务端 + 客户端」架构——服务端推荐装在 7×24 Linux 服务器上运行总管、信源监控与文档库；客户端装在用户电脑和手机上，作为交互前端并把本机 Work Agent 接入服务端（也支持单机本地模式试用）。动手前请先完整阅读 [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md)（仓库内置技能 `.claude/skills/install-anywhereai/SKILL.md`），先向用户确认 **A. 7×24 远程 Linux 服务端 + 客户端（推荐）** 还是 **B. 仅本机体验**，优先使用 GitHub Releases 预编译包与一行安装脚本，切勿在聊天中索要明文 SSH 密码或私钥。

### 方式 3：手动在 Linux 服务器一行命令部署 7×24 服务端

预编译单包已内置 **Core + Web + 7×24 总管 + 嵌入式 PostgreSQL**，自动适配 `x86_64` / `arm64`（国内服务器内置自动镜像回退，也可加 `--mirror https://ghfast.top/`），无需手动装 Node 或 `git clone`：

```bash
# 公网服务器（无域名也能自动签发公网 IP 短期 HTTPS，电脑和手机可直接连）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# 绑定自有域名（自动配置 HTTPS）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# 内网机器或 80/443 受限（通过 Tailscale 自动 HTTPS）：
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

装完后会输出桌面端与手机端的配对链接和连接码。打开上面下载好的桌面/手机客户端扫码或粘贴连接码即可接入；在客户端保存一次模型 API，会自动加密同步给远端 7×24 总管生效。

### 更新与升级（服务端 & 客户端安装包）

推荐顺序：**先更新服务端，再更新各端客户端安装包**。无论服务端还是客户端，原地覆盖升级都会**自动保留全部数据、文档库、模型配置与配对凭证，无需重新配对**。

- **更新 7×24 服务端（二选一）**：
  1. **桌面端一键让 AI 升级**：打开桌面端 **设置 → 服务器 → 让 AI 助手维护此服务器**，直接说「帮我升级服务器到最新版本」。
  2. **服务器命令行原地升级**：在服务器上重新运行一次 `install-server.sh`（幂等升级，自动保留 `/var/lib/anywhereai/data` 数据库与文档库、`/etc/anywhereai/*.env`、TLS 证书与所有已配对设备；若原安装使用了自定义域名 / Tailscale / 内网模式，记得带上相同参数）：
     ```bash
     # 公网 IP HTTPS 默认部署：
     curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

     # 自有域名 / Tailscale / 国内镜像示例（按你原部署方式附加参数）：
     curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
       | sudo bash -s -- --domain hub.example.com --email you@example.com
     # 国内加速：curl -fsSL https://ghfast.top/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash -s -- --mirror https://ghfast.top/
     ```
     升级脚本会自动切换 `/opt/anywhereai/current`、执行数据库迁移、自动修复旧版总管配对状态并强制验收 `anywhereai-core` 与 `anywhereai-chief` 均健康就绪；如从早期 `v0.1.0` 升级后总管仍在待机，在桌面端 **设置 → 服务器** 点一次 **「一键同步模型到总管」** 即可。
- **更新客户端安装包**（前往 **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** 下载最新版直接覆盖安装，本地配置与配对信息均保留）：
  - **macOS**：完全退出 AnywhereAI（`⌘Q`），打开新版 `.dmg` 将 `AnywhereAI.app` 拖入「应用程序」选择 **替换** 后重新打开。
  - **Windows**：先完全退出程序（含右下角托盘图标），运行新版 `AnywhereAI-win-x64.exe` 直接覆盖安装。
  - **Linux 桌面**：`.deb` 执行 `sudo apt install ./AnywhereAI-linux-x64.deb`；`.AppImage` 退出后直接替换原文件并 `chmod +x`。
  - **Android**：下载新版 `AnywhereAI-android.apk` 直接覆盖安装；**iOS**：在 **TestFlight** 中点击「更新」；**Web / PWA**：随服务端自动更新，强制刷新页面即可。

也可以把本仓库链接发给你的 AI Agent 直接说 **「帮我把 AnywhereAI 服务端和客户端更新到最新版本」**（详见 [安装与更新指南](docs/AGENT_INSTALL.md) 与 [自托管指南](docs/guide/getting-started.md#upgrading-anywhereai-server--clients)）。

<details>
<summary><strong>只想先看演示界面，或从源码运行？展开查看</strong></summary>

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI/web && npm install && npm run dev
# 打开 http://127.0.0.1:5180/?aa-demo 浏览内置中英双语演示数据
```

进阶部署、Cloudflare Tunnel 与移动端构建说明见 [自托管指南](docs/guide/getting-started.md) 和 [移动端说明](mobile/README.md)。

</details>

---

## 架构与隐私

因为 AnywhereAI 会读你的邮件、聊天和本地工作目录，下面这些边界都是默认开启的：

- **完全自托管，只服务你一个人。** 服务端跑在你自己的机器上，文档和数据留在你自己的目录和数据库里，模型服务商由你自己定。
- **客户端只向外连，不开放入站端口。** 每台电脑客户端与服务端之间只有一条认证后的出站加密连接；服务端不能向设备下发任意命令，只能调用设备声明的能力。
- **按 Agent 和设备分别控权。** 每一组（Agent，设备）都可以单独设置只读、常规执行或控制权限；外发邮件、删除数据、前台操控电脑等高风险动作永远先经过你确认。
- **只该读的地方严格只读。** 负责看外部消息的监控员被多层机制锁定为只读，不能改文件、也不能直接发外部消息。
- **私密内容彻底隔离。** `sealed/` 下的文档不会进入搜索、简报或任何 Agent 上下文；OAuth 令牌、应用密码和 MCP 凭据均以 AES-256-GCM 加密保存。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-zh-dark.svg">
    <img src="docs/assets/readme/architecture-zh-light.svg" alt="AnywhereAI 系统架构图：外部信息源、7×24 服务端与总管/项目管家、各设备客户端与 Work Agents、移动端客户端" width="100%" />
  </picture>
</p>

完整的数据流与安全模型见 [系统架构与安全设计 →](docs/guide/architecture.md)。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| **[快速开始与自托管指南](docs/guide/getting-started.md)** | 服务端与客户端部署、多端配对与起步模板 |
| **[核心功能](docs/guide/features.md)** | 今日工作台、总管与项目管家、收件箱验收、LiveDoc 与日历 |
| **[信息源接入与监控](docs/guide/sources.md)** | 云端连接器、自定义源、只读监控员与 L1/L2/L3 自主级别 |
| **[自定义信息源接入指南](docs/guide/custom-sources.zh-CN.md)** | 通用 `POST /api/v1/ingest/push`、会议纪要/本地文件夹桥接、各类聊天平台与设备公共 Markdown 技能目录（`~/.anywhereai/skills/`） |
| **[多 Agent 与多设备](docs/guide/agents-and-devices.md)** | Claude Code / Codex / Cursor / Antigravity / DSH / CodeBuddy、ACP 扩展与检查器 |
| **[Markdown 文档库](docs/guide/documents.md)** | 五层校验、`AGENTS.md` 写作指南、三方合并与 Obsidian 导入 |
| **[系统架构与安全设计](docs/guide/architecture.md)** | 拓扑、写入管线、审批机制与权限边界 |
| **[开发者工具与错误诊断](docs/guide/debugging-and-devtools.zh-CN.md)** | 内置 DevTools、脱敏本地日志（`main`/`core`/`node`）、一键复制 Agent 诊断报告与可选 CDP 接入 |
| **[构建与打包说明](BUILD.md)** | 桌面端打包公证、移动端正式打包说明 |
| **[移动端说明（Android / iOS）](mobile/README.md)** | Android APK、iOS 构建与扫码配对 |
| **[CLI 桥接](bridges/README.md)** | 零依赖通用 `folder-bridge.mjs` 与 `source-feed.mjs` |

> 目前各篇进阶指南为英文版。

---

## Build Together · 一起共建

AnywhereAI 最初是为了解决我自己的日常痛点写出来的，但每个人的工作习惯和工具链都不一样，一个人很难覆盖所有场景。无论你擅长什么方向，都非常欢迎一起来打磨这个平台：

- **UI / UX 与交互体验优化**：桌面端或手机端有觉得别扭的交互、排版细节或视觉想法，欢迎直接提建议、给草图或者提前端 PR。
- **平台还撑不住你的工作流**：如果你常用的信息源、Coding Agent、笔记/日历工具还没接上，或者觉得项目和上下文的组织方式不顺手，欢迎把你真实的工作流告诉我们，一起补齐或直接参与改造。
- **生态扩展、文档与工程共建**：新的信息源桥接、Agent 适配、起步模板、部署脚本、Bug 修复与双语文档完善，改动大小都很欢迎。

有任何想法、使用痛点或 Bug 反馈，直接到 **[GitHub Issues](https://github.com/Fanzy27/AnywhereAI/issues)** 聊聊（排查 Bug 可参考 **[开发者工具与错误诊断指南](docs/guide/debugging-and-devtools.zh-CN.md)** 一键复制脱敏诊断报告或用你的 Agent 直接读取本地日志）；准备动手提 PR 的朋友，请先阅读 **[CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)**（[English](CONTRIBUTING.md)）里的目录结构、本地验证、PR 评审与合并规范；安全漏洞请按 **[SECURITY.md](SECURITY.md)** 私密上报。

### 加入交流社群

- **国内交流（飞书群）**：[点击加入飞书群](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2) — 日常交流、工作流反馈与协作共建。
- **国内交流（微信群）**：扫描下方二维码添加微信（备注 `AnywhereAI`），拉你进微信交流群。
- **海外交流（Discord）**：[加入 Discord 社群](https://discord.gg/K8H5nMB7Vq) — 英文社区、自托管排障与全球开发者交流。

<p>
  <img src="docs/assets/readme/wechat-community-qr.png" alt="微信交流群二维码（扫码添加微信并备注 AnywhereAI 拉你进群）" width="180" />
</p>

---

## 开源协议与致谢

AnywhereAI 的设计与实现受益于 **Orca**、**DeepSeek Harness (DSH)**、**DS-Bot**、**Agents Anywhere** 与 **OAR** 等开源项目，完整第三方声明见 [NOTICE](NOTICE)。本项目基于 **[Apache License 2.0](LICENSE)** 开源。

<p align="center">
  <a href="https://star-history.com/#Fanzy27/AnywhereAI&Date"><img src="https://api.star-history.com/svg?repos=Fanzy27/AnywhereAI&type=Date" alt="Star 增长曲线" width="600" /></a>
</p>
