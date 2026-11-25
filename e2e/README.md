# AnywhereAI real-socket E2E smoke

右侧工作区的完整原生验收（真实 Web 构建、隔离 Electron 浏览器宿主、core、内嵌 PG、DeviceNode、PTY；仅未使用的 Agent 用 scripted adapter）：

~~~sh
# 在 platform/；PATH 已前置独立 Node 24
npm run build
npm --prefix web run build
AA_BROWSER_TOOLS_MANIFEST=<安装的playwright-core目录>/package.json \
  node --experimental-strip-types e2e/workbench-native-smoke.mjs
~~~

该脚本使用隔离测试存储传入临时令牌，避免 macOS 测试实例要求真实钥匙串授权；加载生产 `web/dist` 和正式浏览器宿主实现，终端/文件请求仍经真实鉴权 HTTP、设备 WebSocket。验证文件浏览、键盘输入、终端切标签保活、浏览器权限隔离以及关闭资源清理。所有配置、数据、数据库位于 `os.tmpdir()`，没有模型请求或端口转发。

包名 @anywhereai/e2e，private，未加入根 workspaces、未更改根 package/lockfile。请 lead 决定是否接入根测试入口。无需在此目录 npm install。

从 AnywhereAI 仓库根执行本机完整检查：

~~~sh
export PATH="$PWD/data/spike/dsh-host/node24/node_modules/.bin:$PATH"
node --version                         # v24.22.3，系统 Node 22 不变
cd platform
npm run build
node --experimental-strip-types e2e/smoke.mjs
~~~

其他机器用独立 Node 24 的 bin 替换 PATH 前缀。要求 platform/web 已锁定依赖安装完成。脚本内 esbuild 使用 write:false，经 data URL 导入 web 源码，不需要 tsx。

同一个 harness 跑远端 core、本机节点和 Web 客户端：

~~~sh
AA_SSH_TARGET=<SSH_TARGET> \
AA_REMOTE_RELEASE=/opt/anywhereai/current \
node --experimental-strip-types e2e/smoke.mjs
~~~

远端 release 需按 [部署说明](../docs/backend/e2e-deployment.md) 安装。remote-core.mjs 以 anywhereai 用户从 os.tmpdir 创建独立 PG/HOME/data；真实 API 走 SSH 端口转发。stdin/stdout 仅控制故障注入、查询测试观察点和关闭，不挂 HTTP 测试路由。启动失败与结束均关闭远端控制器、PG及临时目录；测试隧道关闭。生产服务和用户使用的独立入口隧道保留。

smoke.mjs 打印 33 行 PASS/FAIL、耗时和总表；退出 0 才是全通过。results.json / results-remote.json 是最后脱敏输出；results-before.json / results-remote-before.json 与 REPORT-before.md 保留修复前证据。最终报告见 [REPORT.md](REPORT.md)。故障不降级为 PASS。

来源及接线：

- smoke.mjs 自写编排，参考 web/scripts/live-integration.mjs、node/test/e2e.test.ts；真实 startEmbedded + bootCore、DeviceNode、Claude adapter、Fastify REST、WS/SSE；Web client/stream/answers/timeline/docBackend/docSync 全部从源码内存打包。
- device-worker.mjs 自写隔离实际节点；IPC 仅控制/观察，业务走 WS。token/outbox/lease/digest 均真实实现。
- fake-cli.mjs 导入 node/test/fake/fake-claude.mjs，原 stream-json / can_use_tool / control_response 保留；工具结果后增加 final:approved，验证最终回复唯一摘要；SLOW 回合延长以覆盖 WAN 故障注入。
- remote.mjs / remote-core.mjs 为自写 SSH transport，复用同一个 smoke 和全部断言。
- agents 场景使用真实 hub-client/BoardInjector/SSE/mcpServerConfig，对真实 core HTTP/MCP 调用。无第三方源码拷贝。

隔离：每轮全部 PG/data/HOME/Claude/Codex/DSH/cwd/state/vault/shell 在 os.tmpdir；环境白名单禁止继承实际模型凭证。真实 terminate WS、丢一次提交后 append ACK、暂停真实 SSE response 触发慢消费者断开。按 source 与 seq 断言事件恰好一次、密集顺序；按全部发行 token/code/ticket/approval/PG password 扫描捕获日志。清理按本轮目录/进程身份检查，不能误杀其他测试。

补充浏览器验收（独立 headless Chrome，不使用用户 profile）：

~~~sh
# 在 temp tools dir 安装 playwright-core@1.58.2 后把路径写入此忽略文件
printf '%s\n' '<TEMP_TOOLS_DIR>' > e2e/browser-tools-path.txt
# 0600 测试凭证只留 tmp；此 helper 不输出令牌内容
node ops/local-test-credentials.mjs <SSH_TARGET> > e2e/private-session-path.txt
AA_E2E_BASE_URL=http://127.0.0.1:18788 \
AA_E2E_CREDENTIALS_FILE=$(cat e2e/private-session-path.txt) \
node --experimental-strip-types e2e/browser.mjs
~~~

browser.mjs 当前 Chrome 路径适用于 macOS，其他系统需替换 executablePath。真实 UI 设置连接、新建写会话、发送、审批、迟到快照、最终回复、归档释放租约；输出 browser-results.json 与无凭证截图 screenshots/remote-chat.png。worker/CLI/browser/temp 均清理，吊销本次设备令牌。辅助 persistence.mjs 同样取上述 base/credentials，再设置 AA_SSH_TARGET，验证 systemd restart 后鉴权、文档正文/修订、会话元数据与 PG 密码保持。

