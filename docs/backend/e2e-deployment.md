# 真实接线、修复决策与服务器部署

2026-11-20。用户在首轮缺陷报告后明确授权跨包修复、前后端接通、服务器部署及自主设计决策。本次不提交、不修改 AGENTS.md；请 lead 更新看板。完整 PASS/FAIL 与最小复现见 [E2E 报告](../../e2e/REPORT.md)，首轮证据保留。

## 接线与范围

本机与远端共用 e2e/smoke.mjs 的 33 项严格检查。远端 core 使用真实 embedded PostgreSQL 16 + bootCore，经 SSH 本地转发与本机真实 DeviceNode/Web 源码连接；业务只走真实 HTTP/WS/SSE。唯一业务 fake 是 Claude CLI，stream-json 与 can_use_tool 仍由现有 fixture 实现。

完整 DSH 插件 host 没有启动；按获准 fallback，真实 agents hub-client / BoardInjector / SSE / MCP descriptor 连真实 core。不能把这个结果写成 DSH transport 或真实模型验证。

## 修复决策

1. 答案重放以 durable answer_ledger 为准，先检查相同 key 和参数，再检查当前 pending/在线状态。成功 key 在 app_resolved 后仍返回先前结果；不同 key 的第二次回答 409；unknown outcome 继续要求核对、不自动重试。
2. 节点无显式幂等键的 RPC 缓存按 WebSocket 身份与 request ID 组合。显式键跨重连保留，向 core.call.settled 报告原始显式键；连接内部键不充当线上幂等键。
3. session_digest_head 新增 device_digest_seq，独立于 last_event_seq。每页先幂等 ingest，再持久化设备游标；失败时可安全重拉。单会话 pull 排队，设备 hello/reconnect 依次补拉已有会话；失败记录稳定 code，在下一次重连重试。
4. 节点根回合 turn_ended 使用其持久摘要账本的 turn ordinal，timeline 与 digest 共享；子智能体事件不进入根摘要。离线 ledger-only 回合与随后在线回合都保留，不能通过同 turn 冲突丢掉后者。
5. 持久 embedded PG 检查 PG_VERSION，已有库跳过初始化，密码原子保存为 0600 并复用。持久模式开启 WAL/fsync；max_connections=30、shared_buffers=64MB。临时测试才关闭 fsync。已有集群缺密码文件时明确拒绝启动，避免破坏数据。
6. 实时新建会话显式选择 cwd 和读写权限；写模式空 cwd 禁止。归档以 core 确认为准。隐藏标签页恢复沿原 cursor 重新取得 ticket。切换凭证立即隔离实时缓存，旧请求不能覆盖新连接视图，实时列表不落持久缓存。
7. Agent ID 是设备内标识：UI 用 deviceId:agentId 关联列表/会话，REST 请求还原原始 Agent ID。同名 Claude 设备不会关联旧设备会话；回归断言两个设备相同 native ID 映射不同。
8. 服务器只运行本机构建的产物和钉死 runtime 依赖，不编译、不用 Docker。embedded PG Linux binary 包的 hydrate-symlinks.js 必须执行；其余安装脚本跳过。发布目录 755 供 nginx 读取静态资源，状态/凭证仍 0700/0600。
9. core 与 nginx Web/API 只监听 127.0.0.1:8787/8788，客户端经 SSH 到本地 18788，同源 HTTP/WS/SSE；避免公网明文凭证。nginx access log 只记 method/$uri/status，排除查询 ticket；此入口 error log 禁用，诊断由 core 的结构化脱敏日志负责。

## 部署布局

| 位置 | 用途 |
|---|---|
| /opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin | 独立 Node 24，官方下载 SHA256 已核验 |
| /opt/anywhereai/releases / current | 编译产物 / 当前 release 软链接 |
| /var/lib/anywhereai/home / data | 专用 anywhereai 用户 HOME / 持久状态与内嵌 PG |
| /etc/anywhereai/core.env | 0600，管理员令牌和 core 配置 |
| /etc/anywhereai/client.json | 0600，REST 配对生成的 read+write client token |
| /etc/systemd/system/anywhereai-core.service | 独立 service，非 root、ProtectHome、内存约束 |
| /etc/nginx/conf.d/anywhereai.conf | 独立私有同源入口，不替换原站点 |

系统 Node 22 保留。已有笔记同步、nginx 站点和相关端口未修改；无需移动笔记存储。AnywhereAI service 开机自启，MemoryHigh=550M、MemoryMax=700M。

## 构建与部署命令

从 <REPO>/platform 执行，<SSH_TARGET> 指用户提供的服务器登录目标。命令不内嵌令牌：

~~~sh
export PATH="<SPIKE_NODE24_BIN>:$PATH"
npm run build
(cd web && npm run build)
AA_RELEASE=$(node ops/build-release.mjs --web)
tar -czf "$AA_RELEASE.tar.gz" -C "$AA_RELEASE" .
scp "$AA_RELEASE.tar.gz" ops/install-release.sh ops/bootstrap-admin.mjs \
  ops/provision-client.mjs ops/anywhereai-core.service ops/nginx-anywhereai.conf \
  <SSH_TARGET>:/opt/anywhereai/
~~~

远端先建立 anywhereai 系统用户、专用目录，安装并校验独立 Node 24。解压至新的 release，再执行（实际 basename 用打包输出替换）：

~~~sh
bash /opt/anywhereai/install-release.sh <ABSOLUTE_RELEASE> \
  /opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin
/opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin/node /opt/anywhereai/bootstrap-admin.mjs
install -m 644 /opt/anywhereai/anywhereai-core.service /etc/systemd/system/anywhereai-core.service
install -m 644 /opt/anywhereai/nginx-anywhereai.conf /etc/nginx/conf.d/anywhereai.conf
nginx -t
systemctl daemon-reload
systemctl enable --now anywhereai-core
systemctl reload nginx
/opt/anywhereai/runtime/node-v24.22.3-linux-x64/bin/node /opt/anywhereai/provision-client.mjs
~~~

runtime-package-lock.json 是专用部署依赖锁，与根 lockfile 独立。install-release.sh 执行 npm ci，再仅恢复 PG binary 链接，无原生编译。

本机入口：

~~~sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:18788:127.0.0.1:8788 <SSH_TARGET>
~~~

打开 http://127.0.0.1:18788/，设置 › 服务器填写 /，使用 /etc/anywhereai/client.json 的 clientToken。令牌只在私密配置和用户 TokenStore 内，禁止发到文档/聊天。测试 headless profile 已清理，浏览器验收不会配置用户正在使用的 profile。

## 运维与回滚

~~~sh
systemctl status anywhereai-core
journalctl -u anywhereai-core -n 50
curl --noproxy '*' http://127.0.0.1:8788/healthz
systemctl restart anywhereai-core
~~~

停服务用 systemctl stop anywhereai-core，保留 data；发布回滚先验证迁移兼容，再将 current 指向已验证的上一 release、重启。不要删除密码或重新初始化现有 PG。备份在停服务后打包 /var/lib/anywhereai/data 与私密配置，恢复时保持权限；不要直接复制正在运行的 PG data 充当一致性备份。

## 已知边界

未验证真实 Agent CLI/登录/网关模型、pgvector、完整 DSH host/MCP transport。服务器未安装 nodejieba，采用已有子串搜索回退；不冒充中文分词已部署。单实例 Chief event ring 重启会 gap，客户端仍须处理已有协议；未做多实例。旧设备丢失/重置摘要文件、账本容量剪裁后的历史完整性，以及海量会话重连补拉吞吐没有本轮验证。
