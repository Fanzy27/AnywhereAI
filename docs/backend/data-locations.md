# 数据位置与通用性设计（草案）

日期：2026-11-19。原则：每个人安装后，数据有**默认位置**，也能**自定义**，而且能**搬迁**；代码和仓库里不出现任何个人路径。
参考实现（已读）：DS-Bot `app/src/first-run.mjs`（144 行，首次启动选位置）、`move-data.mjs`（73 行，搬迁数据）、`main.mjs` 里的 `DS_BOT_HOME`/`DS_BOT_WORKSPACE` 环境变量覆盖。其余细节（磁盘空间检查 `freeAtStart`、`copy-tree.mjs`）未读全，标未核实。

## 1. 要存放的几类数据

| 类别 | 内容 | 在哪 | 默认位置（建议） | 可自定义 | 备份/同步 |
|---|---|---|---|---|---|
| 应用状态 | 窗口位置、日志、`locations.json`、设备令牌、缓存 | 设备 | 系统的 userData（Electron `app.getPath('userData')`） | 环境变量 `AA_SHELL_DATA`（仅调试/便携版） | 不备份，可重建 |
| **文档库（Vault）** | Markdown 文档、各目录 `AGENTS.md`、`system/home` 等 | 服务器为主，设备有离线副本 | 设备副本：`~/AnywhereAI/Vault`；服务器：`/data/vault` | 是，首次启动可选；之后可搬迁 | 服务器每日备份；设备副本是缓存 |
| 数据目录 | 设备节点数据、本机 DSH/ds-bot 的 `DSH_HOME`、会话与时间线缓存 | 设备 | `~/.anywhereai`（隐藏目录） | 是（同上） | 不同步 |
| **设备公共技能目录** | 面向本机全部 Agent（总管、DSH、Claude Code、Codex 等）的纯 Markdown 技能文件（`<name>/SKILL.md`），不打包进代码 | 设备 | `~/.anywhereai/skills`（`$AA_HOME/skills`） | 环境变量 `AA_SKILLS_DIR` | 非破坏性补齐默认技能，保留本地修改 |
| Agent 工作区 | Bot 与 CLI Agent 的工作目录 | 设备 | `~/AnywhereAI Workspace` | 是；每个会话还可选自己的 cwd | 用户自管 |
| 服务器数据 | Postgres、附件、密钥库、备份 | 服务器 | Docker volume：`/data/{pg,files,keys,backup}` | 是，compose 里改挂载点 | 每日 pg_dump + Vault 镜像 |

关键区分：**文档库的事实来源在服务器**（v1.3 §4），设备上是离线副本。所以「用户把数据存到哪」对设备是副本位置，对服务器是 volume 位置；两者独立设置。

## 2. 解析顺序（谁说了算）

设备端，从高到低：
1. 命令行参数（`--data-dir`、`--vault-dir`）——便携版/测试用；
2. 环境变量：`AA_HOME`（数据目录）、`AA_VAULT`（文档库副本）、`AA_WORKSPACE`（工作区）、`AA_SHELL_DATA`（应用状态）；
3. `userData/locations.json`（用户在首次启动或设置里选的）；
4. 默认值（上表）。

服务器端：`compose.yaml` 的 volume 与 `.env`（`AA_DATA_DIR`），安装向导可写入。

**不允许的位置**（校验后拒绝并说明原因，沿用 DS-Bot `moveProblem` 的思路）：磁盘根、与旧位置/工作区/他方数据互相嵌套、程序安装目录内、非空且不是本应用的目录；另外**不得指向用户自己的 `~/.dsh`、`~/.claude`、`~/.codex`**（它们属于别的软件）。

## 3. 首次启动

沿用 DS-Bot 的流程：
1. 没有 `locations.json` 且没有环境变量 → 显示选位置页：说明「数据放在哪、占多大、可以改」，默认值一键继续，也可「选择文件夹」。
2. 检查剩余磁盘空间并记录 `freeAtStart`（之后用于提示空间不足）。
3. 写入 `locations.json`（先写临时文件再改名，避免半写）。
4. 已有文档库副本的位置则直接用，不覆盖；检测到旧版（如 v0.2 的 `data/AnywhereAI-Vault`）时**提供导入**，不自动搬。
5. 这一步与引导里的「选预设包」合并为同一个首次启动流程（已有 `Onboarding.tsx` 的预设包选择）。

## 4. 搬迁（设置里改位置）

沿用 DS-Bot `move-data.mjs` 的做法：
- 先在新位置旁边的临时目录里完整复制，**复制完整后才改成正式名字**；中途失败不会留下像数据的残留。
- 旧目录原样保留，由用户确认后自行删除（不自动删）。
- 复制前先校验（§2 的不允许位置），并确认磁盘空间。
- 搬迁期间暂停设备节点与同步，完成后重启并更新 `locations.json`。
- 文档库副本搬迁只动设备副本，不影响服务器。

## 5. 对前端与代码的约束（开发期就遵守）

- 代码、预设包、示例里**不写死任何绝对路径或用户名**；路径一律来自 `locations.json`/环境变量/默认值函数。
- 设置里新增「存储位置」一节：显示当前三个位置与占用、「更改位置」（走搬迁流程）、「在 Finder/资源管理器中显示」。当前的前端是演示数据，这一节先做界面与校验逻辑，真正的文件操作由桌面壳的主进程（IPC）执行。
- 桌面壳需要的新 IPC：`aa.storage.get/validate/move/reveal`，仅主窗口来源可调用（仿 DS-Bot 的 `assertWindow`）。
- Web/PWA 与手机：没有本地文件系统位置概念，文档库副本在浏览器存储/应用沙盒内；设置里只显示占用与「清除缓存」。
- 服务器的安装向导（首次打开 `https://app.<域名>/setup`）写入数据目录并检查权限。

## 6. 与现有文档的衔接

- 文档库「真实文件」约定（`custom-modules.md` §3）：设备上用户在 Finder/终端新建的目录要能被看到，所以文档库副本必须是**普通目录加 Markdown 文件**，路径可由用户选择；扫描器监听的就是 `AA_VAULT`/`locations.json` 里的位置。
- 桌面壳 spike（`desktop-shell-eval.md` §7）使用隔离目录，同时验证「`DSH_HOME` 可指向我们自己的数据目录」，这是 §1 数据目录那一行的前提。
- v0.2 现有数据 `data/AnywhereAI-Vault`、`data/anywhereai.db` 通过导入器进入新位置，不原地使用。

## 7. 未核实 / 待定

- DS-Bot 的磁盘空间检查、`copy-tree`、跨盘符与符号链接处理未读全；Windows 路径（盘符、长路径）与 macOS 沙盒/权限提示未验证。
- 默认位置是否放在「文稿」下（便于 iCloud/网盘同步）还是隐藏目录：两种都有人要，倾向 Vault 默认放用户可见的 `~/AnywhereAI`，数据目录放隐藏目录；待你定。
- 服务器与设备副本之间冲突、同步盘（Dropbox/iCloud）同时指向同一 Vault 的风险（`custom-modules.md` 已列为未决）。
- 便携模式（所有数据在程序目录旁）是否支持：暂不做，留环境变量入口。