完整 smoke 退出后跑基线：

~~~sh
npm test --workspace @anywhereai/core
npm test --workspace @anywhereai/node
npm test --workspace @anywhereai/protocol
cd web && npx tsc -p . --noEmit
~~~

未覆盖：真实 Claude/Codex 登录/模型、pgvector、DSH host/Cordis 生命周期与 DSH MCP transport。实际 Claude adapter 未声明 snapshot/fork；snapshot 请求明确返回 digest 降级，fork 明确 E_FORK_UNSUPPORTED，均断言目标 timeline/lease 不改变。

## 首次安装验收

前置独立 Node 24，从 platform/ 运行：

    node --experimental-strip-types e2e/onboarding.mjs
    node --experimental-strip-types e2e/setup-docs.mjs
    node e2e/desktop-setup.mjs
    cd web && node scripts/first-run-integration.mjs

桌面测试需构建 web/core/node 和 Playwright/Electron；tmpdir 临时入口在 main 加载前注入隔离加密存储，不访问系统钥匙串。AA_TEST_MAIN/AA_TEST_RESOURCES 可指向 app.asar 主文件和 Resources，检查打包资源；不把替身视为原生钥匙串验证。

服务器首启 UI：AA_E2E_UI_URL 指向同源 Web/API、AA_E2E_CREDENTIALS_FILE 为 mode0600 临时凭证文件，运行 node e2e/onboarding-browser.mjs。PW_PATH 指包含 Playwright 的 package.json，使用隔离 Chrome profile。输出 onboarding-browser-results.json 和 screenshots/onboarding-*.png。

打包在目标 OS/arch 准备 runtime：cd desktop && npm run runtime。生成锁文件由维护者运行 node scripts/runtime.mjs --lock。Mac arm64 开发包：node_modules/.bin/electron-builder --dir --mac --arm64。正式签名、公证与其他平台另行验收。

钥匙串失败路径（不加载 Electron，不访问原生钥匙串）：

    node e2e/secure-storage.mjs

包含 native 可用性/加密抛错、不可解密密文、退出清理、web setHub 不伪报成功。desktop-setup 另用不可用存储替身验证真实 Electron 窗口的提示与无 PG 启动；所有替身仅由测试入口注入。首次启动的最终结果与未验证范围见 [FIRST-RUN-REPORT.md](FIRST-RUN-REPORT.md)。

## 真实 Core 下的对话界面补充检查

不需要服务器转发；在隔离临时目录启动真实 Core/embedded PG 和仅回环的静态 UI，使用独立 headless Chrome 验证空状态、真实模型显示、历史分页、持续长流的帧间隔和DOM块稳定性、GFM/TeX安全渲染、真实多选问题的迟到快照和WS答复、renderer 错误。设置 `AA_BROWSER_TOOLS_MANIFEST` 指向装有固定版 `playwright-core` 的 package.json（工具依赖不加入根 workspace）。

```sh
export PATH="<SPIKE_NODE24_BIN>:$PATH"
(cd web && npm run build)
AA_BROWSER_TOOLS_MANIFEST=<TOOLS_PACKAGE_JSON> node e2e/chat-browser-qa.mjs
```

这是隔离自动化浏览器测试，不控制用户正在使用的浏览器。测试设备通过真实配对与WebSocket送入脚本化事件，前端使用真实ticket/SSE/answers HTTP；不声称这项就是实际设备CLI/模型回合验证。结束后浏览器、PG、HTTP 服务与临时目录全部清理。

## 真实 DSH 原生链路

    AA_DSH_INSTALL=<PINNED_DSH_INSTALL> node --experimental-strip-types e2e/native-runtime.mjs

`AA_DSH_INSTALL` 是携带 DSH 0.2.2-rc.1、DS-Bot 0.3.8 与提供方插件的安装闭包（桌面 runtime 也可用）。测试在 tmpdir 启动真实 Core/embedded PG、DeviceNode、DSH/DS-Bot和假模型服务；覆盖多选问题、即时重复答案409、幂等重放、原生目录审批拒绝、连续seq、原生读指南/write文件→Core修订→时间线以及所有进程清理。模型只有本地脚本响应，不使用真实Key。实际运行输出见 native-integration.log；生产独立检查见 native-production-results.json。

## 信息源接收和浏览器验收

只启动临时 Core/embedded PostgreSQL、回环静态 Web 和隔离 headless Chrome，不创建服务器端口转发：

```sh
export PATH="<SPIKE_NODE24_BIN>:$PATH"
(cd web && npm run build)
AA_BROWSER_TOOLS_MANIFEST=<TOOLS_PACKAGE_JSON> node --experimental-strip-types e2e/sources-browser-qa.mjs
(cd server/core && node scripts/with-pg.ts -- node --test --test-reporter=spec --test-timeout=45000 test/sources.test.ts test/source-bridge.test.ts)
```

浏览器 6 个具名断言：侧栏替换/空态、一次令牌、新建和刷新、ChatLab 导入去重、暂停/轮换、手机布局、确认删除。结果 `sources-browser-results.json`，截图 `screenshots/sources-{desktop,mobile}.png`。桥测试真实等待一次 30 秒文件变更轮询，不读取微信数据库，不使用第三方账号。

远端更新后用 SSH 执行服务器回环 HTTP 验收，凭据仅由服务器读取，创建的合成测试来源最终删除：

```sh
ssh <SSH_TARGET> '/opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin/node --input-type=module' < e2e/sources-remote-check.mjs
```

该检查证明服务器已发布的真实 API/Web，不证明本机设备通过公网直接接入；无 HTTPS/VPN 入口时不额外转发。
