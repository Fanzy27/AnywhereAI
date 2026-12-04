# 全栈韧性、并发与性能已知边界及跨组演进清单

> **目标**：集中沉淀 `qa/resilience-perf` 四线专项（弱网断连与崩溃自愈、Vault 高并发与规模性能、运行时并发与长稳防泄漏、前端超长会话与并发子智能体）中**已定位但需跨组/架构演进的瓶颈**、**非本次专项归属的既有测试/类型缺陷**，以及**受本机环境限制未覆盖的验证项**，供跨组排期与 L1/L2/Linux/真机补测直接认领。
>
> **相关文档**：[开发、真实数据联调与发布工作流指南](DEV_TESTING_WORKFLOW.md) · [后端架构说明](backend/architecture.md) · [仓库交接看板（AGENTS.md §8）](../AGENTS.md)

---

## 1. 背景与范围

本清单对应 `qa/resilience-perf` 分支基线提交 `6e04ace` 完成的四线专项压测与根因治理（Core / Node / Web / Desktop 共修复 50+ 项真实并发竞态、数据一致性、句柄/内存泄漏与规模瓶颈，并沉淀 10 套混沌/浸泡/性能测试与真实无头 Chromium E2E）。

按 [L0–L3 测试安全规范](DEV_TESTING_WORKFLOW.md)，本轮压测均在完全隔离的临时目录与本地端口中运行，并强制设置 `AA_CONNECTORS_AUTOSTART=false` 与 `AA_EXTRACT_ENABLED=false` 以避免触碰真实外部服务与个人生产数据。因此本文明确区分以下三类尚未在本次专项内关闭的事项：

1. **§2.1–§2.9 架构/跨组瓶颈**：在压测中已量化或复现，但修复涉及协议演进、多模块契约变更或存储模型重构，不适合在单线修复中擅改既定架构。
2. **§2.10 既有测试与类型缺陷**：在全仓回归中观测到、但早于本次专项即存在的非归属模块缺陷，需由对应模块独立补齐。
3. **§3 本机环境受限未验证项**：受限于单机 macOS、无外部 `pgvector` 服务、无真机与公网多跳拓扑以及 L0 外部副作用红线，留待对应环境就绪后专项补测。

---

## 2. 发现但需跨组修复 / 架构演进的问题

### 总览索引

| 编号 | 问题摘要 | 主要涉及模块 | 建议归属组 | 优先级 |
|---|---|---|---|---|
| §2.1 | Core 文档库全局单写锁 `pg_advisory_xact_lock(727003)` | `server/core`、`packages/protocol`、`web` | Core + Protocol + Web | P1 |
| §2.2 | Vault 状态全量持久化与大规模冷启动 IO | `server/core/src/docs/vault.ts` | Core（文档与 Vault） | P2 |
| §2.3 | 无 `nodejieba`/`pg_trgm` 时 CJK 子串回退全表扫描 | `server/core/src/docs/query.ts`、部署镜像 | Core + Ops | P2 |
| §2.4 | 中枢单进程内存态连接表、扇出、票据与限流 | `server/core/src/{hub,http,auth,util}` | Core（多副本架构） | P2（单实例阶段可接受） |
| §2.5 | `LeaseStore` 每次 `acquire`/`release` 同步 `fsyncSync` | `node/src/{leases,fsutil}.ts` | Node 运行时 | P2 |
| §2.6 | 桌面端 `setup.cjs` `status()` 同步外部 CLI 扫描阻塞 | `desktop/src/setup.cjs`、`web/src/pages/settings` | Desktop + Web | P1 |
| §2.7 | 前端实时事件数组 O(N) 浅拷贝与无事件数/字节预算淘汰 | `web/src/features/live/sessionStore.ts`、`web/src/lib/api/timeline.ts` | Web（实时会话与状态） | P2 |
| §2.8 | 前端文档资产缓存边界（演示态无上限、键含 `fromDoc`、在途回填） | `web/src/lib/api/docAssets.ts` | Web（文档系统） | P2 |
| §2.9 | 前端虚拟化切入条件受 `stick.current` 约束 | `web/src/features/orca-chat/OrcaTranscript.tsx` | Web（Orca 对话引擎） | P3 |
| §2.10 | 既有跨模块测试与 TypeScript 问题（Node 5 条 TS 错 + Core 3 处时序竞态单测） | `node/test/*`、`server/core/test/*` | Node + Core（对应业务 owner） | P1 |

---

