# AnywhereAI 开发、真实数据联调与发布工作流指南

> **目标**：让开发者在日常迭代时，既能**使用真实用户数据（文档库、历史会话、待办、日程、设备状态）验证开发版代码**，又能通过标准软件工程的**环境隔离、副作用熔断、分层门禁与可回滚机制**，确保生产环境与个人真实数据零损坏、零重复推送。

---

## 1. 总体生命周期与分支策略

采用业界标准的 **主干可发布（Trunk-Based）+ 分级环境验证（L0 → L1 → L2 → L3）** 模型：

```mermaid
flowchart LR
    F["feat/* 或 fix/* 分支开发"] --> L0["L0 自动化单测与洁净沙盒"]
    L0 --> L1["L1 开发版代码 + 真实数据隔离快照"]
    L1 --> PR["合入 main（过全套门禁 + 更新 AGENTS.md）"]
    PR --> L2["L2 个人金丝雀 Dogfooding（实机/侧挂开发壳）"]
    L2 --> L3["L3 打 Tag 发布 vX.Y.Z（签名出包 + SHA256SUMS）"]
```

### 分支与版本约定
- `main`：**始终保持可构建、可测试、可发布**。严禁未过自动化测试或带入个人/内网硬编码信息的提交进入 `main`。
- `feat/<topic>` / `fix/<topic>`：短生命周期功能或修复分支，合入前完成 L0 + L1 验证。
- `vX.Y.Z`（Tag + GitHub Release）：所有模块（`packages/*`、`server/core`、`node`、`web`、`desktop`、`mobile`）统一保持同步版本号，不保留孤立旧版本号。

---

## 2. 四级测试环境矩阵（何时能用真实用户数据）

| 级别 | 名称 | 代码来源 | 数据来源 | 允许改 DB Schema / 破坏性操作？ | 典型适用场景 |
|---|---|---|---|---|---|
| **L0** | 洁净沙盒（Clean Sandbox） | 本地工作区 | 临时目录 / 演示数据（退出销毁） | ✅ 任意 | 单元测试、集成测试、冷启动引导、CI 门禁 |
| **L1** | **开发版 + 真实数据快照（推荐主力）** | 本地工作区（含 Vite HMR / 未发布 Core） | **生产数据的独立克隆快照**（本机或 Staging 目录） | ✅ 放心测（损坏删快照重克隆） | 新功能联调、DB 迁移（`migrations/00XX_*.sql`）、文档写入/移动、真实会话量级性能与渲染排查 |
| **L2** | **金丝雀实测（Dogfooding）** | 本地开发版客户端（Web/Desktop/Mobile） | 个人线上服务器（**只读/常规 UI 交互**，单独设备身份） | ❌ 严禁跑未合入的 DB 迁移 | 纯前端 UI/交互验收、手机真机体验、发版前 24h 灰度自用 |
| **L3** | 正式生产（Production） | GitHub Release 签名包 + `install-server.sh` | 线上 `/var/lib/anywhereai/data` | ❌ 仅通过已验证 Release 升级 | 正式用户与日常 7×24 运行 |

### 三条铁律（Data Safety Rules）
1. **绝不在唯一线上库直接跑未合入的数据库迁移**：PostgreSQL 迁移（`server/core/migrations/*.sql`）默认单向前进；任何改表结构、改文档管线或改同步游标的分支，**必须先在 L1 真实数据快照上跑通**。
2. **绝不让两个进程同时打开同一份内嵌 Postgres 目录**：`embedded-postgres` 通过 `pg/data/postmaster.pid` 独占数据目录；热拷贝运行中的 `pg/data` 或双进程共指同一目录会导致启动失败或页损坏。
3. **开发快照必须静音外部副作用**：在 L1 快照上启动开发版 `core` 时，**务必关闭外部连接器与自动抽取**（`AA_CONNECTORS_AUTOSTART=false`、`AA_EXTRACT_ENABLED=false`），避免与生产服形成「双脑」，导致外部日历/Webhook 重复拉取或手机收到重复推送。

---

## 3. 实战指南：用真实用户数据跑开发版代码的 4 种场景

AnywhereAI 在设计上已原生支持完整的路径与实例隔离（参见 `desktop/src/main.cjs`、`node/src/locations/resolve.ts`、`server/core/src/config.ts`、`web/vite.config.ts`），无需修改任何业务代码即可切换环境。

### 场景 A：纯前端 Web UI 迭代（最快，秒级 HMR + 真实数据）

**适用**：修改 `web/` 下的页面、样式、交互、国际化、移动端适配，**不改**后端 API / DB Schema。

