# Markdown 工作区接线（2026-11-21）

## 1. 实现与来源

Core `docs/vault.ts` 为自写文件同步适配。配置 `AA_VAULT` 为指定普通目录；系统提示告知同一路径，模型使用原生读取、搜索、write/edit/apply_patch。文档逻辑复用现有 `@anywhereai/docs` 和 Core `commit()`，不新增面向模型的窄文档接口。

Core 启动将数据库当前已接受文档写为 `.md` 树，根/各级 `AGENTS.md` 保持原文件名。HTTP commit/revert 成功后原子更新镜像；500ms 扫描外部变化，按 agent 权限校验后建立修订、索引。`.anywhereai-vault-state.json` 保存已接受的文件 hash/revision；`.anywhereai-vault-errors.json` 保留未接受改动的结构化错误。不合规文件原样保留，不伪造已同步。

## 2. 已验证

独立 Node24、tmpdir 下真实 Core/embedded PG/HTTP/WS/文件：

    node server/core/scripts/with-pg.ts -- node --test server/core/test/vault.test.ts

实际 1 PASS / 0 FAIL，1.078 秒。断言 HTTP→文件、原生文件改变先被 E_GUIDE_UNREAD 拒绝、真实 device WS 完整指南读回执→文档写入成功、doc_written 进入真实 session、过时修订冲突、HTTP revert恢复文件、invalid文件保留、目录symlink不能写出工作区。测试进程退出清理。

## 3. 边界与未验证

无可信会话观察的文件编辑使用 `vault-files` agent身份；存在指南时需要已读证据才能接受。文件删除保留错误，删除必须经过用户API；系统文档/核心指南不能由agent直接改。首次已有目录与DB不一致，保留原文件并报冲突，不覆盖。Core更新与文件不同则同样保留冲突；外部同步盘并发及Windows尚未实测。

真实DSH成功读取/编辑的观察桥由runtime负责；`core.vault.observe`是设备内部WS同步协议，非模型工具。带sessionId、reads(path,完整body)、writes(path,body,base_revision)，Core验证会话由该设备拥有，指南body匹配当前版本，再记已读回执。原生读取的大指南必须拼齐已成功返回的窗口，不能只因fs读出了文件就冒充模型读完。部署必须给Core与Chief同一受控Vault路径；桌面本地Core使用用户指定路径。远程设备副本的完整离线冲突合并和CLI工具观察尚未由该单项测试覆盖。

## 4. 设计决策

Markdown是模型和人的编辑介质；Core中的accepted修订保持同步、权限和版本权威，避免未校验的文件直接进入UI。磁盘上invalid/冲突仍可由模型修复。文件扫描不取得human/system权限，不通过把source设sync来绕过指南和审批。macOS系统/tmp别名先canonicalize；工作区内symlink仍拒绝。

## 5. 需要决策

用户已授权记录实现决策。暂不采用扫描目录的atime作为阅读证据，也不自动删除未接受文件。

## 6. 对他人文件的改动

最小追加Core config/boot/commit镜像钩子、Hub WS分发、protocol方法目录、Node内部manager观察方法。未改AGENTS，未commit，无Docker或端口转发。

## 7. 后续验收

运行真实DSH原生文件工具与Core闭环，完整baselines，然后部署同一Vault并验收真实模型文件写回。不能把系统提示含路径等同于链路已通过。
