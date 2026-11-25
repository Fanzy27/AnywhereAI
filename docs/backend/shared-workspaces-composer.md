# 共享项目目录与会话输入区（2026-11-22）

## 决策与行为

按用户最新要求，同一设备的同一目录允许多个Agent、同一个Agent的多个会话同时工作并保留写权限。取消目录排他锁，保留每会话独立的访问授权记录；停止/归档/断线超时只释放该会话记录，不影响其他会话。设备V1租约文件自动加载为V2共享授权。Core迁移0017去除device+cwd唯一索引，保留session+cwd唯一索引。旧设备仍可返回排他错误，Core保留旧协议兼容错误处理；新版本不主动拒绝共享目录。

普通文件可以由多个Agent同时修改，平台不再给整个目录加互斥锁。文档Vault的accepted修订仍由Core commit校验并以base_revision保护；多方改同篇文档会保留冲突。原生项目文件遵循各CLI本身的处理逻辑，不承诺文件级自动合并。

输入区按用户参考图：上方灰色设备/项目栏；项目菜单顶部搜索、最近目录、当前勾选、底部新建项目与不在项目中工作；下方圆角白输入框，左下附件加号及权限，右下真实模型与发送/停止。复用现有DSH按钮/菜单材料及原生事件渲染，布局自写。不伪造模型或未提供能力。

“不在项目中工作”不等于只读：会话noProject=true，运行cwd仍为设备默认workspace，权限沿用户选择，UI不显示命名项目。项目切换保留原会话，创建独立会话。Super Agent仍一条永久会话。

## 来源与修改范围

Node LeaseStore/Core lease mirror是现有模块自写改造；protocol noProject及metadata迁移自写；Composer/WorkspaceControl沿原有DSH原语与用户参考图适配。未编辑AGENTS.md，未commit。全程Node24，测试tmpdir/内嵌Postgres，无Docker，无转发通道。

## 验证

```sh
export PATH=<SPIKE_NODE24_BIN>:$PATH
cd <REPO>/platform
npm run build && npm run typecheck
npm test --workspace=@anywhereai/node
cd server/core && node scripts/with-pg.ts -- node --test --test-reporter=spec test/shared-workspace.test.ts test/lease.test.ts test/store.test.ts
cd ../../web && npx tsc -p . --noEmit && npm run check:i18n && npm run build
```

实际输出及生产验收在e2e/shared-*日志与本报告最终验收追加记录。不能由历史排他租约测试通过推断共享目录行为。