1. 在服务器上随时签发一个临时连接码或专用开发客户端令牌（绝不暴露 `AA_ADMIN_TOKEN`）：
   ```bash
   # 登录你的个人服务器执行：
   sudo anywhereai-code mobile --label "web-dev-browser"
   # 或签发长期客户端令牌（用于地址+令牌方式）：
   sudo anywhereai-code token --label "web-dev-browser"
   ```
2. 启动 Vite 开发服务器，并按需开启同源代理（绕过跨域，浏览器直接访问 `http://127.0.0.1:5180`）：
   ```bash
   cd web
   # 指向你的线上或本地测试中枢（自动代理 /api 与 /healthz）
   AA_HUB_PROXY=https://<your-server> npm run dev
   ```
3. 在浏览器打开 `http://127.0.0.1:5180`，进入「设置 › 服务器」填入连接码或地址+令牌即可用真实文档与会话热更新调试。
4. 调试结束后，在「设置 › 设备」中一键吊销 `web-dev-browser` 即可无痕清理。

---

### 场景 B：桌面壳开发（Electron + 桌宠 + 托盘 + IPC + 本机 Agent），与正式版并行运行

**适用**：修改 `desktop/`、`node/` 或需要验证 Electron 原生能力（桌宠、托盘弹窗、全局快捷键、本地语音、本机 Claude Code / Codex 接入、首次配置引导）。

利用 `desktop/src/main.cjs` 内置的多实例与路径隔离变量，**可以同时开着正式安装的 `/Applications/AnywhereAI.app` 正常办公，另起一个完全隔离的开发版窗口**：

- `AA_SHELL_DATA`：覆盖 Electron `userData`（窗口状态、密钥文件 `setup-secrets.bin`、`locations.json`、浏览器缓存）
- `AA_ALLOW_MULTI_INSTANCE=1`：配合 `AA_SHELL_DATA` 跳过单实例锁，允许与正式版并行运行
- `AA_HOME` / `AA_VAULT` / `AA_WORKSPACE`：独立隔离设备节点数据、离线文档副本与工作区，绝不污染 `~/AnywhereAI` 或 `~/.anywhereai`

**操作步骤**：
```bash
# 终端 1：启动 Web 热更新服务（端口 5180）
cd web
npm run dev

# 终端 2：编译共享包与 node（如有改动）
npm run build

# 终端 3：以完全隔离的开发配置目录启动开发版 Electron（--dev 自动加载 http://127.0.0.1:5180/）
DEV_ROOT="/tmp/anywhereai-dev-desktop"
mkdir -p "$DEV_ROOT"/{shell,home,vault,workspace}
AA_ALLOW_MULTI_INSTANCE=1 \
AA_SHELL_DATA="$DEV_ROOT/shell" \
AA_HOME="$DEV_ROOT/home" \
AA_VAULT="$DEV_ROOT/vault" \
AA_WORKSPACE="$DEV_ROOT/workspace" \
npm --prefix desktop run dev
```

> **macOS 钥匙串（`safeStorage`）注意事项**：
> 正式签名的 `/Applications/AnywhereAI.app` 与本地未签名的 `electron .` 使用不同的 macOS Keychain 服务条目，**不要直接把正式版的 `setup-secrets.bin` 拷进 `$DEV_ROOT/shell`**（会因密钥不匹配解密失败）。请在开发版窗口里直接粘贴从目标中枢新签发的连接码（`sudo anywhereai-code desktop --label "mac-dev"`），测完可在「设置 › 设备」吊销该测试设备。
>
> 如需验证 **冷启动 / 首次配置流程**，只需先 `rm -rf "$DEV_ROOT/shell"` 再重跑上面命令即可回到零配置状态，完全不影响正式版。

---

### 场景 C：服务端 `server/core` + 数据库迁移 + 真实用户数据全量克隆测试（标准 L1 Staging）

**适用**：修改 `server/core/`、`packages/docs/`、`packages/protocol/`、`agents/`、数据库 `migrations/`，需要在**真实文档库规模与真实会话历史**上安全试跑。

#### 第 1 步：制作一份干净的真实数据快照（绝不直接挂载生产目录）

- **情况 1：克隆本机「本地版」数据**
  先完全退出正在运行的桌面端（确保内嵌 PG 已刷盘并删除 `postmaster.pid`），再完整复制：
  ```bash
  SNAP="/tmp/anywhereai-l1-snapshot"
  rm -rf "$SNAP" && mkdir -p "$SNAP"
  # 默认路径参见 docs/backend/data-locations.md（如你自定义过位置，替换为实际目录）
  cp -a ~/.anywhereai/core "$SNAP/data"
  cp -a ~/AnywhereAI/Vault "$SNAP/vault"
  ```

