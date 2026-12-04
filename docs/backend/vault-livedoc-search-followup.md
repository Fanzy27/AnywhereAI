# Markdown Vault、LiveDoc 与混合检索 QA 遗留跟进清单

> **来源**：`qa/docs-vault-search` 分支全链路 QA 专项（主修复提交 `c48bea5`，覆盖写入门禁、LiveDoc 实时编辑与并发同步、富媒体/HTML 文档/三级子项目/原子移动、预设包与 Obsidian 迁移、混合检索与 `Cmd+K` 全局命令面板，共修复 69 项根因缺陷并新增 10 套确定性回归测试）。
>
> 本文档仅记录两类事项：**（1）受本机测试环境限制尚未实测的「未验证」项**；**（2）QA 审计中确认但属于跨组/跨模块边界、未在 `c48bea5` 中越界修改的遗留问题**，便于归属模块团队按优先级跟进。
>
> 注：QA 评审阶段发现的 `packages/docs/src/mdCore.ts` CommonMark `~~~` 波浪线围栏缺口已在 `c48bea5` 中完成修复并补齐回归测试，不在下方待跟进列表中。

---

## 1. 受环境限制未验证项（「未验证」）

### 1.1 真实 PostgreSQL `pgvector` 扩展 `<=>` SQL 执行

- **状态**：**未验证（受测试环境限制）**
- **原因**：本机及 CI 单元测试使用的内嵌数据库 `@embedded-postgres`（PostgreSQL 16.15）未内置 `pgvector` 扩展（`pg_available_extensions` 中无 `vector`），无法在真实数据库中执行条件迁移 `server/core/migrations/0043_documents_embedding_pgvector.sql` 与余弦距离算子 `<=>`。
- **已完成的部分验证**：
  - **RRF 融合与过滤逻辑**（`server/core/src/docs/query.ts:186-324`）：通过 mock `DocQ` 在 `server/core/test/qa-pack-search.test.ts` 与 `server/core/test/docs-hybrid-search.test.ts` 中验证了 `k=60` RRF 权重计算、同分按路径字典序确定性破平、词法/向量重复路径去重、两条查询均携带大小写无关 `AGENT_VISIBLE_DOC_SQL`（`LOWER(path) <> 'sealed' AND LOWER(path) NOT LIKE 'sealed/%'`），以及向量查询异常时的降级捕获。
  - **回填与向量化前处理**（`server/core/src/docs/backfill.ts:41-157`、`server/core/src/docs/embeddings.ts`）：验证了 `OpenAiEmbeddingClient` 请求构造、`vectorLiteral` 校验、`formatDocEmbeddingInput` HTML 去标签、`sealed/`（大小写无关）与 `agent_access='none'` 跳过，以及并发编辑导致 `body_hash` 漂移时的 `rowCount` 精确计数。
  - **降级路径**：在真实内嵌 PostgreSQL 上实测了 `pgvector_disabled`、`pgvector_unavailable`、`embedding_unconfigured`、`embedding_failed`、`no_embeddings` 全部降级分支与诚实 `mode` 返回。
- **后续实装验证步骤**：
  1. 启动已安装 `pgvector` 扩展的 PostgreSQL 实例（如官方 `pgvector/pgvector:pg16` 镜像）。
  2. 运行探针脚本确认扩展、迁移 `0043` 与 `<=>` 算子就绪：
     ```bash
     AA_DB_URL=postgres://<user>:<pass>@<host>:<port>/<db> AA_PGVECTOR=1 \
       node server/core/scripts/check-pgvector.ts
     ```
     期望输出 `ok: true`、`pgvectorMigrationApplied: true`、`cosineDistanceOk: true`。
  3. 配置兼容 OpenAI `/embeddings` 的向量模型（`AA_EMBEDDING_BASE_URL` / `AA_EMBEDDING_API_KEY` / `AA_EMBEDDING_MODEL`）并执行回填：
     ```bash
     AA_DB_URL=postgres://<user>:<pass>@<host>:<port>/<db> AA_PGVECTOR=1 \
       node server/core/scripts/backfill-docs.ts --embeddings
     ```
  4. 调用 `GET /api/v1/docs/search` 与 `GET /api/v1/search/global`，核验返回 `mode: 'hybrid'`（`matchedBy` 包含 `'vector'`），同时确认 `sealed/` 与 `agent_access='none'` 文档未被写入 `documents.embedding` 且不会在向量召回中泄露。

---

## 2. 需跨组修复的遗留问题

