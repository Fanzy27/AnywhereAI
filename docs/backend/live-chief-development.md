# 真实总管与会话渲染联调（2026-11-21）

## 实现与来源

总管是服务器常驻 DSH 0.2.2-rc.1 + DS-Bot 0.3.8 Chief。`agents/runtime` 为自写编排，依赖原有运行时；`anywhere-bridge` 在 Chief 作用域挂 MCP、注入有变化的看板并通过 SSE 唤醒。事件经真实 DeviceNode 的同一条认证 WebSocket 上报，Core 分配持久 seq。没有把普通 Codex 当总管。

Codex 使用 app-server JSON-RPC，Claude 使用 stream-json + can_use_tool；新增投影参考 DSH / DS-Bot 及 Codex 0.167 原生类型。Linger 仅阅读研究（额外限制许可证），没有复制代码。前端仍为平台 React 界面：已完成消息 memo、Rich 文本 memo、滚动更新按动画帧合并、历史分页按钮；实时输入框显示当前实际运行时配置，未接线的模型、权限与压缩控件不伪造效果。

## 决策记录

1. 用户自配模型提供方是 v1.3 原设计能力，不属于偏离设计。生产总管使用用户指定的 DeepSeek 官方 API；官方 `/models` 返回实际 id `deepseek-flash`，DSH 显示名称为 V4.1 Flash。服务器密钥只存受保护的配置，日志不记录。
2. 遵守用户“不要端口转发”：本轮无新增 SSH 转发、无公网监听。Core、Web、DSH 管理服务均监听回环地址。服务器测试通过既有 SSH 执行远端 HTTP；本机测试起隔离本地 Core。旧转发脚本已移除。
3. Chief 可能在插件挂载前已存在，必须在接收用户工作前确认 MCP 工具可见。启动时显式解析 Chief、挂载并验证 `agent_list`。pre-step 等待受时限保护的 MCP 挂载。
4. 常驻 Agent 明确选择 `eagerResume`，设备重启后主动绑定既有会话观察器；普通 CLI 保持按需恢复。否则事件唤醒的模型回复会只留在 DSH，无法回到平台。
5. 摘要拼接增量原样追加，不在每个 token 之间插入空行；保留工具之后的最终回复规则。
6. `task_accept` 成功后发 `task_done`；此前虽有事件枚举，实际没有触发点。以实际任务验收事件验证自动唤醒。
7. 文档工具固定 Agent 权限；完整连续读过同一版本的指南才获得读取记录。分页十分钟过期、跳页、跨 token 均不得授予权限。所有写入仍走单一 commit 管线，不允许模型伪装 human/system。

## 已验证

- 阿里云直接请求 DeepSeek 官方 OpenAI 与 Anthropic 两种接口成功，真实模型回复成功。
- Chief 真实调用 `mcp__anywhere__agent_list`，调用、工具结果和完成回复进入可分页 timeline。
- Chief 实际调用 doc_list、doc_read、doc_write，创建连通验证文档 revision 1；用户接口按 changeset revert 后恢复为不存在，revision 2 留存。
- 重启 Core 和 Chief 后，已有会话被主动恢复；task_done 自动唤醒回复进入相同平台 timeline。
- 运行时监听检查：没有新增对外监听，没有旧反向模型隧道监听。fast-note-sync 与 nginx 正常。
- 全链路 smoke：33 PASS / 0 FAIL，14.716 秒，946 条捕获日志无发行凭证；临时 PG/fake CLI/worker 全清理。
- 最终 Core 158 PASS / 0 FAIL，21.335 秒；Node 56 PASS / 1 SKIP / 0 FAIL，9.339 秒；Protocol 158 PASS，0.396 秒；agents 30 PASS，6.163 秒。
- Web tsc、i18n、build 退出 0；live-api 53 项，live-integration 23 项通过；隔离 Chrome 检查真实空状态无虚构 Agent/会话，测试会话的历史分页及真实运行时只读显示通过，无 renderer error（3.557 秒）；桌面 smoke 21/21。
- 14,400 字符的 Rich 文本 SSR 渲染 60 次共 174ms（服务器渲染微基准，不能替代浏览器帧率测试）。

