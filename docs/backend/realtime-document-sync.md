# Markdown 整库实时同步（2026-11-22）

## 1. 做了什么与来源

文档事实来源仍为 Core 的修订/变更集，服务器和每个设备均保留普通 Markdown 文件。模型通过 system prompt 中的 Vault 路径及原生文件工具读取、修改文件，未恢复旧 MCP 文档工具。

- `server/core/migrations/0014_document_sync.sql`：自写，已接受修订在同一数据库事务内写入 `document_changes`，保存删除正文为空的 tombstone。迁移回填旧修订。
- `server/core/src/docs/sync.ts`：自写整库快照、持久游标补发、一次性 ticket SSE；鉴权、scope 和 TicketStore 复用现有 Core。
- `node/src/vault-replica.ts`：自写普通 Markdown 副本，原子落盘、持久 baseline/cursor、200ms 扫描文件修改、断线补发、冲突保留、符号链接拒绝。
- `web/src/lib/api/documentStream.ts`：自写库级控制逻辑，复用会话 `fetchSseSource`；Web `docSync` 与 Store 接入独立整库流。
- 测试：`server/core/test/document-sync.test.ts`、`web/scripts/document-sync-integration.mjs` 自写；使用真实 Core、内嵌 Postgres、HTTP、SSE、两个隔离磁盘副本，以及经 esbuild 内存导入的生产 Web 模块。

## 2. 已验证

所有命令在 Node 24 下执行，系统 Node 不变。先在仓库根执行：

```sh
export PATH="<REPO>/data/spike/dsh-host/node24/node_modules/.bin:$PATH"
cd <REPO>/platform
npm run build --workspace @anywhereai/core
npm run build --workspace @anywhereai/node
cd server/core
node scripts/with-pg.ts -- node --test --test-reporter=spec --test-timeout=120000 test/document-sync.test.ts test/vault.test.ts
cd ../../web
node scripts/document-sync-integration.mjs
node scripts/live-api.mjs
npx tsc -p . --noEmit
```

| 检查 | 实际结果 |
|---|---|
| Core / Node build | PASS，退出 0 |
| 两个磁盘副本 + 现有原生 Vault 测试 | 2 PASS / 0 FAIL，3.745 秒 |
| 普通文件修改 → 第二副本 | 171ms |
| Web 真实整库集成 | 10 PASS / 0 FAIL，1.332 秒 |
| Web live-api 回归 | 56 checks passed |
| Web TypeScript | PASS，退出 0（同期会话组件完成后） |

Web 十项断言：启动覆盖干净旧缓存；无任何会话仍实时更新；多段新文档；真实验证失败草稿遇远端写入时保留并提示冲突；刷新恢复正文；使用服务器版本解除冲突；真实 SSE 断开后恰好一次补发；删除移除正文；未创建任何会话；捕获日志不含令牌。

Core/副本测试另外覆盖：一次性 ticket 重放拒绝、吊销终止流并拒绝重新取票、并发提交游标有序唯一、删除及撤销删除、撤销创建产生 tombstone、断线后快照追赶、仅本地离线修改正常上传、双端同时修改保留冲突、设备写入指南校验、只读权限拒绝、未鉴权拒绝、负游标返回结构化 400、符号链接不写外部文件。所有测试文件与数据库位于 `os.tmpdir()`。

## 3. 未验证 / 已知边界

- 此文档的测试证明底层和 Web 真实链路，桌面主进程是否启用 `vaultSync` 及线上服务器部署由集成任务单独验收。
- 文件同步以完整 Markdown 文档修订为单位，目标为正常修改亚秒传播；不是逐字符 CRDT 多人协作。并发编辑同一文档会明确冲突，绝不静默覆盖。
- 非当前进程的原生 Agent 直接改文件与人类编辑器改文件无法仅凭文件 watcher 区分来源。桌面传入人类 client token 时，必须配合 `canUpload(path)` 与原生运行时 observer 的 provenance guard。无法证明人类来源的写入默认保留设备身份/指南审批规则。
- 当前同步冲突以原文件保留及持久 diagnostics 呈现；本地文件可写入诊断记录中的远端正文来接受服务器版本。桌面专门的磁盘冲突选择 UI 尚需集成。
- Web 仅持久实际未提交草稿；已接受缓存可重新下载。完全离线首次打开 Web 整库浏览尚未实现。
- 现有内嵌 Postgres 测试 wrapper 使用显式 `process.exit`，可能打印库的同步结束提示；本测试退出前停止 SSE、Core 和内嵌 Postgres，不因该提示宣布进程泄漏。

