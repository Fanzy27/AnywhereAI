# Version Visibility & Server Auto-Upgrade — Batch 0 Follow-Up Integration Plan

> **状态：等待 Batch 0（四条安全门禁）合入后按本方案合入。**
>
> 本轮「应用内更新 + 桌面端触发服务端升级」已将全部零冲突能力落地在独立文件与未受影响的模块中（`desktop/src/updater.cjs`、`desktop/src/server-updater.cjs`、`ops/upgrade-server.sh`、`ops/build-update-manifest.mjs`、`web/src/features/update/*` 等），**未改动** Batch 0 正在修改的 `server/core/src/http/server.ts`、`desktop/src/setup.cjs` 与 `ops/install-server.sh`。
>
> 桌面端触发服务端升级（SSH 探查版本 → 自动备份数据库 → 下载校验 → 切换并迁移 → 失败自动回退数据库与旧版本）**当前已可直接运行**。下列 3 项小型增量补丁仅用于补齐「纯 HTTP/多设备免 SSH 版本可见性」与 `anywhereai-ctl` 快捷别名，请在 Batch 0 合入主分支后依次合入。

---

## 1. Core HTTP 版本透出与多设备客户端版本可见性（`server/core/src/http/server.ts`）

### 1.1 现状
- 设备配对（`POST /api/v1/pair`、`POST /api/v1/join`）已将客户端上报的版本号持久化在 `devices.info`（`info.app.version` 与 `info.client.version`）。
- 前端 `web/src/pages/settings/DevicesLive.tsx` 与 `web/src/lib/api/mappers.ts` **已前向兼容**：只要 `GET /api/v1/devices` 返回 `appVersion` 字段，即自动为每台设备展示 `vX.Y.Z` 版本标签并在落后于最新发布版时标出「可更新至 vX.Y.Z」。

### 1.2 待合入最小补丁

1. 在 `server/core/src/http/server.ts` 顶部读取 Core 包版本（启动时同步读取一次 `package.json`，零 I/O 热路径开销）：
   ```ts
   import { readFileSync } from 'node:fs'
   import { join } from 'node:path'
   import { fileURLToPath } from 'node:url'

   const CORE_VERSION: string = (() => {
     try {
       const pkg = JSON.parse(
         readFileSync(join(fileURLToPath(new URL('../../package.json', import.meta.url))), 'utf8'),
       ) as { version?: string }
       return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
     } catch {
       return '0.0.0'
     }
   })()
   ```
2. 扩展 `GET /healthz`、`GET /api/v1/healthz` 及新增只读鉴权接口 `GET /api/v1/server/version`：
   ```ts
   app.get('/healthz', async () => ({ ok: true, version: CORE_VERSION }))
   app.get('/api/v1/healthz', async () => ({ ok: true, version: CORE_VERSION }))
   app.get('/api/v1/server/version', async (req) => {
     await clientAuth(req)
     const mig = await hub.db.query<{ count: string; latest: string | null }>(
       `SELECT COUNT(*)::text AS count, MAX(name) AS latest FROM schema_migrations`,
     )
     return {
       version: CORE_VERSION,
       platform: process.platform,
       arch: process.arch,
       migrationCount: Number(mig.rows[0]?.count ?? 0),
       latestMigration: mig.rows[0]?.latest ?? null,
     }
   })
   ```
   > 安全说明：`/healthz` 仅追加只读语义化版本号，不暴露路径/环境变量/内部拓扑；`GET /api/v1/server/version` 复用 `clientAuth(req)` 鉴权，不放宽任何 Batch 0 访问门禁。
3. 在 `GET /api/v1/devices`（约第 353–387 行）中将 `d.info` 已有版本号透出为 `appVersion`：
   ```ts
   // 类型补充：
   info: { client?: { kind?: string; version?: string }; app?: { name?: string; version?: string }; internal?: boolean } | null;

   // 映射补充：
   const rawVer =
     (typeof d.info?.app?.version === 'string' && d.info.app.version.trim()) ||
     (typeof d.info?.client?.version === 'string' && d.info.client.version.trim()) ||
     undefined
   const appVersion = rawVer && rawVer !== '0' ? rawVer : undefined
   // 返回对象追加：
   ...(appVersion ? { appVersion } : {}),
   ```

---

## 2. 服务端 `anywhereai-ctl` 集成 `upgrade` 子命令（`ops/install-server.sh`）

Batch 0 合入 `ops/install-server.sh` 后，可做两处极小补充（每处 < 5 行）：
1. 在 `ops/build-server-bundle.mjs` 的 `ops` 复制列表中加入 `upgrade-server.sh`（已在 Release 资产独立发布，并已随桌面端 `extraResources` 内置打包）。
2. 在 `ops/install-server.sh` 生成 `$ROOT/bin/anywhereai-ctl` 的 `case "$ACTION"` 中新增：
   ```bash
   upgrade)
     shift
     exec bash "$ROOT/current/ops/upgrade-server.sh" "$@"
     ;;
   ```
   从而在服务器本机命令行也支持 `sudo /opt/anywhereai/bin/anywhereai-ctl upgrade`，与桌面端触发升级共用同一套「先备份 + 原子切换 + 失败自动回退数据库」脚本。

---

## 3. 安全边界对齐核对（Batch 0 兼容）

- `ops/upgrade-server.sh` 切换新版本时遵循 Batch 0 目录与权限规范：
  - 新版本目录设为 `root:root`、`a+rX,go-w`；
  - 升级前备份目录 `/var/lib/anywhereai/backups/upgrade-*` 严格 `0700`，备份内 `.env` 与数据库快照严格 `0600`；
  - **绝不修改** `/etc/anywhereai/*.env`、`device-token.json` 或 `/var/lib/anywhereai/vault` 属主与权限；
  - 所有诊断日志经过 `scrub_secrets` 脱敏，过滤 `AA_ADMIN_TOKEN`、`ANYWHERE_AGENT_TOKEN`、`AA_PAIR_CODE`、`DATABASE_URL` 及 `Bearer` 令牌。
