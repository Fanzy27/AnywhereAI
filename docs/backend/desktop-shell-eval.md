# 桌面壳方案评估：X / Y / Z（DS-Bot app vs 自有 platform/desktop）

所有路径相对 `/Users/alice/data/AnywhereAI/`。标「未核实」= 未实际运行/未读全。

## 1 事实（已读源码）
- DS-Bot app：`data/research/DS-Bot/app`，Electron 44.7.0、electron-builder 26.17、electron-updater 6.8.10（package.json）；主进程 `src/*.mjs` 共 ~8.2k 行（main.mjs 1552、start-window 989）。我们：`platform/desktop/src/main.cjs` 159 行 + preload 37 行，Electron ^33。
- **窗口不是自有 UI**：`src/host.mjs` 在子进程里 `runProfile()` 启动 DSH（`@deepseek-ai/dsh@0.2.2-rc.1`）+ `ds-bot` 插件，监听 127.0.0.1 随机端口，IPC 回传 launch URL；`main.mjs:436/1413-1431` 用 `win.loadURL(launchUrl)` 换 cookie 后加载 `http://127.0.0.1:port/`。即 UI = DSH Web 前端 + ds-bot 插件通过 `webServer.collectIndexInjections()` 注入（host.mjs 末行）的页面/面板。`app/ui/src`（723 行 js）只是 start 页/小部件，不是主界面。
- 主进程 IPC（`main.mjs:769-908`，preload `src/preload.cjs`，仅 origin==host 的页面才注入 `dsBotApp`）：idle、notify、dataLocation/moveData、browserAcquire/View*（Bot 浏览器 WebContentsView，`bot-views.mjs`）、browserImport*、appUpdate*、computer 光标/指示窗（`computer-cursor.mjs`、`computer-indicator.mjs`）、folder picker。均用 `assertWindow/fromWindow` 校验来源。
- Host 进程：Linux 用 `build/runtime` 内独立 Node（避免 sharp libvips 冲突），其余平台 Electron Node 模式（`host-process.mjs`）；`pnpm` 作为外部进程装插件，asarUnpack 一大批原生件（node-pty、sharp、koffi、cua-driver、LibreOffice Kit，`electron-builder.yml`）。
- 能力在 ds-bot 插件而非壳：本地 CLI agent `ds-bot/src/host/local-agents/{claude,codex,acp,discover,adapter}.js`、computer use `ds-bot/src/host/computer/` + `@deepseek-ai/dsh-computer-use`/`dsh-cua`、link `link/`。入口 `ds-bot/plugin.js`（package exports）。
- 许可：DS-Bot Apache-2.0（`DS-Bot/LICENSE`, `NOTICE`）；DSH MIT。义务：保留 LICENSE/NOTICE、改动文件标注、MIT 版权声明随包分发。可闭源私有 fork。
- ds-bot Node 要求：任务描述称 >=24.9；README 称源码运行 Node 22.19+（冲突，未核实 package.json engines）。Electron 44 内置 Node 版本未核实。

## 2 对比

| 维度 | X：以 DS-Bot app 为壳 | Y：自有壳 + 子进程 | Z：自有壳 + 库复用 |
|---|---|---|---|
| 我们的 React 当主 UI | 难：窗口/preload/IPC/cookie 握手/start 窗口全按「加载 DSH 页」设计；要换成加载 dist 并重写 preload 绑定条件（origin==host），等于砍掉 main.mjs 一半；DSH UI 与 React 并存只能做 view/路由 | 容易：现状 | 容易 |
| 本地 CLI agent | 免费自带 | 经 DSH/ds-bot HTTP/feed API 间接用，需起整套 DSH | 直接 import local-agents（claude.js/codex.js/discover.js）—需确认其对 cordis 上下文的依赖（未核实） |
| computer use | 自带（mac 签名 helper、光标/指示窗、权限）| 需起 DSH+cua 驱动，壳要自做指示窗 | 只能复用 dsh-computer-use/cua 包，指示窗/签名 helper 自己搬（mac 签名 helper 为 DeepSeek Developer ID，见 yml signIgnore）|
| tray/快捷键/badge/titlebar | 自带 tray.mjs，无全局快捷键/badge 需补；titlebar 为 DSH caption 带，我们的 drag strip 要重做 | 保留 | 保留 |
| onboarding | start-window 989 行品牌动画+数据位置，全是 DS Bot 品牌，改造成本高 | 自做 | 自做 |
| 自动更新 | 自带 updates.mjs（指向 GitHub Fei2411/DS-Bot，需改源）| 自做 electron-updater | 自做 |
| 打包 | 已解决 mac/win/linux（含 runtime payload、原生件 unpack），但体积大（含 Python/Office/LibreOffice）| 简单，但嵌 DSH 后同样要解决原生件 | 中 |
| 上游合并 | 改动面大（main.mjs/preload/start），每 2-4 周冲突重 | 零冲突（只 bump 依赖版本）| 仅依赖内部 API 变动 |
| 进程/版本 | Electron 44 | Electron 33→需升级；DSH 子进程需 ≥Node 要求，可打包独立 Node | 同 Y，且库在壳主进程内跑，受 Electron Node 版本约束（风险）|
| 体积/启动 | 重（DSH 必启）| DSH 可按需懒启动 | 轻 |