### 2.1 Core 文档库全局单写锁 `pg_advisory_xact_lock(727003)`

- **所属模块与代码位置**：
  - `server/core/src/docs/commit.ts`（`pg_advisory_xact_lock(727003)`）
  - `server/core/src/docs/move.ts`（`pg_advisory_xact_lock(727003)`）
  - `server/core/src/docs/revert.ts`（`pg_advisory_xact_lock(727003)`）
  - `server/core/src/docs/memory.ts`（`MemoryAtlasMaintainer` 默认 `debounceMs = 300`，调用 `syncMemoryAtlas()` → `loadStructure(deps.db, { limit: 600 })`）
- **现象与实测量化数据 / 阈值**：
  - 1,500 篇文档压测下，所有文档写入/移动/撤销均串行排队于同一把事务级咨询锁。
  - 当高频多文档并发写入与 `MemoryAtlasMaintainer` 300 ms 防抖后的全库结构汇总（`loadStructure(..., { limit: 600 })`）及 `memory.md` 提交重叠时，并发写请求出现约 **~200 ms** 尾延迟尖峰，限制单库多文档写入并发度。
- **根因**：
  - 为确保全库 `document_revisions` 的自增序号与文档 SSE 增量游标在提交顺序上严格线性单调（避免并发事务后提交者拥有更小版本号而被下游客户端跳过），现有设计有意保留整库单写锁。
  - 同时 `MemoryAtlasMaintainer` 每次刷新仍通过普通 `commit()` 写入 `memory.md`，与业务文档写争抢同一把锁。
- **建议跨组归属与修复方向**：
  - **归属**：Core（文档管线）+ Protocol + Web/Node（文档同步客户端）。
  - **方向**：
    1. 短期缓解：降低 `MemoryAtlasMaintainer` 写冲突频率（如延长防抖窗口、在读路径缓存增量目录摘要或将图谱更新与业务提交解耦）。
    2. 长期架构：将全库单写锁降级为「按路径集合排序加行锁 / 分区锁」，并配合协议与客户端将全库增量游标升级为基于 Postgres `pg_snapshot` / `(txid, rev)` 或提交后序列化水位表（outbox watermark）的增量同步协议。
- **验收标准**：
  - 16 路并发写不同文档（且 `MemoryAtlasMaintainer` 开启）时，写 P95 < 30 ms、P99 < 80 ms；
  - 并发提交下文档 SSE 与 `GET /api/v1/docs` 增量同步 0 漏事件、0 乱序回退，且 `chaos-vault-concurrency-scale.test.ts` 全通。

---

### 2.2 Vault 状态全量持久化与大规模冷启动 IO

- **所属模块与代码位置**：
  - `server/core/src/docs/vault.ts`（`MarkdownVault.persist()`、`MarkdownVault.atomic()`、`.anywhereai-vault-state.json` 与 `.anywhereai-vault-errors.json`）
- **现象与实测量化数据 / 阈值**：
  - 本轮修复后，`persist()` 已按 `stateDirty` 门控（空闲扫描 0 写盘，空闲扫描 P50 提速 108×），热启动大幅提速 35.3×。
  - 但在 **1,500 篇文档**规模下：每次脏提交仍会整文件 `JSON.stringify` 并原子写回 `.anywhereai-vault-state.json`（约 **~250 KB**）；首次**冷启动约 ~3.85 s**，主要耗时落在 APFS 上 1,500 次原子临时文件落盘（`writeFile + chmod + rename + lstat`）。
  - 预计文档数超过 **~10,000 篇**时，单次脏提交状态序列化与冷启动全量镜像写盘将成为显著瓶颈。
- **根因**：
  - `this.accepted` 与 `this.issues` 状态以单一 JSON 文件整包覆盖持久化，缺少按路径增量落盘或写合并防抖；冷启动镜像逐文件执行独立临时文件创建与重命名。
- **建议跨组归属与修复方向**：
  - **归属**：Core（文档与 Vault 子系统）。
  - **方向**：
    1. 将 `.anywhereai-vault-state.json` 演进为轻量 SQLite 状态库或「追加写日志（WAL/JSONL）+ 周期快照压缩」，并在高写入频次下对 `persist()` 增加可控防抖与停机刷盘；
    2. 冷启动支持目录按需增量同步或并行分批落盘指标监控，避免启动阶段阻塞就绪检查。