- **情况 2：克隆远程 Linux 服务器数据到本机（或 Staging 机）**
  在服务器短暂停服做一致性快照（几秒即可恢复，避免热拷损坏 PG 页），或使用 `pg_dump`：
  ```bash
  # 在服务器上短暂停止 core（systemd 或容器 supervisor 二选一）：
  sudo systemctl stop anywhereai-core
  # （容器环境用：sudo /opt/anywhereai/bin/anywhereai-ctl stop core）

  # 打包带走 data（含 pg/data、pg/password、attachments、keys）与 vault：
  sudo tar -czf /tmp/aa-snapshot.tar.gz -C /var/lib/anywhereai data

  # 立刻恢复线上服务：
  sudo systemctl start anywhereai-core
  ```
  下载到本地并解压至 `$SNAP/` 后删除服务器上的 `/tmp/aa-snapshot.tar.gz`。

#### 第 2 步：用开发版 `server/core` 启动隔离快照中枢（端口 `18787`，静音外部副作用）

> **重要避坑**：**切勿**用 `npm --prefix server/core run dev` 指向真实数据快照！因为 `server/core/src/dev.ts` 会以临时模式启动 PG（且未设 `AA_DEV_KEEP=1` 时退出会 `rm -rf AA_DATA_DIR`）。请始终编译后运行 `server/core/dist/main.js`（原生以持久化 `keep: true` 模式打开 `pg/data` + `pg/password`，绝不删目录）。

```bash
# 1. 编译开发版共享包与 core
npm run build

# 2. 在独立端口 18787 启动开发版 core（仅监听本机，禁用外部连接器与自动抽取以防重复副作用）
SNAP="/tmp/anywhereai-l1-snapshot"
DEV_ADMIN_TOKEN="aa-admin-dev-snapshot-local-only-0123456789"

AA_HOST=127.0.0.1 \
AA_PORT=18787 \
AA_DATA_DIR="$SNAP/data" \
AA_VAULT="$SNAP/vault" \
AA_ADMIN_TOKEN="$DEV_ADMIN_TOKEN" \
AA_LOG_LEVEL=debug \
AA_CONNECTORS_AUTOSTART=false \
AA_EXTRACT_ENABLED=false \
node server/core/dist/main.js
```

启动后会自动在快照库上执行你的新 `migrations/00XX_*.sql`（生产库毫发无损）。

#### 第 3 步：给开发版桌面端 / 浏览器签发快照中枢的连接码

```bash
curl -fsS -X POST http://127.0.0.1:18787/api/v1/pairing \
  -H "authorization: Bearer $DEV_ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"role":"device","scope":"full","ttlSeconds":3600,"label":"dev-l1"}'
```

把返回的 `http://127.0.0.1:18787|<pairingCode>` 粘贴进**场景 B** 启动的隔离开发版桌面端（或直接用 `AA_HUB_PROXY=http://127.0.0.1:18787 npm --prefix web run dev` 浏览器联调），即可在 100% 真实用户数据量级下反复测试开发版代码；测坏了直接 `rm -rf "$SNAP"` 重新拷贝一份快照即可。

---

### 场景 D：手机端（iOS / Android Capacitor）开发版联调

**适用**：修改 `web/` 移动端 UI、`mobile/` Capacitor 插件、推送或扫码配对流程。

1. **快速响应式调试（无需每次编原生）**：按场景 A 启动 Vite，Chrome DevTools 切换 `390×844` 移动设备模拟即可完成 90% 的布局与交互验证。
2. **真机 / 模拟器原生验证**：
   ```bash
   # 构建最新开发版 web 并同步到 Capacitor 原生工程
   cd mobile
   npm run sync
   # 按需拉起 Xcode（iOS 模拟器/真机）或 Android Studio（模拟器/真机）
   npm run ios
   # 或：npm run android
   ```
3. 配对方式：
   - 测 L1 本地快照中枢（同局域网）：启动核心时设 `AA_HOST=0.0.0.0`（或通过局域网测试地址），注意 iOS/Android 生产安全策略要求远程 HTTPS，真机端测 L2 建议连你的个人测试域名/IP HTTPS 服务器，并在测试完从「设置 › 设备」移除测试机记录。

---

## 4. 标准开发上线门禁清单（Release Gate Checklist）

每次合并到 `main` 或准备发布新版本前，按自底向上顺序执行对应测试金字塔：

### 4.1 自动化检查（按改动范围必跑）

```bash
# 1. 共享协议、文档包、核心服务与设备节点（TypeScript 类型 + 构建 + 单测）
npm run typecheck
npm run build
npm test

# 2. 总管桥接插件（如改动 agents/）
(cd agents && npm run build && npm test)

# 3. 前端 Web（国际化对称性 + 预设包校验 + 单测 + 生产构建）
(cd web && npm run check:i18n && npm run check:presets && npm test && npm run build)

# 4. 桌面壳 Electron IPC / 安装器 / 桌宠 / 托盘单测
(cd desktop && npm test)

# 5. 一键安装脚本语法与干跑（如改动 ops/install-server.sh）
bash -n ops/install-server.sh
bash ops/install-server.sh --dry-run --print-json
```