| 优先级 | 模块 | 问题简述 | 精确位置 |
|---|---|---|---|
| **P1** | 前端实时同步 | 冲突弹窗「稍后处理」后继续编辑未更新暂存草稿；`docSync.move()` 未内部等待在途 `chains` | `web/src/features/live/docSync.ts:419-440,563-578,648-680` |
| **P1** | 浏览器导入器 | 浏览器端 `.zip` 解压缺少容量/压缩比（Zip Bomb）防护；单根包装目录剥离口径与服务端不一致 | `web/src/lib/zipReader.ts:102-132,218-249,279-294` |
| **P2** | 文档全文检索 | HTML 文档原始 `body` 仍进入 `documents_fts_trg` 与子串回退，CSS/HTML 源码关键字可误命中 | `server/core/migrations/0006_docs.sql:23-33`、`server/core/src/docs/query.ts:151-166` |
| **P2** | 目录与撤销 | `document_folders` 缺少 `changeset_id` 归属列，撤销 Obsidian 导入后残留新建空目录 | `server/core/migrations/0037_doc_folders_and_redirects.sql:3-7`、`server/core/src/docs/revert.ts:77-80` |
| **P2** | 总管预设包工具 | `inferCurrentPack()` 在切换预设包并自定义 `system/home` 后受旧包残留文件影响误判 | `server/core/src/chief/tools.ts:5586-5599` |
| **P3** | 前端 QA 脚本 | `web/scripts/` 下 5 个历史校验/E2E 脚本与现行路由、工具名、演示模式及重试契约脱节 | `web/scripts/{check-guides,document-sync-integration,docs-browser-qa,docs-live-edit-qa,live-api}.mjs` |

### 2.1 [P1] `docSync`：忽略冲突后草稿同步缺失 & `move()` 未内部串行等待 `chains`

- **位置**：
  - `web/src/features/live/docSync.ts:419-440`（`holdConflict` / `dismissConflicts` / `reopenConflicts`）
  - `web/src/features/live/docSync.ts:648-680`（`applyAccepted`）
  - `web/src/features/live/docSync.ts:563-578`（`docSync.move`）
- **现象与复现**：
  1. **冲突暂存草稿失步**：当用户在 `LiveDoc` 的 800 ms 防抖窗口内输入（尚未触发 `push()`，因此路径不在 `state.unsynced` 与 `chains` 中）并收到远端 SSE 新修订 `N+1` 时，`applyAccepted`（第 676 行）会先将 `revisions.set(path, N+1)` 前推，随后 `LiveDoc`（`web/src/pages/docs/LiveDoc.tsx:229`）三方合并失败并调用 `docSync.holdConflict(path, mine, body)`。若用户点击冲突弹窗的「稍后处理」（`dismissConflicts`）并在重新打开弹窗前继续编辑，由于 `docSync` 缺少 `updateHeldDraft(path, body)`，已暂存的 `drafts[path]` 与本地 store 不会反映这部分后续修改。
  2. **`move()` 与在途 `push()` 竞态**：`docSync.move(from, to, kind)`（第 566 行）直接调用 `b.move(...)`，未在内部等待 `chains.get(from)`（目录移动时也未等待 `from/` 前缀下所有在途写入链）。非文档页的新调用方若在 `push()` 未落盘时触发 `docSync.move()`，可能引发 `E_CONFLICT` 或旧路径尾部写入回流。
- **当前 QA 缓解**：
  - `web/src/pages/docs/LiveDoc.tsx:140,152,175,214,229` 已通过 `heldConflictRef` 与 `inUnsyncedConflicts` 阻止「稍后处理」期间的后续编辑静默覆盖服务端新修订，并保持 `unsynced` 胶囊可随时重开冲突对话框。
  - `web/src/pages/docs/index.tsx:162,649,757,796,1313` 已为文档页全部移动/重命名入口补齐 `waitForDocIdle(...)` 等待逻辑。
- **建议修复**：
  - 在 `docSync.ts` 中新增 `updateHeldDraft(path, localBody)`，更新 `drafts[path]` 与本地 store（不发起 commit），由 `LiveDoc` 在 `heldConflictRef.current === true` 的防抖/失焦时机调用。
  - 在 `docSync.move()` 开头统一等待 `chains.get(from)` 及所有 `k.startsWith(from + '/')` 的在途写入链完成后再调用 `b.move()`。

### 2.2 [P1] 浏览器端 `zipReader.ts`：缺少解压容量/Zip Bomb 防护与单根剥离口径差异