- **验收标准**：
  - 10,000 篇文档规模下，单文档提交触发的 Vault 状态持久化耗时 P95 < 10 ms（不再随总文档数线性放大）；
  - 模拟崩溃重启后 `.anywhereai-vault-state` 恢复一致性 100% 通过 `vault.test.ts`、`vault-race.test.ts` 与 `chaos-vault-concurrency-scale.test.ts`。

---

### 2.3 无 `nodejieba` / `pg_trgm` 时的 CJK 子串回退扫描

- **所属模块与代码位置**：
  - `server/core/src/docs/query.ts`（`lexicalSearch()` 中的 `body ILIKE $1 OR path ILIKE $1` 分支）
  - 服务端运行镜像与分词构建（`ops/build-server-bundle.mjs`、`server/core/src/docs/tokenize.ts`）
- **现象与实测量化数据 / 阈值**：
  - 当运行环境缺少 `nodejieba` 原生模块（`tokenize` 降级为 `{ engine: 'none' }`）且数据库未安装 `pg_trgm` 索引时，中文搜索在 `'simple'` FTS 无命中后回退至 `ILIKE '%...%'`（并返回 `mode: 'substring'`）。
  - 在 **1,500 篇（约 922 KB / `921,794` 字节）** 数据集下，回退查询实测约 **~0.76 ms**；但在 **> 10,000 篇**或长文档占比较高时，前导通配符 `ILIKE` 无法走 B-Tree 索引，将线性退化为全表顺序扫描。
- **根因**：
  - 内嵌 Postgres 16 默认未启用 `pg_trgm` 扩展，且 `nodejieba` 原生二进制在不同 OS/架构（Linux arm64/x64、Windows）下存在构建与可移植性限制，回退路径只能依赖朴素 `ILIKE`。
- **建议跨组归属与修复方向**：
  - **归属**：Core（检索）+ Ops（服务端打包与数据库部署镜像）。
  - **方向**：
    1. 外部 Postgres 部署标准镜像默认启用 `pg_trgm`，新增可选迁移为 `documents(body, path)` 建立 `GIN (body gin_trgm_ops)` 索引；
    2. 评估纯 JS/WASM 或跨平台预编译 CJK 分词器（如 bigram/n-gram 索引列 + `fts_tokens`）替代对单平台原生编译 `nodejieba` 的强依赖。
- **验收标准**：
  - 10,000 篇中英混合文档下，无 `nodejieba` 环境中英文检索 P95 < 30 ms；
  - `EXPLAIN ANALYZE` 确认命中 GIN 索引（或 `fts` 倒排索引），不再触发全表 `Seq Scan`。

---

### 2.4 中枢单进程内存态连接表与扇出状态

- **所属模块与代码位置**：
  - `server/core/src/hub/fanout.ts`（`Fanout` 进程内会话订阅表与全局订阅表、`Channel` 合并缓冲）
  - `server/core/src/hub/hub.ts`（`links`、`offlineGrace`、`connectReconcileTimers`）
  - `server/core/src/http/server.ts`（`sseStreamsByDevice` 活跃设备 SSE 映射）
  - `server/core/src/auth/tickets.ts`（`TicketStore`、`DownloadTicketStore`）
  - `server/core/src/util/ratelimit.ts`（`RateLimiter`）
- **现象与实测量化数据 / 阈值**：
  - 当前全部在线设备 WS 句柄、客户端 SSE 实时扇出、一次性流/下载票据、认证/API 限流计数器以及令牌吊销的实时断流回调（`auth.onRevoked`）均驻留在单个 Node.js 进程内存中。
  - 虽然 `0045_sse_replay` 已支持单实例重启后的 Postgres 持久化游标补发，但在多副本水平扩展部署下，跨副本无法共享连接路由、吊销广播、一次性票据与限流配额。
- **根因**：
  - 平台现阶段定位为个人单中枢架构（见 `docs/backend/architecture.md`），为低延迟与零额外运维依赖采用单进程内存态实现。
- **建议跨组归属与修复方向**：
  - **归属**：Core（分布式/多租户架构演进组）。
  - **方向**：如需水平扩展多副本，引入共享事件总线（Redis Pub/Sub / Streams 或 Postgres `LISTEN/NOTIFY`）承担跨副本事件扇出与集中令牌吊销广播；将 `TicketStore`、`DownloadTicketStore` 与 `RateLimiter` 抽象为可插拔存储接口（默认内存，多副本切 Redis/PG）；设备 WS 连接路由按 `deviceId` 一致性哈希或通过总线转发 RPC。