## 仍未完成

- Chief 的原生 ask_user/审批卡尚未桥接统一 answers；不可宣称手机批准总管工具已完成。
- 多个 Chief 会话当前绑定单个 DS-Bot Chief 实例，第二个并发会话被明确拒绝。
- Chief 文档写入 changeset 尚未关联其平台会话 doc_written 卡；正文及修订写入/撤销已验证，卡片仍需可信运行时关联。
- 模型提供方首启/桌面配置已有真实测试；每个服务器 Bot 独立模型的用户设置界面尚未完整联通。
- 本轮未在用户当前窗口做长流交互帧率测量。生产服务器与本机直接设备互通需要用户允许的 HTTPS/VPN 入口；本轮不创建转发。
- Windows/Linux 桌面、正式签名安装包、pgvector、真 fork、跨设备派活到在线真实 CLI 尚未本轮重验（本机 CLI 已离线；假 CLI 全链路已验证）。

不 commit、不编辑 AGENTS.md；新增 agents/e2e 包未加到根 workspaces，需 lead 后续统一入口。

## 2026-11-21 原生会话与文档工作区修复（实施记录）

本轮按用户最新要求推进，不能用此前的部署快照证明最新代码已发布。没有编辑仓库 AGENTS.md，没有 commit。

决策：文档交互回到真实 Markdown 工作区，模型系统提示给出 `AA_VAULT`，使用 DSH/CLI 原生文件工具；Core 保留校验、修订、同步和审批的统一事实来源。原有 `doc_*` MCP 接口作为兼容入口保留，不再是模型唯一阅读入口。文件与校验接线的最终验收另列，系统提示本身不能证明同步已完成。

前端直接依赖 MIT 的 `@deepseek-ai/dsh-client-ui-primitives@0.2.2-rc.1`，复用 `MarkdownText` 的增量块缓存、GFM、代码高亮、TeX 和安全 URI 处理，第三方依赖补齐并钉死版本，NOTICE 登记。平台保留已有单调 seq/游标恢复和任务树；Linger 只读参考其会话状态、审批卡及多人消息呈现，不引入其服务端数据模型。

DS-Bot 的非阻塞 ask_user 会在回合结束后仍等待回答，所以协议增加 `persistent:true`，turn.end 仅结束流，不让这种问题卡过期。快照按所有仍待处理的 requestId 查询真实 request；不能只扫描最近历史窗口，否则跨长回合提问会丢选项。前端多选提交沿用 string-map 协议，值是 JSON 字符串数组；单选仍为原生选项 id，自由文本仍为原文。`allowOther:false` 隐藏自由选项，secret 输入用密码控件，历史显示遮罩。节点答复按真实 idle/running 返回状态。

总管 `agent_send` 为每次接收的 inputId 建持久 dispatch 记录，结束时按真实 user_message/inputId 所在 digest seq 窗口匹配交付；不依赖设备时间早于服务器时间。completed 状态与 answered 账本在同一事务，发起会话 message 回执通过稳定 source 去重。恢复只补交付通知，不重发工作。多个排队输入不能被同一回合误判全部完成。回执摘要进入 Chief 看板，便于 feed 重启缺口后核对。Chief feed 仍是进程内 ring，通知在 Core 崩溃窗口可能重送，持久会话回执不会重复；不能声称 exactly-once 模型唤醒。

文档 doc_written 变成真实会话修订回执，打开文档和撤销均走 HTTP 后端。streamed 写入刷新本地已接受数据；用户尚有未同步修改时保留并显示冲突。总管工具来源的完整 session 可信绑定还需跟 runtime 的多会话权限一起验证，不能以模型自由填写 from_session 当成安全身份。

已验证（独立 Node 24，所有自动测试使用隔离临时目录，无系统 Node 修改）：