## 4. 设计决策

1. **独立整库流**：文档同步与活动会话脱钩。`doc_written` 仍用于会话展示，不能作为全设备同步唯一触发。
2. **快照水位**：`GET /api/v1/docs/sync` 在 REPEATABLE READ 事务内同时读文档和 `asOfSeq`；随后 `/docs/stream?after=N` 补发。
3. **有序持久游标**：所有文档 commit/revert 先取共享事务锁，再取排序的路径锁。修订 trigger 使用同一锁，使游标 allocation 与 commit 顺序一致，避免先可见高游标、后提交低游标导致漏同步。
4. **删除需要 tombstone**：流保存删除事件及 revision；撤销创建也明确发送 `body:null`，客户端不会保留幽灵文件。
5. **人类与 Agent 身份**：client token 的文件同步用于人类外部编辑器；Agent observer 继续设备源写入并遵守 guide/system 规则。提供 `canUpload` 防止有来源的原生 Agent 写入被 watcher 升级为人类写入。
6. **保持未提交稿**：同步正文等于 baseline 时允许本地离线编辑上行；远端与本地均变更时保留原文件并提示冲突。Web finished chain 清理，避免所有后续远端写入永久误判冲突。

## 5. 接口及需要决策的问题

无需新增根 workspaces。API：

| 接口 | 行为 |
|---|---|
| `GET /api/v1/docs/sync` | `{asOfSeq,docs:[{path,revision,body,lang,updatedAt}]}` |
| `GET /api/v1/docs/changes?after=N&limit=200` | 有序持久增量 `{changes,cursor}`，limit≤500 |
| `POST /api/v1/docs/sync-ticket` | 对已认证主体签发一次性 ticket |
| `GET /api/v1/docs/stream?ticket=...&after=N` | SSE `subscribed`、`change`；200ms 查询，慢消费者断开后重连补发 |

Node manager：`vaultSync: {clientToken?,canUpload?,onState?}`。token getter 在主进程中调用，令牌不写进 SSE URL、文档正文或源码。未配置 clientToken 时文件提交按设备源处理。

集成负责人应完成实际桌面的身份 guard；其余协议决策已记录于 §4。

## 6. 对他人文件的改动

在当前共享工作区原有变更上最小追加 `server/core/src/docs/commit.ts` 的全局锁、`docs/routes.ts` 路由注册、`node/src/manager.ts` 生命周期 seam 与 `index.ts` 导出、Web `store.tsx` 独立流及删除节点处理、`docBackend.ts` 的 `E_DOC_NOT_FOUND` 兼容。未编辑 AGENTS.md、未提交、未创建任何端口转发。

## 7. 下一步

集成任务部署 migration 0014 与最新 Core，桌面启用 VaultReplica 并接入 provenance guard。实际客户端验证：本地受控 Vault 写一份有效笔记，服务器文件与另一个客户端亚秒出现；双方同时改同一篇保留冲突；断网后修改并重连追赶。报告线上耗时与任何没有完成的环节。

## 桌面与公网追加验收

桌面主进程已启用vaultSync。Node manager为active原生回合和结束后1秒内扫描到的变化保留设备身份，已观察Agent正文hash持久保存；即使客户端令牌存在，也不能把被拒原生正文升为human重试。guarded副本+重启测试通过。非本应用启动的进程来源无法仅凭filesystem判断，当前边界仍需系统级隔离才能完全覆盖。

真实用户已有服务器及本机安装验证8 PASS/0 FAIL，16937ms：17篇bootstrap，本机文件到远端469ms，远端HTTP到本机390ms；临时文档通过revert清理；DSH和Codex经真实模型完成回合；固定Chief1会话。未建立端口转发，使用服务器公网HTTPS/WSS；检查密钥仅由safeStorage读取，不输出。
