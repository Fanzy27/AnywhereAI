# DSH 会话界面对齐决策与验证

2026-11-22。本轮面向会话正文、工具过程行、审批和问题卡。设备接入、总管单会话、文档同步由独立模块负责。

## 复用边界

前端保留锁定的 `@deepseek-ai/dsh-client-ui-primitives@0.2.2-rc.1`，直接使用 `MarkdownText`、`UserMessageBubble`、`DisclosureRow`、`StateDot`、`TerminalBlock`、`ReadBlock`、`DiffBlock`、`JsonTree`、`Button`。工具、推理、计划和子智能体过程行采用同一原生 DisclosureRow，正文继续使用增量 Markdown 渲染。

从 DeepSeek DSH MIT 源码引入问题卡/审批卡 CSS 和 theme token sheet；使用现有平台状态适配交互。上游参考路径为 `packages/client/ui-user-questions/src/client/QuestionComposer*`、`ui-approval/src/client/Approval{Card,Panel}*` 和 `ui-theme/src/styles/{base,design-platform,gradient-shadow-text}.css`。许可证保留于 `web/src/features/chat/DSH-UI-LICENSE.txt`，来源登记在 NOTICE。安装包继续钉 rc.1；参考源码的较新纯展示 CSS 作为独立适配记录，不升级 DSH 运行时。

## 决策

1. **UI 原生复用、答案事实由 core 确认。** DSH 原问题插件依赖 Cordis session、draft store 和 slot 框架；前端不再引入另一套会话状态。问题卡沿用原生展示/单题分页、多选、自定义答案、推荐标签、折叠和 IME 保护，提交继续经过平台已有 answers 幂等接口。HTTP ack 仍需等待 app_resolved，不提前把请求判为完成。
2. **控制 JSON 与可读问答分离。** 普通工具参数使用原生结构树；已知提问工具只显示作者的问题、选项和问答状态，不显示 control 参数或原始输出 JSON。已回答多选的 wire string array 解码成选项名称。秘密回答全部遮罩。
3. **提交前锁定。** UI 在 React 下一次 render 前用 ref 锁住提交，阻止连续 click/Enter 发出两次答案；后端发送/结果未知阶段保持禁用，恢复可回答状态后重新开放。Enter 允许审批、Escape 拒绝，中文 IME 确认和 modifier/repeat 按键不触发审批。
4. **工作目录属于输入区。** Composer 暴露 `workspace` 插槽，位于输入框底部工具栏，复用设备提供的目录/权限控制。总管由页面传入 `allowNew=false`，斜杠列表隐藏 `/new`。
5. **主题令牌完整供给。** npm UI primitives 只消费 `--dsw-*`，不会自行安装主题。引入上游完整静态色、语义色、字体与 elevation 令牌，适配现有 `data-theme`，使浅色/深色和代码块样式都能正确解析。

## 验证命令

在 `platform/web`，先将独立 Node 24 bin 前置 PATH。

```bash
node scripts/chat-presentation.mjs
# 浏览器交互验收；浏览器工具装在仓库外，使用本机已安装 Chromium。
AA_UI_BROWSER_TOOLS=<BROWSER_TOOLS_DIR> AA_UI_CHROME=<CHROMIUM_EXECUTABLE> node scripts/chat-presentation.mjs
npx tsc -p . --noEmit
npm run check:i18n
npm run build
node scripts/live-api.mjs
```

浏览器脚本从真实 TSX/CSS 以内存 esbuild 打包，只有 store/i18n 外围测试上下文为夹具。HTTP 监听随机本机环回端口，浏览器 HOME/profile 位于 os.tmpdir；结束关闭浏览器和服务并移除 profile。无需模型、凭证、数据库、端口转发。设置 `AA_UI_SCREENSHOT` 可保存截图到指定临时文件。

已执行 UI 6 项验证（3.241 秒）：多选 wire 值转名称、原生问题方言展示、多选/分页/禁止自由选项、历史与工具不泄漏控制 JSON、审批 IME 与单次提交、原生气泡深浅主题的实际计算样式。live-api 56 项通过，i18n 检查通过，`npm run build` 退出 0（Vite 3.04 秒；保留既有大 bundle 警告）。本地真实 Agent 的端到端首字延迟、全部工具方言和用户浏览器帧率由整体应用验收，不能以这个隔离 UI 测试替代。

## 整体任务追加修复

Claude can_use_tool 的 AskUserQuestion 已独立映射 question，携带原生问题/多选/选项；答案返回 updatedInput.answers（以原 question 为键、选项标签为值）。node/test/claude-questions.test.ts 真实 stdio 2 PASS，非法答案不消费pending，重答无第二次调用。本机未安装真实Claude CLI，此方言仍需真实CLI验收；DSH与Codex真实模型已由整体公网验收通过。

整体真实Core/WS/SSE浏览器QA 4 PASS，16.739秒，p95帧间隔16.7ms、最大16.8ms，已完成Markdown DOM保持稳定，真实多选送抵设备WS。不是所有工具或长会话的性能上界。
