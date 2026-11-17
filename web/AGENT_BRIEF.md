# 页面开发简报（给负责某一块页面的开发者）

项目：AnywhereAI 平台前端（Vite + React 19 + TS）。路径 `/Users/alice/data/AnywhereAI/platform/web`（在 bash 沙箱里是 `/sessions/wonderful-epic-pascal/mnt/AnywhereAI/platform/web`；用 Read/Write/Edit 时用 `/Users/alice/...`，用 bash 时用 `/sessions/...`）。

## 先读
1. `DESIGN.md`——设计规范与评审清单，**必须遵守**，尤其 §2 认知规则、§5 视觉、§9 清单。
2. 基础层（**不要改**，缺什么在你自己的页面目录里补；确有必要改基础层，在最终报告里说明理由）：
   - `src/ui/index.tsx`：Button、IconButton、Card、Pill、Badge、Kbd、Dot、StatusLabel、DeviceTile、AgentTile、Segmented、Switch、Check_、Progress、Skeleton、EmptyState、SectionHeader、Overlay（手机=底部抽屉，其他=居中弹窗）、ConfirmDialog、cx
   - `src/styles/ui.css`（类名：`.btn .card .pill .list .list-row .seg .switch .check .progress .empty .panel .panel-head .panel-body .eyebrow .agent-mark` 等）、`tokens.css`（颜色/间距/圆角/字号变量，**只能用变量**）、`shell.css`（`.page .page-narrow .page-full .split .split-list .split-detail`）
   - `src/features/ProposalCard.tsx`：「Agent 想要你做某事」的唯一卡片组件，收件箱、今天、对话都复用它
   - `src/lib/`：`store.tsx`（`useStore()`：所有演示数据与动作 approve/reject/snooze/toggleTodo/stopAgent…）、`i18n.tsx`（`useT()`、`useLang()`）、`format.ts`（`relTime clock dayLabel fullDate`）、`router.tsx`（`useBreakpoint()` 返回 phone/tablet/desktop）
   - `src/data/types.ts`、`src/data/mock.ts`（演示数据，`NOW` 固定为 2026-11-18 09:20 周三）
   - `src/shell/Shell.tsx`：外壳（侧栏/底栏/状态条/命令面板/速记）。页面只渲染 `<main>` 里的内容。
3. 看一个已做好的参考：`src/features/ProposalCard.tsx` + `proposal.css`。

## 你要交付
- `src/pages/<页面名>/index.tsx`：`export default function Page({ param, go }: PageProps)`（`PageProps` 从 `../../App` 导入）。`param` 是路由 `#/页面/参数` 里的参数。
- `src/pages/<页面名>/<页面名>.css`：在 index.tsx 顶部 `import './x.css'`；类名以页面名为前缀；只用 tokens 变量。
- `src/i18n/zh/<页面名>.ts` 和 `src/i18n/en/<页面名>.ts`：格式见 `src/i18n/zh/common.ts`（**每行一个 `"key": "文本",`**，不能有多行字符串、不能有重复 key、中英 key 必须完全一致）。key 以页面名为前缀（如 `today.xxx`）。通用词先用 `common.*`。所有可见文案、`aria-label`、`title` 都要走 `t()`。
- 页面顶部注释写明：**这一屏回答的单一问题是什么**。
- 页面如需额外演示数据，放在 `src/pages/<页面名>/data.ts`，并像 mock.ts 那样提供中英两套，不要修改 `src/data/mock.ts`。
- 响应式：`<720` 手机（单列、底部抽屉、拇指区主操作）、`720–1099` 平板、`≥1100` 桌面（可以用右侧详情面板 `.split` + `.split-detail`；手机上详情用 `<Overlay>`）。同一页面三种宽度信息相同、布局不同。
- 深色模式、`prefers-reduced-motion`、键盘可用（Tab 顺序、焦点环、Esc 关闭、快捷键提示用 `<Kbd>`）。
- 必须同时处理：加载（骨架屏即可，演示可模拟 ≤400ms）、空状态、出错状态里与该页相关的那些。

## 验证（必须做，且要贴出结果）
在 `platform/web` 目录下（bash 沙箱里）：
```
npx tsc -b                      # 必须 0 错误
npm run check:i18n              # 必须全部 ✓
node scripts/audit.mjs <route> --w 390 --h 844                 # 手机，浅色
node scripts/audit.mjs <route> --w 1280 --h 800 --theme dark   # 桌面，深色
node scripts/audit.mjs <route> --w 390 --h 844 --lang en       # 英文（检查撑破）
node scripts/audit.mjs <route> --w 900 --h 800                 # 平板
```
`audit.mjs` 用真实 Chromium 检查：水平溢出、手机 44px 触控目标、无名称控件、输入无标签、对比度、一卡多主按钮、硬编码颜色，并输出布局大纲（每个区块的位置）。**ERROR 必须清零，warn 逐条处理或在报告里说明理由。** 需要点开某个状态再审计时用 `--click "css选择器"`（可多次），例如审计抽屉：`--click ".pc-toggle"`。
你**看不到截图**（环境不能显示图片），所以请依赖 audit 的 outline 数字来判断布局：核对各区块的 top/left/right 是否符合你的设计意图（例如桌面上左右两栏是否真的并排、手机上卡片宽度是否撑满 390 内边距）。需要更多检查时，可自己写小的 playwright 脚本（参考 `scripts/audit.mjs` 的启动方式，`LD_LIBRARY_PATH` 与 `/tmp/pwtest` 的 playwright 已准备好）。
注意：不要用 `pkill -f`（会误杀自己）；不要同时开很多 vite；audit 脚本会自己起停 vite。

## 交付报告（最终回复）
1. 文件清单；2. 这一屏回答的问题；3. DESIGN.md §9 清单逐条 ✓/✗（✗ 要说明）；4. 各 audit 的结果摘要；5. 做过的设计取舍和理由（特别是认知心理学相关的）；6. 对基础层的改动或需求。
不要自己做 git 操作。不要修改别人的页面目录。