| 检查 | 实际结果 |
| --- | --- |
| root build / typecheck | 退出 0 |
| docs / protocol / core / node 完整测试（当时源码） | 88 / 159 / 160 / 56 PASS，node 1 SKIP；0 FAIL；分别 0.124 / 0.308 / 19.632 / 9.302 秒 |
| 新增 pending card window + receipts 定向集成 | 32 PASS / 0 FAIL，2.536 秒 |
| Web tsc / i18n / build | 退出 0；DSH 引入后打包 chunk 体积警告存在 |
| Web live-api | 54 checks passed |
| 真实 Socket E2E | 33 PASS / 0 FAIL，14.737 秒，926 captured logs，密钥原值命中 0；清理检查通过 |
| 生产 Web + Core + embedded PG + WS/SSE，隔离 Chrome | 4 PASS / 0 FAIL，总 11.152 秒；长流 180 段，391 帧间隔样本，P95=16.7ms/max=99.9ms，已完成 DOM 块保留、GFM/TeX 正常、危险链接 0、renderer error 0 |

命令：从 platform/ 前置 `<SPIKE_NODE24_BIN>`，`npm run build && npm test && npm run typecheck`；`cd web && npx tsc -p . --noEmit && npm run check:i18n && npm run build && node scripts/live-api.mjs`；`node e2e/smoke.mjs`；`AA_BROWSER_TOOLS_MANIFEST=<TOOLS_PACKAGE_JSON> node e2e/chat-browser-qa.mjs`。浏览器结果在 `e2e/browser-results.json`，模型回复是脚本化数据；该测量证明 UI 的真实流式链路，不代表提供方首字延迟或其他平台性能。

服务器只读检查：Core/Chief/FNS/nginx active；Core/Web 为回环监听；没有 18899 旧模型转发。最新 Vault、DSH 原生请求、多 Bot 与桌面 API-first 助手仍须独立实际联调后更新，前一轮测试数字不冒充这些新能力已验收。

## 晚间部署与最终验收

Core/Web发布切换至`native-vault-nov21`，Chief同名runtime更新。Core和Chief同一`AA_VAULT=/var/lib/anywhereai/vault`，由单独共享组控制；父目录仅给Chief穿越ACL，数据库仍不可读。首次实测发现父目录0700及systemd UMask屏蔽组权限，已修复，并加入`ops/configure-vault.sh`；Core原子镜像显式0660，原生工具创建者在指定Vault内赋组读写后再同步。`apply_patch`依canonical changes列表接入观察。最终真实模型新建文档0660，HTTP修订1，doc_written seq2306；changeset撤销成功，未保留测试正文。

服务器真实原生提问完整往返4.367秒：问题真实options/persistent进入快照，首答202，立即新键重复409，同键重放202，app_resolved一次，模型“答案已收到”。生产独立只读检查6 PASS，142ms；原生新建文件验收初次误用limit1000超过API500上限，修正合法快照后确认doc_written，此错误为验收脚本问题，未放宽API。

最终基线：Core163/node56+1skip/protocol159/docs88全部0fail；agents42 PASS；Web56纯API/23真实HTTP集成，tsc/i18n/build通过；CLI smoke33PASS15.385s；DSH原生9PASS12.439s；桌面9PASS21.868s，包含完整native文件→WS→Core/修订/时间线；浏览器4PASS17.509s，423帧P95=16.7ms/max16.8ms，零renderer error。完整总耗时含各测试启动清理；阶段数字以对应输出为准，不相加为整轮墙钟。

仍需明确：纯DSH根会话完整subagent/workflow启用、长Bot自然分段/跨设备message_bot真实交付、服务器提供方管理UI、全部CLI原生文件观察与远程Vault离线冲突合并、签名桌面安装/Windows/Linux、原生钥匙串实机验收。本轮给模型的原生工具支持DSH Bot协作与既有CC/Codex流/审批，不能声称所有接入runtime已100%原生覆盖。