- **位置**：
  - `web/src/lib/zipReader.ts:102-132,218-249`（`inflateRaw`、`parseZip`）
  - `web/src/lib/zipReader.ts:279-294,337-347`（`stripSingleObsidianRoot`、`readZipVault`）
- **现象与复现**：
  1. **缺少解压上限与压缩比熔断**：`parseZip` 与 `inflateRaw` 仅检查压缩方法为 `0 | 8` 及解压长度是否匹配头字段，未限制 `.zip` 总大小、条目总数、累计解压字节数或压缩比，且 `inflateRaw` 将流式解压分片全部缓存在内存中。高压缩比恶意 `.zip`（Zip Bomb）在调用 Core 之前即可耗尽浏览器标签页内存。对比之下，服务端 `server/core/src/docs/obsidian-zip.ts:9-13,88,171-228` 已在 `c48bea5` 强制限制 25 MiB 压缩包、5,000 条目、64 MiB 总解压体积与 100:1 压缩比。
  2. **单层包装目录剥离与服务端不一致**：`stripSingleObsidianRoot`（第 292 行）要求同时满足 `roots.size === 1 && hasRootObsidian`（包含 `<root>/.obsidian/`）才剥离顶层包装目录；而服务端 `server/core/src/docs/obsidian-zip.ts:236-249` 对任意非规范根（排除 `__MACOSX/` 后）的单层包装目录均自动剥离。若用户导入不含 `.obsidian/` 的普通笔记压缩包，Web 端导入结果会多出一层包装目录前缀。
- **当前 QA 缓解**：服务端直传 `.zip` 解析（`obsidian-zip.ts`）与 `packages/docs/src/obsidian.ts` 已完整加固安全边界；`web/src/features/docs/ObsidianImportModal.tsx` 在预览失败时已禁用「开始导入」按钮。
- **建议修复**：
  - 在 `web/src/lib/zipReader.ts` 补齐与服务端一致的限额（25 MiB 压缩包、5,000 条目、64 MiB 累计解压上限与大条目 100:1 压缩比保护），在 `inflateRaw` 的流式读取循环（第 114–121 行）中按字节预算实时校验并在超限时调用 `reader.cancel()` 抛出明确 `ZipError`。
  - 统一 `stripSingleObsidianRoot` 与服务端 `obsidian-zip.ts` 的单层包装目录剥离规则（忽略 `__MACOSX/` 后，单一非规范根前缀即剥离，不强制要求 `.obsidian/` 目录存在）。

### 2.3 [P2] HTML 文档原始 `body` 仍参与 FTS 索引与子串回退匹配

- **位置**：
  - `server/core/migrations/0006_docs.sql:23-33`（`documents_fts_refresh()` / `documents_fts_trg`）
  - `server/core/src/docs/query.ts:151-166`（`lexicalSearch` 子串回退）
- **现象与复现**：
  - 触发器 `documents_fts_refresh()` 第 26–27 行同时对 `NEW.body` 与 `NEW.fts_tokens` 建立 `tsvector`；`query.ts` 第 152、159 行子串回退亦直接执行 `body ILIKE $1`。当用户检索 HTML `<style>` 中的 CSS 选择器、类名或 `<script>` 标识符时，仍可能误命中 `.html`/`.htm` 文档。
- **当前 QA 缓解**：`commit()`、`movePath()`、`revert()`、`backfillDocs()` 与 `formatDocEmbeddingInput()` 均已通过 `stripHtmlToText` 为 HTML 文档写入纯文本 `fts_tokens` 与向量输入；`query.ts:137`（`ts_headline`）与 `query.ts:177`（`snippetOf`）已确保返回摘要不含原始 HTML/CSS/JS。
- **建议修复**：
  - 新增增量迁移更新 `documents_fts_refresh()`：当 `NEW.path ~* '\.html?$'` 时仅索引 `NEW.path`（权重 A）与 `NEW.fts_tokens`（权重 B），不再把原始 `NEW.body` 写入 `NEW.fts`。
  - 在 `server/core/src/docs/query.ts:152,159` 子串回退 SQL 中，将 `body ILIKE ...` 调整为 `CASE WHEN path ~* '\.html?$' AND fts_tokens <> '' THEN fts_tokens ELSE body END ILIKE ...`。

### 2.4 [P2] `document_folders` 缺 `changeset_id`，撤销 Obsidian 导入残留空目录

- **位置**：
  - `server/core/migrations/0037_doc_folders_and_redirects.sql:3-7`（`document_folders` 表结构）
  - `server/core/src/docs/obsidian.ts:501`（导入写入 `document_folders`）
  - `server/core/src/docs/revert.ts:77-80`（撤销清理范围）
