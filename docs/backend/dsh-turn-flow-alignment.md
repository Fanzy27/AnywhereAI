# DSH 整回合渲染对齐（2026-11-22）

## 1. 做了什么与来源

本次以用户提供的 DSH 两张截图及 MIT 源码为基准，修复“只装原语而保留旧平台布局”的问题。`web/src/features/chat/Transcript.tsx` 和 `chat-ext.css` 对照 DSH `ui-chat/TurnProcessNodeView`、`TurnTailNodeView`、`ReasoningRow`、`ChatView`、`MessageIconActions` 的结构与样式，继续使用固定版本原生 MarkdownText、DisclosureRow、UserMessageBubble 和 Think 图标。许可证在 DSH-UI-LICENSE.txt，NOTICE 已登记。

- 已完成回合在首个过程/正文之前显示“已完成，用时 …”和细分隔线；时长来自原生 turn/start/end，不使用页面加载时间。
- 思考使用原生 Think 图标和“已完成分析”，不再用独立思考秒数。过程行13/24，正文14/24；过程间隔4px、正文邻接12px、回合头及底部操作16px。
- 连续普通工具显示行为摘要，如“执行了命令并已写入文件”，点击展开可看各个真实工具的参数和结果；不再替换成自创工具数量卡。
- 模型 info 事件保留在状态数据，正文不显示模型名。每轮仅最后正文下放一条操作/用量/时间行；不伪造点赞、分享或用量。
- 移除 Foldable 正文截断和展开全文入口。所有正文都在聊天滚动区域，回合头可折叠过程，始终保留完整最终正文。
- `lib/agentEvents.ts` 增加 root turn chrome metadata；子智能体不结束根回合。事件队列和流式 Markdown 的稳定 DOM 保留。

## 2. 已验证

前置独立 Node24，不修改系统Node：

```sh
cd <REPO>/platform
export PATH=<SPIKE_NODE24_BIN>:$PATH
AA_UI_BROWSER_TOOLS=<BROWSER_TOOLS_DIR> AA_UI_SCREENSHOT=<TEMP_SCREENSHOT> node web/scripts/chat-presentation.mjs
cd web && npx tsc -p . --noEmit && npm run check:i18n && npm run build
```

真实 TSX/CSS 以内存 esbuild 导入、随机回环HTTP及隔离Chrome profile：7 PASS，4.276秒。断言多选/分页/禁止Other、控制JSON不展示、IME保护、single-submit、浅深主题、3分54秒回合标题、header33px+16px正文净距、正文14px/24px、完整长文末尾仍可见、model名不出现、每回合操作行只有一条、header折叠保留final全文。CSS沿用上游0.5pxborder，Chromium当前computed会将其取整为1px，测试记录实际值。结束关闭浏览器和服务、删除profile。

## 3. 未验证与边界

没有假称像素完全相等：截图设备缩放不同；当前对照源码和真实计算字号/间距。所有上游工具UI、点赞/分享服务及长历史极限性能未逐项覆盖。点赞分享没有后端功能时不伪造按钮。普通事件唤醒策略及完整历史自动加载由主任务接线验收。

## 4. 设计决策

DSH回合chrome与flow拥有排版，平台仍拥有seq/审批/多设备事实来源；不引入DSH Cordis第二套会话store。已完成工具/思考默认可见，详情保持原生disclosure；折叠过程不截断正文。展示精确回合用量仅在协议提供token计数时显示。

## 5. 需要决策

无。按用户明确指示对齐DSH，不扩大Agent权限或更换运行时。

## 6. 对他人文件改动

最小追加共享fold的turnmetadata及中英chat键、已有UI验证脚本；未改AGENTS.md，未commit，不触碰用户App进程及部署。根任务负责传入turns和真实App重新构建。

## 7. 下一步

主任务完成新事件映射和完整history后，以最终构建跑真实Core/SSE浏览器，重新打包App；不使用旧包的测试结果代替新包。