- **验收标准**：
  - 双副本 Core + 反向代理随机负载均衡下，A 副本收到的设备事件可实时扇出至连在 B 副本的客户端 SSE；
  - 在任一副本吊销令牌或设备，全集群活跃 WS/SSE 在 1 s 内完成断流；一次性流/下载票据跨副本可消费且仅可消费一次。

---

### 2.5 `LeaseStore` 每次同步 `fsyncSync` 写入上限

- **所属模块与代码位置**：
  - `node/src/leases.ts`（`LeaseStore.acquire()`、`release()`、`releaseBySession()` → `save()`）
  - `node/src/fsutil.ts`（`writeFileAtomic()` 同步临时文件写入 + `fsyncSync` + `renameSync`）
- **现象与实测量化数据 / 阈值**：
  - 在 macOS APFS 上实测每次 `acquire()` / `release()` 同步落盘耗时约 **6–16 ms**，单设备节点租约吞吐上限约 **~60–150 ops/s**，且在调用瞬间阻塞 Node.js 主事件循环。
  - 在大量短生命周期子任务/会话并发高频获取与释放租约的场景下，可能拉长同进程内 WS 心跳与 JSON-RPC 调度延迟。
- **根因**：
  - 为确保崩溃后工作区写租约立即持久化，每次单条变更均同步执行整表 JSON 序列化并 `fsyncSync` 落盘。
- **建议跨组归属与修复方向**：
  - **归属**：Node 运行时组。
  - **方向**：评估将 `LeaseStore` 改为异步队列串行刷盘（micro-batching 合并同一 tick 内多次变更，避免阻塞事件循环），或采用「内存权威状态 + 周期检查点/优雅停机刷盘 + 仅对关键跨会话独占状态强刷」策略，并明确崩溃后通过 `bootId` 回收未完成租约的语义边界。
- **验收标准**：
  - 500 次并发/连续 `acquire`+`release` 压测期间，Node 事件循环阻塞 P99 < 10 ms、吞吐 ≥ 1,000 ops/s；
  - 强杀重启后租约文件不损坏、`chaos-leases-pool-leaks.test.ts` 与既有 `lease.test.ts` 全通。

---

### 2.6 桌面端 `setup.cjs` `status()` 同步外部 CLI 扫描阻塞

- **所属模块与代码位置**：
  - `desktop/src/setup.cjs`（`status()` 第 1310 行 `await scanAgents()`、`scanAgents()` 第 1331 行、`claudeLoggedIn()` 等）
  - 调用方：`desktop/src/main.cjs`（`aa:setup:status` / `aa:setup:scanAgents`）、`web/src/pages/settings/{Agents,Onboarding,QuickApiModal}.tsx`、`web/src/features/chat/BotCreate.tsx`
- **现象与实测量化数据 / 阈值**：
  - `status()` 每次刷新都会同步 `await scanAgents()`，拉起本机所有已探测外部 CLI 子进程（如 `claude --version` / `claude auth status`、`codex --version` 与各类 ACP 探测）。
  - 在高 CPU 竞争负载下（实测系统 load avg 40–50），单次 `status()` 响应延迟可达 **15–52 s**，导致设置页与首次引导页加载停滞或前端轮询堆积。
- **根因**：
  - 将“轻量配置/连接状态读取”与“重量级本机多 CLI 子进程探活”耦合在同一个同步 IPC 调用 `status()` 中，缺少后台 TTL 缓存与增量事件推送机制。
- **建议跨组归属与修复方向**：
  - **归属**：Desktop + Web（设置与引导页）。
  - **方向**：
    1. 将 `status()` 拆分为快速返回内存/磁盘快照（含上次缓存的 `agents` 结果及 `agentsScanning: boolean` / `agentsScannedAt`）；
    2. `scanAgents()` 改为后台单飞（single-flight）异步执行 + 分 CLI 独立超时与 TTL 缓存，并通过 IPC 事件（如 `aa:setup:agents-updated`）向渲染进程增量推送扫描结果；仅在用户主动点击「重新检测」时强制刷新。
- **验收标准**：
  - `aa:setup:status` 在高 CPU 负载下 P95 响应 < 50 ms（不再等待外部子进程退出）；
  - 设置页打开立即渲染缓存 Agent 列表并在后台异步刷新状态；连续并发调用 `scanAgents()` 合并为单次扫描且 0 僵尸子进程。

---

### 2.7 前端实时事件数组 O(N) 浅拷贝与无事件数 / 字节预算淘汰

