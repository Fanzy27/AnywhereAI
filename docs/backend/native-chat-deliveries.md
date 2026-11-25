# 原生会话渲染与派活交付（2026-11-21）

## 1. 做了什么与来源

`web/src/features/chat/Transcript.tsx` 依赖固定版本 `@deepseek-ai/dsh-client-ui-primitives@0.2.2-rc.1`（MIT，已登记 NOTICE），使用原生 `MarkdownText` 增量渲染：已完成段落冻结、GFM、代码高亮、TeX、URI过滤。界面仍使用平台统一事件与游标，组件不接管连接或事件事实来源。依赖包把其 Markdown 运行依赖放在 devDependencies，因此 Web 显式固定所有实际 import 的运行依赖，保持全新安装可复现。

问题卡保留真实选项、multi、allowOther、secret；持久问题跨 turn_ended 保留，取消事件会关闭卡片。多选答案沿现有 `Record<string,string>` 协议以 JSON 数组字符串传输，单选仍为选项 id，文本仍为原文；适配器需要根据问题 multi 标记解析。秘密问题用 password 输入，历史显示掩码。

`server/core/src/chief/receipts.ts` 和迁移 `0011_agent_dispatch_receipts.sql` 为自写持久交付接线。agent_send 在设备调用前记录 inputId、requestId、请求来源和ledger intent。工作完成由中枢已落库的 digest 回合及精确 inputId 匹配；completion和answered ledger在同一数据库事务中写入，再把回复写回发起会话。时间线使用稳定 source `(dispatch-receipts, intentId)`，补发重复会被现有session store去重。

## 2. 已验证

先将 `<REPO>/data/spike/dsh-host/node24/node_modules/.bin` 前置 PATH，系统 Node 不改。

| 命令 | 实际结果 |
|---|---|
| `cd platform && npm run build && npm run typecheck` | 全部包退出 0 |
| `cd server/core && node scripts/with-pg.ts -- node --test --test-reporter=spec --test-timeout=180000 test/chief.test.ts` | 18 PASS / 0 FAIL，1381.326375 ms |
| `cd web && node scripts/live-api.mjs` | 54 PASS |
| `cd web && npx tsc -p . --noEmit && npm run check:i18n && npm run build` | 退出 0 |
| `cd platform && AA_BROWSER_TOOLS_MANIFEST=<PLAYWRIGHT_PACKAGE_JSON> node --experimental-strip-types e2e/chat-browser-qa.mjs` | 3 PASS，4757 ms，无 renderer error |

Chief测试使用真实Core/嵌入Postgres/WS和脚本设备；验证连续两条任务分别完成、第一条不提前交付第二条、requester时间线恰好两条、ledger answered各一次、模拟通知未确认后恢复不重发设备命令。浏览器使用隔离Chrome profile与真实Core，验证250增量历史、模型真实只读展示、快照多选/禁止其他/密码输入。

## 3. 未验证 / 已知限制

本记录不把上述UI与Core测试当作真实DSH运行时完整验证。DSH多选适配器、原生审批、动态Bot/分段、模型配置及本地安装由运行时任务单独验证。还没有完成生产服务器派活交付的最新版本验收；没有测量用户真实会话FPS/首字延迟。DSH Markdown语言高亮资源增加bundle尺寸，生产build有大chunk提示；按需语言资源拆分需后续分析。

Chief feed仍是现有进程内ring。已写时间线交付不会丢失；若Core在feed emit与标记delivered之间崩溃，通知可重复出现，消费者需用requestId去重。启动时恢复匹配已完成的任务并补通知，不重新执行任务。

## 4. 设计决策与原因

1. 原生Markdown渲染复用DSH组件，平台仍拥有seq/SSE/多设备事实来源，避免引入第二套会话状态。
2. 派活完成以inputId+中枢seq回合窗口匹配；不比较服务器派活时间与设备receivedAt，设备时钟偏差不能阻止真实交付。
3. completion与answered ledger事务化；requester时间线异步可重复补发，稳定source去重。故障不能把一次派活变成再次执行。
4. 普通用户会话可作为显式from_session接收交付；默认reply_to chief只有唯一可识别的super会话时自动绑定。多总管情形不猜测目标，须显式来源。

## 5. 需要决策

用户已授权必要设计自行决策并记录，本轮无需额外确认。多选传输沿当前协议兼容方案，未来若公共API改为数组值，应版本化而非同时接受含糊字符串。

## 6. 对他人文件的改动

除了本任务新增文件，最小改动涉及protocol persistent往返、Web snapshot/答案/事件显示、Chief工具/ledger/service/digest通知和相关测试。没有修改AGENTS.md，没有commit，没有创建端口转发，没有改变服务器服务配置。

## 7. 下一步

先让各运行时把原生问题/审批和multi编码接全，再使用真实DSH+隔离provider+真实Core触发审批和文件读写；完成完整baselines后部署服务器验收，并独立测量长流式UI耗时。

## 2026-11-22：普通会话摘要与任务交付唤醒分开

普通设备上线/离线、普通 Agent 回合完成等活动继续由 Core 更新会话、摘要与看板，供 Super Agent 主动查询；这些活动不触发新的总管模型回合。桥接仅接受 `kind:'turn_done'`、`details.receipt:true`、`details.replyTo:'chief'`，并同时含有效 `requestId` 和明确匹配本总管平台会话的 `recipientSessionId` 的任务交付。发给用户的回执、其他总管的 recipient、总管自己的完成事件不唤醒本总管；缺少明确接收方的回执不猜测路由。

WakeQueue优先使用Core全局ledger `intentId`，再兼容旧版的 `(requestId,recipientSessionId,workerSessionId)` 作为回执去重标识；不同actor重复使用相同requestId不会被新版本误合并。Core重启恢复可能产生新的feed id，同一任务交付不会因此在当前桥接生命周期重复启动模型。事件游标依然使用feed id，二者用途独立；进程重启后内存去重集合重建，持久时间线交付则继续由Core的source key保证不重复。

来源：现有 receipt/ledger/Core digest 接线复用；Bridge 筛选与回归测试自写，无上游修改。更改不关闭 digest 维护，也不删除 Core 的事件轮询 API；只是收窄实际注入总管消息的条件。未知事件不会以“防丢失”为由直接启动模型。

独立Node24验证：`cd agents && npm test && npm run typecheck && npm run build`，46 PASS/0 FAIL，7015.647ms（初轮；下文追加最终检查），类型和构建退出0。`cd server/core && node scripts/with-pg.ts -- node --test --test-reporter=spec test/chief-wake-policy.test.ts`，1 PASS/0 FAIL，2222.911ms。该项使用真实Core/嵌入PG/REST/设备WS/Chief SSE：普通回合摘要仍通过agent_digest可读、0唤醒；明确派活完成时间线交付1次、唤醒1次；模拟恢复同回执新feed id后仍1次。临时PG结束，无残留进程。未由此证明生产已更新或真实模型接收，生产打包由集成任务处理。

追加intentId防不同actor requestId撞号后，最终 `agents npm test` **47 PASS/0 FAIL，6592.584ms**；typecheck/build退出0。Core `chief-wake-policy.test.ts + chief.test.ts` **19 PASS/0 FAIL，2006.836ms**，Core typecheck/build退出0。intentId仅为既有账本的非秘密标识，没有新增网络接口或改变digest维护。