- **现象与复现**：
  - `document_folders` 仅保存 `(path, created_at, updated_at)`，没有像 `document_redirects`（第 12 行）那样的 `changeset_id` 字段。Obsidian 批量导入创建的空祖先目录在执行 `POST /api/v1/docs/revert/:changesetId` 时无法与用户既有空目录区分，因此撤销会完整删除所有导入文档与重定向，但会在目录树中留下导入时新建的空目录。
- **当前 QA 缓解**：所有导入文档、重定向与 `sealed/` 权限均在单事务内原子回滚，且不会误删用户已有文档或目录。
- **建议修复**：
  - 新增增量迁移为 `document_folders` 增加可空 `changeset_id TEXT` 列（或新增 `changeset_folders(changeset_id, path)` 关联表）。
  - 在 `obsidian.ts` / `move.ts` 创建新目录时记录 `changeset_id`，在 `revert.ts` 同一事务中清理归属该 `changeset_id` 且不再包含任何现存文档或子目录的空目录，并同步镜像到磁盘 Vault。

### 2.5 [P2] `inferCurrentPack()` 切换预设包并自定义首页后误判回旧包

- **位置**：`server/core/src/chief/tools.ts:5586-5599`
- **现象与复现**：
  - `inferCurrentPack` 先检查 `system/home` 是否与 4 套预设包原文完全一致；若用户已编辑 `system/home`，则按固定顺序回退检查旧包特征文件是否存在（`courses/timetable` / `courses/assignments` → `'student'`，`knowledge/reading-list` → `'researcher'`，`knowledge/runbook` → `'developer'`）。当用户从 `student` 切换至 `general`（为保护数据不会删除已有旧包文件）后再微调 `system/home`，残留的 `courses/timetable` 会导致 `pack_list` / `pack_diff` / `pack_reset` 默认推断回 `'student'`。
- **当前 QA 缓解**：调用 `pack_diff` / `pack_reset` 时显式传入 `pack` 参数不受影响。
- **建议修复**：
  - 在应用/切换预设包时显式持久化当前激活包 ID（如写入 `system/home` Frontmatter `pack: <id>` 或中枢配置项），`inferCurrentPack` 优先读取该显式值，仅在历史库无记录时回退特征文件启发式判断。

### 2.6 [P3] `web/scripts/` 下 5 个历史验证脚本失修

以下 5 个脚本在本次 QA 基线执行中暴露为存量漂移（均早于 `c48bea5`，与本次修复无回归关系）：

1. **`web/scripts/check-guides.mjs:40,42,43`（32/38，6 项失败）**：仍断言已被移除的旧 MCP 工具名 `doc_move` 与 `doc_create`。权威校验已由 `packages/docs/test/check-guides.test.mjs` 承接并全通（`172/172`），建议将 `web/scripts/check-guides.mjs` 改为直接调用或同步自 `packages/docs/test/check-guides.test.mjs`。
2. **`web/scripts/document-sync-integration.mjs:54`（6/7，1 项失败）**：请求废弃端点 `/api/v1/docs/item/system%2Fhome`，而现行 Core 路由为 `/api/v1/docs/system/home`。
3. **`web/scripts/docs-browser-qa.mjs:20-21,36,119,130` & `web/scripts/docs-live-edit-qa.mjs:60,171,194,249`（演示模式段超时）**：脚本直接访问生产 `vite build` 产物 `#/docs` 但未带 `?aa-demo`（且未设 `VITE_AA_DEMO=1`）；由于 `web/src/lib/api/hub.ts:89-103` 规定离线生产构建默认不注入任何 mock 数据，等待 `.docs-side-tree` 会必然超时。建议在脚本内显式构建/开启 `VITE_AA_DEMO=1` + `?aa-demo`，或全部改连隔离真实 Core。
4. **`web/scripts/live-api.mjs:337`（`answers: E_DEVICE_OFFLINE` 断言 `3 !== 1`）**：自 `b25ac21` 网络韧性升级后，`web/src/lib/api/answers.ts:53` 已对 `submitAnswer` 启用 `{ idempotentRetry: 'safe_status_only', retries: 2 }`（503 `E_DEVICE_OFFLINE` 合法重试 2 次共 3 次请求），但 `live-api.mjs:337` 断言及 `answers.ts:43` 注释仍保留旧的「仅 429 重试、其余只发 1 次」预期。建议核对产品重试契约后同步更新断言与注释。