- **所属模块与代码位置**：
  - `web/src/features/live/sessionStore.ts`（第 74 行 `STORE_LRU = 48`、第 213 行 `[...cached, ...incoming]`、第 561 行按会话数淘汰逻辑）
  - `web/src/lib/api/timeline.ts`（第 47 行 `this.cachedSnapshot = this.buf.slice()`）
- **现象与实测量化数据 / 阈值**：
  - 3,000 事件规模下，SSE 单事件写入实测 early P50 `0.007 ms` / late P50 `0.006 ms`，表现流畅；
  - 但在超长实时会话（**20,000–50,000 事件**）高频流式到达时，每批仍执行全量数组浅拷贝（O(N)），CPU 与 GC 压力将随事件数线性退化。
  - 同时 `STORE_LRU = 48` 仅按“会话个数”限制常驻缓存，未对 48 个常驻会话的总事件数或估算内存字节设全局上限；若用户连续浏览数十个超长会话，堆内存会持续攀升。
- **根因**：
  - 为配合 React 不可变引用触发更新，采用整体数组浅拷贝产出新快照；LRU 驱逐策略只维护 `entries.size <= STORE_LRU`，未统计每个条目的事件数与 payload 字节大小。
- **建议跨组归属与修复方向**：
  - **归属**：Web（实时会话状态与数据层）。
  - **方向**：
    1. 在 `sessionStore` 与 `Timeline` 层引入分块持久化数组（chunked array / rope）或由 `TranscriptFolder` 直接订阅增量 delta 版本号，避免每次流式批次拷贝整份历史事件数组；
    2. 为 `sessionStore` 增设双重驱逐预算（如 `MAX_RESIDENT_EVENTS` + `MAX_RESIDENT_BYTES`），优先保留当前活跃会话，超出预算时按 LRU 回收非活跃超大会话并回退按需加载（或冷存 IDB）。
- **验收标准**：
  - 单会话 50,000 事件下，单批 SSE delta 写入 P95 < 0.5 ms（不再随总事件数线性增长）；
  - 连续切换 48 个各含 5,000 事件的会话时，浏览器 JS 堆增量稳定在预设预算内，且不误驱逐当前活跃会话。

---

### 2.8 前端文档资产缓存边界

- **所属模块与代码位置**：
  - `web/src/lib/api/docAssets.ts`（第 36 行 `demoAssets`、第 64 行 `clearDocAssetCache()`、第 150/196 行 `cacheKey`、第 163–167/208–232 行 `fetchDocAssetBlobUrl()` / `fetchDocAssetDataUrl()`、第 268 行 `uploadDocAsset()`）
- **现象与实测量化数据 / 阈值**：
  - 实时态 `blobCache`（上限 120）与 `dataUrlCache`（上限 60）已具备 LRU 淘汰与 `URL.revokeObjectURL` 清理，但仍存在三处边界缺口：
    1. **演示态无上限与覆盖未释放**：`demoAssets` Map 没有 LRU 上限，且同 `path` 覆盖写入时未对旧 `blobUrl` 调用 `URL.revokeObjectURL`；
    2. **缓存键冗余分配**：实时态 `cacheKey = "${hubUrl}\0${fromDoc ?? ''}\0${assetPath}"` 包含 `fromDoc`，同一张 Vault 图片被 N 篇文档以相对路径或双链引用时会分配 N 份独立 `blob:` URL（挤占 `BLOB_LRU_MAX = 120` 槽位）；
    3. **在途请求与清空缓存竞态**：`fetchDocAssetBlobUrl()` / `fetchDocAssetDataUrl()` 在 `await fetchDocAssetBlob()` 返回后未核对中途是否触发过 `clearDocAssetCache()`（例如切换服务器/退出登录），可能将旧会话的 `blob:` / `data:` URL 写回已清空的新缓存。
- **根因**：
  - 缺少缓存代际号（`cacheEpoch`）校验与基于响应头 `x-doc-asset-path`（`canonicalPath`）的规范键去重机制；演示态沿用了简化 Map 实现。
- **建议跨组归属与修复方向**：
  - **归属**：Web（文档系统与媒体渲染）。
  - **方向**：
    1. 引入单调递增 `cacheEpoch`：`clearDocAssetCache()` 递增代际号，在途请求回写前若 `epoch !== cacheEpoch` 则立即 `URL.revokeObjectURL` 并丢弃结果；
    2. `fetchDocAssetBlob` 已解析 `x-doc-asset-path` 作为 `canonicalPath`，应建立 `(hubUrl, fromDoc, assetPath) -> canonicalPath` 别名映射，并将实际 `blob:`/`data:` URL 统一按 `(hubUrl, canonicalPath)` 去重存储；
    3. 为 `demoAssets` 补齐 LRU 上限与覆盖/清空时的 `URL.revokeObjectURL`。