## 3 推荐：Y（以 Z 为演进方向，先不 import 内部库）
理由：我们 UI 是主角、壳仅 196 行，已含 tray/快捷键/badge/titlebar；X 要把 DS-Bot 8k 行壳"反向改造"，合并负担最大且最终体验反而丢掉我们自己的 onboarding/标题栏。Y 把 DSH+ds-bot 当「可选子进程能力」：设备节点按需 spawn（沿用 `host.mjs`+`host-process.mjs` 思路，这两文件有 NOTICE 的 MIT 溯源，可直接借鉴并保留声明），通过其 loopback API + feed SSE 调用；本地 CLI agent 的第一步可更轻——直接参照 local-agents/claude.js 的 `--print stream-json` 做自有薄适配，不依赖 DSH。computer use 是唯一强依赖 DS-Bot 的点，放到 DSH 子进程里用。

## 4 迁移计划（文件级）
1. `platform/desktop/package.json`：Electron 33→44（与 DS-Bot 对齐，便于借鉴代码）；加 `electron-updater`。
2. 新 `platform/desktop/src/dsh-host.cjs/.mjs`：改写自 `DS-Bot/app/src/host.mjs`+`host-process.mjs`+`profile.mjs`（保留 MIT/Apache 声明），fork 出 DSH+ds-bot，收 `ready{url}`，Linux 用独立 Node。
3. `main.cjs`：加 device-node 管理器（懒启动、健康检查、退出 shutdown 消息）；preload 增加 `aa.device.*` IPC，仅 main-window origin 可用（仿 `assertWindow`）。
4. computer use：搬 `computer-indicator.mjs`/`computer-cursor.mjs`+预加载；mac 签名 helper 用 DS_BOT_COMPUTER_HELPER_HOME 方式（未核实可否离开 DS-Bot 包使用）。
5. `platform/web`：新增 device 页签，通过 IPC/HTTP 控制 DSH 子进程；按 §10.3 私有 fork `ds-bot` 作为 npm 依赖（`file:` 方式如 `app/package.json:68`）。
6. electron-builder：extraResources 加 runtime payload（可选 Office 不带）、asarUnpack 同 DS-Bot yml 的原生件清单；NOTICE 并入 DS-Bot/DSH 声明。
7. 更新：electron-updater 指向自有源。

## 5 工作量（粗估，未核实）
Y：约 2–3 人周（子进程+IPC+打包+computer-use 指示窗）。Z：+1–2 周且逐次受内部 API 影响。X：4–6 人周，之后每次合并 2–4 天。

## 6 风险
- DSH 0.2.2-rc.1 是预发布，接口变动大；固定版本。
- Node 版本冲突（ds-bot 要求 vs Electron 内置）→ 用独立 Node 子进程规避。
- 原生件（node-pty/sharp/koffi/cua）跨平台打包；mac 公证与 DeepSeek 签名 helper。
- 体积（Python/Office 载荷）→ 设备节点可选组件下载。
- DSH 页面与我们的登录/会话模型双轨（cookie 握手），Y 里只当 API 用，不加载其页面。

## 7 最小 spike（先做，约 1–2 天）
1. 在 `platform/desktop` 里 `fork` 一个脚本，复制 `host.mjs` 用 `npm i ds-bot@file:` + DSH 0.2.2-rc.1，`--no-open --port 0`，拿到 ready URL。
2. 用 `curl` + launch token 换 cookie，调用 ds-bot 创建 Bot/会话、订阅 `/feed` SSE（ds-bot/src/host/feed.js），验证不加载 DSH 页面即可驱动。
3. 触发一次 local-agent（claude 引擎）与一次 computer-use 动作，验证在 Electron 33 与 44 Node 模式下均能起。
通过 → 走 Y；若 API 无法脱离 DSH 页面使用或 computer-use 不可独立 → 退到 X 的缩减版（仅保留 DS-Bot 壳作 "设备窗口"，我们的壳主窗口通过 BrowserView 嵌入）。

## 8 Spike 结果（2026-11-19）
环境：`data/spike/dsh-host`（gitignored；DSH_HOME/HOME 隔离、mock 模型、未碰真实 ~/.dsh 等）。复现命令见该目录 `README.md`；原始输出 `results-drive.txt`。

