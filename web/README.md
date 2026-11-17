# AnywhereAI Web（前端 v0.1，演示数据）

平台的 Web / PWA 客户端，同一套界面也将作为桌面 App（Electron）与手机 App 的内容。目前使用 `src/data/mock.ts` 的虚构数据，尚未连接后端。

```bash
cd platform/web
npm install
npm run dev              # http://127.0.0.1:5180
npm run build            # 类型检查 + 构建
npm run check:i18n       # 中英文 key 是否齐全
```
URL 参数：`?lang=zh|en&theme=light|dark|system`，路由 `#/today | inbox | chat | calendar | docs | console | settings`。

## 文档
- `DESIGN.md`：设计规范（认知心理学原则 → 具体规则、视觉系统、评审清单）。**改界面前先读。**
- `AGENT_BRIEF.md`：并行开发页面时给开发者的简报（目录约定、验证命令）。

## 质量检查脚本（需要 Playwright + Chromium，见脚本开头）
- `scripts/audit.mjs <route> --w 390 --h 844 [--theme dark] [--lang en] [--click css]`：真实浏览器审计，检查溢出、手机 44px 触控目标、无名称控件、输入标签、WCAG 对比度、一卡多主按钮、硬编码颜色，并输出布局大纲。
- `scripts/e2e.mjs`：跨页面流程（批准→撤销、收件箱→日历联动、速记、⌘K、文档校验拒绝、对话流式、全部停止确认、语言切换、引导）。
