# DSH 渲染、完整历史和总管唤醒交付（2026-11-22）

## 1. 做了什么（来源）

- `web/src/features/chat/Transcript.tsx`、`chat-ext.css`、`lib/agentEvents.ts`：参考并适配 DSH MIT `TurnProcessNodeView`、`TurnTailNodeView`、`ReasoningRow`、`ChatView`。完成回合标题/细分隔线、分析行、工具行为摘要、间距及单条页脚；模型状态仍保留但正文不显示；长正文取消截断。`dsh-turn-flow-alignment.md`记录复用边界。
- `web/src/lib/api/fullHistory.ts`、`features/live/useLive.ts`、`pages/chat/index.tsx`：自写自动取齐所有保留事件，逐页schema验证，导航取消，快照取历史期间保留高于水位的实时尾部；删除“加载更早”接口及按钮。后端分页保持，避免单响应无界；用户无需分页操作。
- `packages/protocol/src/native-question.ts`、`web-bridge.ts`、`agents/runtime/projector.mjs`：解析原生DS-Bot `answer_to_pending_question`，旧历史和新记录均显示问题及答案，不作为新的用户气泡；callId关联已有卡，重放不生成第二张；secret保留。Node与Core摘要跳过该控制记录。
- `agents/src/bridge.ts`、`events.ts`：只对明确发给Chief的派活完成receipt发起模型唤醒。普通回合、设备、审批事件只维护Core摘要与看板。intentId用于恢复回执去重。不是关闭摘要维护。
- 新增协议、运行时、完整历史、Core唤醒回归；未commit，未修改AGENTS.md，未新建SSH端口转发。

## 2. 已验证（实际输出）

所有命令前置 `<SPIKE_NODE24_BIN>`，系统Node不改，自动测试使用临时目录。

| 命令 / 检查 | 实际结果 |
|---|---|
| `npm run build && npm run typecheck` | 所有workspaces退出0 |
| `npm test` | docs88、protocol162、Core180、Node59 PASS+1 SKIP，0 FAIL；耗时152.8/397.4/85169.0/11121.1ms |
| 最后追加重复控制/secret断言后 `npm test --workspace=@anywhereai/protocol` | 163 PASS/0 FAIL，372.4ms |
| `cd agents && npm test && npm run typecheck` | 48 PASS/0 FAIL，7099.98ms；类型退出0 |
| `node web/scripts/full-history-integration.mjs` | 3 PASS/0 FAIL，157ms；真实1701事件全页取齐、严格顺序、取消和错误页拒绝 |
| `AA_UI_BROWSER_TOOLS=<TOOLS_DIR> node web/scripts/chat-presentation.mjs` | 7 PASS/0 FAIL，3795ms；原生尺寸、回合头、分析工具、长文、模型名、单条footer、选择与IME |
| `AA_BROWSER_TOOLS_MANIFEST=<MANIFEST> node e2e/chat-browser-qa.mjs` | 5 PASS/0 FAIL，15135ms；真实Core/WS/SSE，完整历史、旧控制JSON、真实多选、稳定Markdown DOM；帧p95/max16.8ms |
| Web tsc / i18n / build | 退出0，chat237 keys；Vite2.79s |
| `node web/scripts/live-api.mjs` | 56 PASS |
| `node web/scripts/live-integration.mjs` | 23 PASS；原生审批幂等、SSE恢复、有效nav审批等 |
| macOS arm64 electron-builder目录包 | 退出0；无Developer ID签名 |

服务器Core与Chief均更新到dsh-turn发布版本，公网HTTPS正常；Core/Chief/nginx及原有同步服务均active。新桌面目录包启动，实际UI显示本机DSH/Codex空闲在线、已完成回合标题、单条用量时间页脚；用户开始测试后不继续操作其会话。原始结果在 `e2e/dsh-turn-*.log`。

完整历史展示的是后端仍保留的事件；历史分页的大小限制并不减少最终展示范围。一次早期Web构建在并行改动期间失败（AgentGroupNode无turn），修正后重新构建及真实浏览器五项通过；没有使用旧dist结果代替。一次legacy live-integration运行挂起，增加测试RPC超时后重跑23项通过，旧测试Core/PG明确停止，无该测试残留。

## 3. 未验证 / 已知边界

不是所有上游工具视图逐像素等同验收；截图缩放和系统字体不同。本轮对照源码尺寸与浏览器computed样式，完整上游点赞/分享功能没有伪造。保留真实工具详情按需展开；正文默认完整。

超长会话全部保留事件的内存极限未测，当前1701事件及持续180段Markdown场景通过。服务器已经清理过的事件不能由客户端还原。Windows/Linux/App正式签名公证未验证。

## 4. 偏离设计与原因

用户最新要求普通事件不触发总管，优先于旧通用事件自动唤醒设计；明确派发任务完成仍交付。DSH视觉/交互复用，但单一平台seq、审批ledger和服务器事实来源保持，不引入第二个Cordis前端会话store。

## 5. 需要决策

无阻塞问题。回合过程可由用户主动折叠，所有最终正文默认完整显示；全历史自动分页取齐，保留安全响应上限。

## 6. 对他人文件的改动

在共有未提交工作树中对Node/Core摘要捕获、协议export、页面传turnmetadata和测试脚本作最小追加；保留此前信息源、共享工作目录及文档同步修改。未修改AGENTS.md、未提交、未改系统Node。

## 7. 下一步建议

用户直接测试当前App。若出现某种具体工具视图差异，以该原生payload和DSH视图增加回归；大历史性能可进一步采用保留完整可访问内容的渲染优化。