- **验收标准**：
  - 同一图片在 20 篇文档中引用仅创建 1 个 `blob:` URL；
  - 发起资产拉取后立即调用 `clearDocAssetCache()`，请求完成后 `blobCache.size === 0` 且所有临时 `blob:` URL 均已释放；
  - 演示态连续上传 200 张图片（含同名覆盖），`demoAssets.size` 受控且无泄漏 URL。

---

### 2.9 前端虚拟化切入条件限制

- **所属模块与代码位置**：
  - `web/src/features/orca-chat/OrcaTranscript.tsx`（第 863–867 行 `virtualModeRef`、`renderGroups.length > 160 && stick.current`、`useVirtual = virtualModeRef.current && renderGroups.length > 80`）
- **现象与实测量化数据 / 阈值**：
  - 若会话打开时即超过 160 个分组，虚拟化立即生效（实测 240+ 分组仅挂载 25 个虚拟行、532 个 DOM 节点）。
  - 但当用户从短会话（≤ 160 组）开始、持续向上滚动加载几十页历史分块且始终未回到底部（`stick.current === false`）时，系统会一直暂缓切入虚拟化，直至用户回到底部为止，期间 DOM 节点数随历史加载页数持续增长。
- **根因**：
  - 在非吸底（detached）状态下动态从普通流切换为 `@tanstack/react-virtual` Flow Spacers 虚拟化，容易因为未测量的估高偏差导致视口剧烈跳动；当前实现有意通过 `&& stick.current` 规避上滚 prepend 跳动。
- **建议跨组归属与修复方向**：
  - **归属**：Web（Orca 对话渲染引擎）。
  - **方向**：在脱离底部状态下当 `renderGroups.length` 超过二级阈值（如 240/300 组）时，基于当前可见锚点（`findVisibleAnchors`）预写入已有实测高度表并执行原子滚动位置补偿，实现无跳动的离线态虚拟化切入。
- **验收标准**：
  - 从 40 组短会话开始连续向上加载至 400 组（全程不回到底部），在跨越切入阈值时视口锚点像素漂移 `|scrollTopDrift| <= 2 px`，且挂载 DOM 节点数稳定在虚拟窗口常数级。

---

### 2.10 既有跨模块测试与 TypeScript 问题（非本次 QA 引入）

以下两类问题在本次专项全量验证中复现，但均源于未改动的既有测试代码，需由对应模块 owner 独立修复：

#### A. `@anywhereai/node` 既有 5 条 `tsc --noEmit` 测试类型错误

> 说明：生产构建 `npm run build`（`tsconfig.build.json` 仅编译 `src/`）与本次新增测试 `node/test/chaos-*.test.ts` 均为 **0 错误**；以下 5 错仅在执行 `npm -w @anywhereai/node exec -- tsc --noEmit`（包含 `test/`）时触发。

| 文件与行号 | 错误码 | 根因 | 建议修复方向 |
|---|---|---|---|
| `node/test/agent-auth-recheck.test.ts:104,189,269` | `TS2571`（3 处） | `hub.hellos.at(-1)!.node` 在测试夹具中类型为 `unknown`，直接访问 `.agents` 报错 | 为测试 mock `hub.hellos` 补充结构化类型声明（如 `NodeHello` 协议类型） |
| `node/test/link-resilience.test.ts:40` | `TS2741`（1 处） | 测试夹具 `fakeTerminals` 缺少 `TerminalController` 新增必选方法 `closeSession(sessionId: string): Promise<void>`（`node/src/node.ts:109`） | 在 `fakeTerminals` 中补齐 `closeSession` stub 实现 |
| `node/test/session-reconcile.test.ts:88` | `TS2352`（1 处） | 测试辅助对象直接 `as SessionEventDraft` 断言缺少必需判别字段，触发 TS 非重叠类型转换报错 | 构造完整合法的 `SessionEventDraft` 或按具体事件分支精确标注参数类型 |

- **验收标准**：`npm -w @anywhereai/node exec -- tsc --noEmit` 返回 **0 errors**，且 `cd node && npm test` 全通。

