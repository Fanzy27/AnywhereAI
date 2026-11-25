# 原生会话与初始化修复（2026-11-22）

## 已实施决策

1. Super Agent 为一条永久会话。Core按设备和agent串行打开，并返回已有会话；客户端不显示新建与归档，总管归档接口明确拒绝。普通Agent保持多会话。
2. 普通Agent点新建时直接使用设备hello声明的默认workspace与保存权限；写租约由设备先获取。被占用时明确报E_WRITE_LEASE_TAKEN，不静默降为只读。用户可结束原会话或从底部菜单选择其他项目。工作区默认根保持用户安装时配置的位置，最近项目只用于菜单，不偷偷改默认根。
3. 工作目录在输入框底部，用固定DSH Menu/Button/Input原语。新建项目在设备默认工作区的projects/目录内；拒绝路径穿越、磁盘根、CLI配置目录，租约使用canonical路径避免symlink形成双写者。改变工作目录打开新会话，原会话内容保留；改变权限仅在空闲时重建原引擎绑定，保留engineRef。活动回合及待审批不允许切换。
4. permissionMode独立于writes租约状态，read/write/full贯穿REST、WS、设备adapter和持久metadata；不会把full降成write。设备将最近成功权限和项目持久保存。
5. 初始化扫描报告实际安装、选择和凭证可用状态。缺少CLI不虚构online；无凭证显示needs_login。用户选择接入时，复制原CLI模型配置与凭证到应用控制的隔离目录，原配置不变；副本凭证存入Electron safeStorage，运行时配置文件0600。Codex优先原生provider/auth，不把全局Anthropic配置套给它。CLI运行HOME、CODEX_HOME、CLAUDE_CONFIG_DIR全部为应用隔离位置。自动测试仅tmpdir；真实用户运行迁移是用户授权操作。
6. 设置中的模型API控制本机DSH及兼容且未导入原生配置的CLI；已导入的普通CLI使用原工具配置。供应商切换后需重新接入才刷新副本。扫描发现凭证字段只表示已配置，不代表服务器一定可达；真正发送失败保留实际错误。

## 来源

DSH UI组件为固定MIT依赖；session/permission/workspace HTTP与WS接线自写，复用原DeviceNode、LeaseStore、HubLink、Core SessionStore。原生CLI配置导入仅读取选定配置文件，不复制聊天历史。未修改AGENTS.md，未commit，不创建SSH端口转发。

## 验证命令

前置独立Node24，系统Node不改：

```sh
export PATH=<SPIKE_NODE24_BIN>:$PATH
cd <REPO>/platform
node desktop/scripts/native-config-test.cjs
cd node && node --test --test-reporter=spec test/workspaces.test.ts
cd ../server/core && node scripts/with-pg.ts -- node --test --test-reporter=spec test/session-defaults.test.ts test/lease.test.ts test/document-sync.test.ts
cd ../../web && npx tsc -p . --noEmit && npm run check:i18n && npm run build
```

已跑：native config隔离导入通过；workspace真实WS 1 PASS/0 FAIL（518.992 ms）；Core singleton/defaults/lease 11 PASS/0 FAIL（1779.177 ms）；文档HTTP/SSE及两个文件副本1 PASS/0 FAIL（2911.991 ms），普通文件到第二副本382 ms。最新完整基线与生产验收另记录，不能用这些子项替代完整验收。