| # | 检查 | 结果 | 证据 |
|---|---|---|---|
| 1 | 纯 Node 子进程启动 DSH+ds-bot（`--no-open --port 0`） | PASS | `fork(src/host.mjs)` 收到 IPC `{type:'ready',url,injections:13}`，`http://127.0.0.1:58682/?token=…`；`GET /` 无 cookie → 401（服务在应答）；`shutdown` 消息后 `clean exit` |
| 2 | 不加载页面取得鉴权 | PASS | `fetch(launchUrl,{redirect:'manual'})` → 303 + `Set-Cookie: dsh-auth-…`；带 cookie 的 `POST /api/bot {endpoint:'hello'}` → 200 ok；无 cookie → 401。注：同一 token 第二次换取仍 303+Set-Cookie（并非一次性，与 main.mjs 注释「spent」不同，未深究） |
| 3 | 仅 API 驱动 Bot + /feed SSE | PASS | `hello`: api=1, plugin ds-bot 0.3.8, 28 项 capabilities；`state` 自动有 1 个 Main Bot；`create-bot` ok；`send`(sessionId,text) 200；`chat` 读到 user + mock 回复「收到：hello from spike…」；`GET /api/bot/feed` 200 `text/event-stream`，收到 hello×1、revision×4、live×2、message×4、stream×7(start/text/end)、notice×2 |
| 4 | 本地 agent 探测（不开会话） | PASS | `local-agents` → `detected:[{route:'local-codex-cli',path:'/Users/alice/.local/bin/codex',version:'codex-cli 0.167.0-alpha.3.2',signIn:'codex login',signedIn:null}]`；claude 未出现（本机无）；`custom:[]` |
| 5a | Electron 33（platform/desktop）node 模式 | **FAIL** | `ELECTRON_RUN_AS_NODE=1` 得 Node v20.18.3；DSH 要求 `engines node>=24.9`，且 host 准备阶段对 Electron 做运行时指纹校验：`fatal: node-addon-require-builtin unsupported … supported Electron versions: 43.0.0, 44.0.0, 44.7.0, 45.0.0-alpha.6` |
| 5b | Electron 44.7.0 node 模式 | PASS | Node v24.21.0；同一 host 脚本 `ready` → token 换取 303 → `shutdown-complete` exit 0。（仅 `ELECTRON_RUN_AS_NODE` + child_process/fork；未实测 `utilityProcess.fork`，未实测 Electron 44 下完整 API 流程） |
| 5c | 系统 Node 22.23.4 | FAIL（预期） | npm 报 EBADENGINE；用 npm 包 `node@24`（v24.22.3）装在 $SPIKE/node24 即可，未改系统 Node |
| 6 | computer-use 静态分析（未运行） | 部分 | 引擎在插件内：`ds-bot/src/host/computer/{index,catalog,leases,mac-helper}.js`，只依赖 `dsh-llm`/`dsh-tools`；需 npm 包 `dsh-computer-use`、`dsh-cua`、`dsh-experimental-computer-use-cua-driver-native`（已随 npm install 装好）、optional `dsh-experimental-cua-macos`（含 `DSH Computer Use.app` 原生 helper）+ `@trycua/cua-driver-darwin-arm64`（.node）。无需 DS-Bot app 即可加载；`mac-helper.js` 要把 helper 复制到 bundle 外、需 `ditto/xattr/codesign` 与屏幕录制/辅助功能授权。壳侧只有「指示窗/光标覆盖层」（`computer-indicator.mjs`、`computer-cursor.mjs`，IPC `ds-bot:computer*`）是纯展示，可不要 |

### 阻塞/发现
- **Node/Electron 版本是硬约束**：DSH 需 Node>=24.9 且仅认 Electron 43/44/45；我们的 Electron 33 不行 → 壳须升到 ≥44（或自带独立 Node 24 子进程，`host-process.mjs` 在 Linux 就是这么做的）。README 里「Node 22.19+」与 package engines 不符，以 engines 为准。
- pnpm 不需要：`runProfile` 的 `packageManager` 参数省略即可，npm install 的依赖图作为 install anchor，ds-bot 以 `file:` 依赖启动成功。
- 未验证：真实模型、claude/codex 会话、computer-use 动作、`utilityProcess`、打包后（asar/签名）路径、profile 数据目录迁移。

### 结论：**GO（有条件）**——Y 的前提成立
host 可作为 pinned 子进程无页面运行，经 loopback cookie 鉴权 + `POST /api/bot` + `GET /api/bot/feed` 完整驱动 Bot。条件：(1) 壳 Electron ≥44.7（或随包 Node 24）；(2) 把 DSH/ds-bot 版本钉死（API 仅承诺 `hello.api` 1，靠 `capabilities` 协商）；(3) 后续还要用真实环境补验 local-agent 会话与 computer-use。

### 设备节点应调用的 API 面
传输：spawn host（`--no-open --port 0`，IPC 取 `ready.url`）→ `GET url` 取 cookie（用 `redirect:'manual'`）→ 之后全部带 `Cookie`。
- `POST /api/bot` body `{endpoint,payload}` → `{ok,value|error}`：`hello`（握手/capabilities）、`state`、`models`、`create-bot`、`chat {botId}`、`send {sessionId,text}`、`room-chat`、`notices {boot,since}`、`approval-answer`、`stop-chat`、`stop-member-work`、`local-agents`/`local-agent-models`、`computer-system-status`、`computer-shot`、`memory-view` 等（READS 列表见 `ds-bot/src/host/channel.js:195`）。
- `GET /api/bot/feed`（SSE）：`hello`（revision/api/boot/seq）、`revision`、`live`、`message`、`stream`（phase start/text/end）、`notice`、`room`；断线后用 `hello`+`notices` 补齐。
- 避免 `phone-*`、`folder-pick`（仅本机原生弹窗）。