#### B. `server/core` 既有 3 处异步时序竞态单测

> 说明：3 个用例在独立运行时均 **100% PASS**，但在 `--test-concurrency=2` 或整机高 CPU 负载下偶尔因测试未等待后台异步钩子/子进程落盘而偶发抖动。

| 文件与行号 | 偶发失败现象 | 根因 | 建议归属与修复方向 | 验收标准 |
|---|---|---|---|---|
| `server/core/test/digest.test.ts:50` | 断言预期无异常状态，偶发出现 `h.digest_state === 'degraded'`（单跑 22/22 PASS） | 设备上线触发 `ChiefService.onDevice` 异步调用 `pullFromDevice`，测试夹具 `TestDevice` 未注册 `node.session.digest_pull` RPC 处理器，异步报错与主测试断言竞态 | **Core（Chief/摘要簿）**：在测试夹具中为 `TestDevice` 注册 `node.session.digest_pull` mock 或显式同步等待 `onDevice` 回调收敛 | `--test-concurrency=2` 下连续重复运行 20 轮 0 失败 |
| `server/core/test/projects-m1.test.ts:817` | 断言 `collectedSessionIds === []` 偶发包含 `ses_atomic_pre`（单跑 18/18 PASS） | `execDev.connect()` 后 `Hub.reconcileExternalSessionsOnConnect` Pass B 异步执行，恰好在 `INSERT INTO projects` 与 `collectSessionsInternal` 之间自动将 `ses_atomic_pre` 归入项目 | **Core（Projects/Hub）**：测试中在创建测试会话前等待连接期对账完成，或在夹具中隔离异步 Pass B 自动归因时序 | `--test-concurrency=2` 下连续重复运行 20 轮 0 失败 |
| `server/core/test/terminal-live.test.ts:69` | `readFileSync(join(cwd, 'socket-once.txt'))` 偶发 `ENOENT` 或内容未落盘（单跑 1/1 PASS） | 测试输入命令为 `...; stty size; printf x >> socket-once.txt`，`until()` 一旦看到 `stty size` 输出 `'31 83'` 即刻读文件，高 CPU 竞争下早于尾随 `printf` 完成 | **Core（Terminal）**：在命令末尾输出哨兵标记（如 `; echo DONE_ONCE`）或轮询等待 `socket-once.txt` 内容就绪后再断言 | 高 CPU 负载下连续重复运行 20 轮 0 失败 |

---

## 3. 受本机环境限制未验证项

下表列出因单机硬件/操作系统限制、缺少外部依赖或 L0 数据安全红线而**尚未验证**的场景。所有条目均如实标注当前替代验证范围与建议补测方案。