### 4.2 安全与隐私自检（每次提交必做）

```bash
# 检查待提交 diff 中不含个人路径、公司内网域名、私钥或硬编码令牌
git diff --cached | grep -inE "BEGIN (OPENSSH|RSA|EC) PRIVATE KEY|aa-admin-[A-Za-z0-9]{12}|sk-[A-Za-z0-9]{20}" || echo "SECRET_SCAN_CLEAN"
```

- 确认**没有**暂存任何 `.p12` / `.p8` / `.keystore` / `.env` / 个人测试日志或截图里的敏感信息。
- 确认已按仓库规范更新 [`AGENTS.md`](../AGENTS.md) 的 §1 状态行、§3 进度看板与 §4 最近变更（预提交钩子 `scripts/check-handoff.mjs` 会自动校验）。

### 4.3 发布与回滚流程（L2 → L3）

1. **版本对齐**：确认根 `package.json`、`web/package.json`、`desktop/package.json`、`mobile/package.json`、`mobile/android/app/build.gradle`、`mobile/ios/App/App.xcodeproj/project.pbxproj` 版本号一致。
2. **本地实机冒烟（L2）**：
   - 如需本地验证完整签名/打包后的桌面端，运行 `npm --prefix desktop run dist:mac:unsigned`（或带证书 `dist:mac`）安装到测试路径验证冷启动、连真实服、托盘与桌宠；
   - 验证服务端升级路径：`ops/install-server.sh` 是幂等升级脚本，升级 `/opt/anywhereai/releases/<stamp>` 并原子切换 `/opt/anywhereai/current` 软链，**保留 `/var/lib/anywhereai/data` 不动**。
3. **发布上线（L3）**：
   - 推送已验证的 `main` 并打 Tag（或通过发布脚本上传对应平台产物 + `install-server.sh` + `SHA256SUMS.txt` 至 GitHub Release）。
4. **应急回滚（Rollback）**：
   - **服务端秒级回滚**：保留的历史版本都在 `/opt/anywhereai/releases/` 下；若新版本异常（且无破坏性 schema 变更），将 `/opt/anywhereai/current` 软链切回上一个 `<stamp>` 目录并重启服务（`systemctl restart anywhereai-core anywhereai-chief` 或 `/opt/anywhereai/bin/anywhereai-ctl restart`）；若涉及 DB 迁移回滚，恢复升级前制作的 `/var/lib/anywhereai/data` 快照。
   - **客户端回滚**：桌面端直接重装上一版本 DMG/安装包（`locations.json` 与 Vault 兼容）；手机端回退上一版 TestFlight Build / APK。

---

## 5. 常用开发环境变量速查表

| 变量 | 作用组件 | 用途与说明 |
|---|---|---|
| `AA_SHELL_DATA` | `desktop` | 隔离 Electron `userData` 目录（窗口状态、密钥、缓存、`locations.json`） |
| `AA_ALLOW_MULTI_INSTANCE=1` | `desktop` | 配合 `AA_SHELL_DATA` 允许开发壳与正式版 App 同时运行 |
| `AA_DEV_URL` | `desktop` | `electron . --dev` 加载的前端地址（默认 `http://127.0.0.1:5180/`） |
| `AA_HOME` / `AA_VAULT` / `AA_WORKSPACE` | `desktop` / `node` | 独立覆盖设备节点数据、本地文档库副本与工作区路径 |
| `AA_HUB_PROXY` | `web` (Vite) | 开发期将 `/api` 和 `/healthz` 同源反向代理到指定中枢地址 |
| `AA_DATA_DIR` / `AA_VAULT` | `server/core` | 服务端持久化数据目录（含 `pg/`、`attachments/`、`keys/`）与文档库 |
| `AA_HOST` / `AA_PORT` | `server/core` | 监听地址与端口（开发快照推荐 `127.0.0.1` + `18787`） |
| `AA_CONNECTORS_AUTOSTART=false` | `server/core` | 快照联调时禁止自动启动云端信息源拉取，避免与生产重复同步 |
| `AA_EXTRACT_ENABLED=false` | `server/core` | 快照联调时暂停后台信息抽取 worker，避免重复产生候选项与推送 |
| `AA_DEV_KEEP=1` | `server/core` (`src/dev.ts`) | 仅在使用临时 `npm run dev` 时防止退出自动删除目录（测真实快照请用 `dist/main.js`） |