| 编号 | 未验证项 | 当前阻塞 / 环境限制 | 当前已覆盖替代验证 | 后续补测环境与建议步骤 |
|---|---|---|---|---|
| 1 | **原生 Postgres 16 + `pgvector` 大规模向量/RRF 混合检索压测**（`0043` 迁移、`AA_PGVECTOR=1`） | 本机仅使用内嵌 Postgres 16，未安装 `pgvector` 原生扩展，无法实跑 `vector` 列建索引（HNSW/IVFFlat）与高维余弦检索 `<=>` | 已在 `query.ts` 与 `docs-hybrid-search.test.ts` 验证降级路径（`pgvector_disabled`/`pgvector_unavailable`）、并行 FTS + 延迟 `ts_headline` 与 1,500 篇文档 RRF 逻辑；就绪探针 `server/core/scripts/check-pgvector.ts` 与回填脚本 `server/core/scripts/backfill-docs.ts` 已就位 | **环境**：配备官方 `pgvector/pgvector:pg16` 容器或原生扩展的 Linux Staging（L1）。<br>**步骤**：1) 设 `AA_PGVECTOR=1 AA_DB_URL=...` 执行 `node server/core/scripts/check-pgvector.ts` 验证 `pgvectorReady: true`；2) 用 `backfill-docs.ts` 回填 ≥ 5,000 篇文档向量；3) 并发压测 `searchDocs(..., { mode: 'hybrid' })` 与 `GET /api/v1/search/global` 的 P95/P99 与召回质量。 |
| 2 | **Linux 宿主机高并发多实例 PG 压测** | macOS 默认 `kern.sysv.shmmni=32` 严格限制单机同时启动的内嵌 Postgres 16 实例数量，多 worker 并发起独立 PG 会触发共享内存分配失败 | 本轮全部 `server/core` 577 项测试及混沌套件均通过 `server/core/scripts/with-pg.ts` 复用单共享 PG 实例完成验证 | **环境**：Linux 压测宿主机（无 `shmmni=32` 瓶颈，支持更高并发连接与独立 PG 池）。<br>**步骤**：在 Linux CI / Staging 上执行全量 `server/core` 多并发矩阵与多租户独立库压测，记录连接池上限与锁竞争曲线。 |
| 3 | **24h–72h 长周期实机浸泡观测（RSS / FD / PG WAL 与表膨胀）** | 专项窗口为小时级自动化压测，只能以高频短周期循环（60–300 轮重连/切换浸泡）模拟泄漏，无法替代跨天真实时钟下的慢泄漏、GC 代际碎片与 PG `autovacuum`/WAL 增长 | 已通过高频混沌浸泡验证 300+ 连接断流、60 轮节点重连、57 会话热切（Chromium 堆差 `+0.64 MB` / `-0.1 MB`、DOM 节点稳定）与 `process.getActiveResourcesInfo()` 0 泄漏 | **环境**：独立 L1/L2 7×24 Linux Core + macOS 桌面节点。<br>**步骤**：持续注入模拟事件流、定时文档变更与 SSE 重连 48–72 小时，按 5 分钟粒度采集 Core/Node/Desktop RSS、`lsof` FD 数、`pg_stat_user_tables` 死元组与 WAL 体积曲线。 |
| 4 | **跨平台（Windows / Linux）节点与桌面网关，以及 iOS / Android Capacitor 真机弱网验证** | 压测宿主仅为 macOS arm64 + 无头 Chromium，未在 Windows/Linux 实机验证进程树回收与网关保活，也未在 iOS/Android 真机验证原生网络切换与软键盘 | macOS 下 `node` 297P+1S、`desktop` 79/79、`web` 300/300 及无头 Chromium E2E 全通；Web 层已用混沌代理覆盖 `offline`/`online`、`visibilitychange` 与黑洞重连 | **环境**：Windows 11 / Ubuntu Desktop 实机 + 签名 iOS/Android 真机（L2 金丝雀，独立测试账号）。<br>**步骤**：1) Win/Linux 验证 `spawnSupervisedProcess` 强杀子进程清理、`CodexSharedServerPool` 排空与 `setup.cjs` 网关重启；2) 手机真机验证 Wi-Fi↔5G 切换、锁屏 10 分钟唤醒、后台 WebView 挂起恢复、SSE 断隙补发与原生软键盘交互。 |
| 5 | **真实外部 LLM API、真实监控员 Bot、真实云端连接器与外部日历故障/限流压测** | 严守 L0 安全红线，全过程强制禁用 `AA_CONNECTORS_AUTOSTART=false AA_EXTRACT_ENABLED=false`，未触碰真实云端账号、真实 LLM 账单或真实飞书/CalDAV 端点 | 已通过本地假模型 HTTP、模拟信源窗口与 `chaos-attachments-extract.test.ts`（12/12）验证并发建窗锁、`maxProcessing` 全局并发上限、附件 GC 锁序与停机清理 | **环境**：隔离沙盒账号的 L1 Staging（配置限流代理与测试飞书/CalDAV 账号）。<br>**步骤**：通过代理对上游 LLM API 与 CalDAV/飞书注入 HTTP 429/502/超时/断流，核验监控员 Bot worker 会话回收、退避重试、幂等去重及错误态展示。 |
| 6 | **真实公网多跳拓扑（Nginx / TLS / HTTP2 / 移动端 NAT 超时）长连接保活与断隙恢复** | 本轮混沌代理运行在 `127.0.0.1` 纯 TCP 环回，不含真实 TLS 握手、Nginx 缓冲/代理超时（`proxy_read_timeout`）、HTTP/2 多路复用流重置及运营商 NAT 映射静默老化 | 已通过 `ChaosTcpProxy`（TCP RST、双向/单向黑洞、40–100 ms 抖动、帧截断）验证 Core/Node/Web 心跳与 `0045_sse_replay` 游标恢复 | **环境**：L2 公网测试服（前置 `ops/nginx-anywhereai.conf` + TLS + HTTP/2）搭配移动蜂窝网络客户端。<br>**步骤**：实测长空闲 5–30 分钟（跨越 NAT 与 Nginx 代理超时）后的 WS/SSE 静默断连探测速度、重启 Nginx/Core 时的 0 丢事件补发与慢网下大回复背压断流恢复。 |
