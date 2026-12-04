# 全端客户端与 UX 深度 QA 后续跟踪清单（`qa/clients-ux`）

> 本文记录 `qa/clients-ux`（基线提交 `0303bcc`）全端客户端（Desktop Electron 壳、Mobile Capacitor 壳与原生小组件、Web/PWA Push + SW + Core Speech、Web 视觉对比度 / 双语对称 / 中文 IME / 响应式）专项 QA 中发现的**跨组遗留问题**与**受本机环境限制未验证项**。
>
> - 所有文件路径、符号名与行号均已在 `0303bcc` 代码树逐项核实。
> - 已在 `0303bcc` 内关闭的问题（例如 `web/src/shell/Shell.tsx:87-109` 的 SW `aa:navigate` 严格正则与 `aa:push-subscription-changed` 同步，以及 `web/src/pages/settings/Notifications.tsx:806,827,865`、`VoiceInput.tsx:1043-1047` 的基础 IME 组合态拦截）不再列为遗留项。

---

## 一、需跨组修复的问题（共 11 项）

### 总览

| 编号 | 优先级 | 涉及模块 | 摘要 |
|---|---|---|---|
| CUX-01 | **P1** | Web Clock / Today | Demo 模式 `currentTime()` / `ymd()` 原地修改共享 `DEMO_NOW`，导致日期漂移与 137× `Maximum update depth exceeded` |
| CUX-02 | **P1** | Core Push / Web 集成脚本 | `PushService` 默认 fail-closed 拦截回环后，`live-integration.mjs` 缺少放行开关且 `ConfigSchema` 未正式声明 `AA_PUSH_ALLOW_LOOPBACK` |
| CUX-03 | **P1** | Web 深链 / Desktop & Mobile 壳 | `App.tsx` 与 `store.tsx` 重复消费原生冷启动深链，竞态丢弃 `anywhereai://open?page=...` 且随路由重复触发 |
| CUX-04 | **P2** | Mobile 本地通知 / Shell | `scheduleReminders()` 取消全部挂起通知（波及 `notifyNow()`）、缺失点击跳转 `extra.hash` 且未接入免打扰过滤 |
| CUX-05 | **P2** | Web Push 客户端 | `webPush.ts` 原生壳检测遗漏 `aaDevice`/`aaShell`、`'Notification' in window` 隐患及 VAPID 轮换未比对 `applicationServerKey` |
| CUX-06 | **P2** | Desktop 冒烟脚本 | `desktop/scripts/smoke.mjs` 白名单停留在旧版 13 键（现 21 键），且 `getAllWindows()[0]` 命中预热隐藏托盘窗致 20/23 失败 |
| CUX-07 | **P2** | Web 中文 IME 护栏 | 4 个页面共 5 处输入框缺失 IME 守卫；`CommandPalette` / `Composer` 缺失 Safari `compositionend` 宽限窗口（现已有共享 `ui/ime.ts`） |
| CUX-08 | **P2** | Mobile 状态栏 / Theme 同步 | `native.ts` 与 `store.tsx` 硬编码默认灰/黑底色，Android 原生状态栏未适配非 `ink` 强调色纸面底色 |
| CUX-09 | **P3** | Web 视觉对比度 | 顶部通知角标 `.strip-notif-count` 对比度仅 3.12:1（浅）/ 3.78:1（深），未达 WCAG 2.1 AA（≥4.5:1） |
| CUX-10 | **P3** | Docs 双语一致性 | `web/src/pages/docs/markdown.tsx:396` 硬编码中文兜底 `'查看工作过程'` 在英文界面泄漏 |
| CUX-11 | **P3** | Appearance 预览一致性 | `lookControls.tsx:22` 浅色 `terracotta` 预览色块仍为 `#c25936`，与 `tokens.css:159` 新 WCAG AA 主色 `#aa4626` 不一致 |

---

### P1（高优先级）

#### CUX-01：Demo 模式共享可变 `DEMO_NOW` 导致日期漂移与 137× React 无限重渲染

- **位置**：
  - `web/src/lib/clock.ts:3-5`（`currentTime()`、`NOW`、`ymd()`）
  - `web/src/pages/today/index.tsx:167-175`（`TodayPageInner` 中的 `todayIso` 与 `useEffect([todayIso])`）
- **现象与复现**：
  在 Demo 模式（未连接中枢、`getHub()` 返回空）下打开 `#/today` 后切换至 `#/inbox` 等页面，Chromium 控制台连续抛出约 137 次 `Maximum update depth exceeded`，且首页待办逾期天数异常偏移（显示错误逾期天数）。
- **根因分析**：
  `clock.ts:3` 在 Demo 模式下直接返回共享可变 `Date` 单例 `DEMO_NOW`；`clock.ts:5` 的 `ymd(offset)` 在该对象上执行原地修改 `d.setDate(d.getDate() + offset)`。凡是带非零 `offset` 的 `ymd(...)` 调用都会永久改写 `DEMO_NOW`，导致渲染间 `const todayIso = ymd(0)` 不断变化，反复触发 `TodayPageInner` 的 `useEffect([todayIso]) -> setSelectedDate(todayIso)` 形成无限重渲染循环。
- **建议修复方案**：
  1. 将 `web/src/lib/clock.ts:3` 修改为每次返回独立副本：`export const currentTime = () => getHub() ? new Date() : new Date(DEMO_NOW.getTime())`，并在 `ymd()` 内显式基于拷贝构造 `Date`。
  2. 为 `clock.ts` 补单测断言多次调用 `ymd(-7)` / `ymd(3)` 后 `ymd(0)` 与 `DEMO_NOW.getTime()` 不变，并在 Chromium 回归 `#/today -> #/inbox` 切换零 `Maximum update depth exceeded`。

#### CUX-02：`PushService` 默认拦截回环端点后，`live-integration.mjs` 缺少放行且 `ConfigSchema` 未正式声明 `AA_PUSH_ALLOW_LOOPBACK`

- **位置**：
  - `web/scripts/live-integration.mjs:23,227-232`
  - `server/core/src/config.ts:127-138`（`ConfigSchema`，对照同构开关 `AA_CALENDAR_ALLOW_LOOPBACK`）
  - `server/core/src/push/service.ts:282`（`PushService` 构造函数直接读取 `process.env['AA_PUSH_ALLOW_LOOPBACK']`）
- **现象与复现**：
  运行 `cd web && node scripts/live-integration.mjs` 时，脚本在 `:228` 向本地中枢注册回环测试端点 `http://127.0.0.1:${pushPort}/push/sub1`，因本轮加固后 `PushService` 默认 fail-closed 拦截回环地址（`allowLoopback = false`）而被拒绝。
- **根因分析**：
  `AA_PUSH_ALLOW_LOOPBACK` 目前由 `PushService` 直接读环境变量，既未在 `server/core/src/config.ts` 的 `ConfigSchema` 中正式建模校验，也未在 `web/scripts/live-integration.mjs:23` 拉起临时中枢子进程时显式传入。
- **建议修复方案**：
  1. 在 `server/core/src/config.ts` 的 `ConfigSchema` 中新增 `AA_PUSH_ALLOW_LOOPBACK: bool.default(false)`（与 `AA_CALENDAR_ALLOW_LOOPBACK` 对齐），并在 `server/core/src/push/service.ts:282` 改为优先读取 `opts.allowLoopback ?? opts.cfg.AA_PUSH_ALLOW_LOOPBACK`。
  2. 在 `web/scripts/live-integration.mjs:23` 的 `env` 中追加 `AA_PUSH_ALLOW_LOOPBACK: 'true'`，并实跑 `cd web && node scripts/live-integration.mjs` 验收全通。
- **备注 / 已做缓解**：
  `server/core/test/iter2-push.test.ts` 与 `server/core/test/quiet-hours.test.ts` 已在本地 mock 套件内显式设置并在结束后还原 `AA_PUSH_ALLOW_LOOPBACK`，相关 24/24 核心单测全部通过。

#### CUX-03：`App.tsx` 与 `store.tsx` 重复消费原生冷启动深链导致 `anywhereai://open?...` 竞态丢链与重复调用

- **位置**：
  - `web/src/main.tsx:24`（`<StoreProvider><App /></StoreProvider>`）
  - `web/src/App.tsx:87-98`（调用 `consumeNativeDeepLink()` 与 `onNativeDeepLink()`，依赖 `[prefs.onboardingDone, go]`）
  - `web/src/lib/store.tsx:530-554`（调用 `getNativeLaunchUrl()` 与 `onNativeDeepLink()`）
  - `web/src/lib/native.ts:401-403,613-626`（`consumeNativeDeepLink` 与 `getNativeLaunchUrl` 在 Electron 上均调用一次性 `window.aaNative.consumeDeepLink()`）
- **现象与复现**：
  React 子组件 effect 先于父组件执行，`<App />` 先调用 `consumeNativeDeepLink()` 消费掉一次性的冷启动深链；但 `App.tsx:88-95` 只识别 `extractConnectCodeFromUrl(rawUrl)`（`connect`/`pair` 码）并丢弃其余链接（如小组件与桌面通知使用的 `anywhereai://open?page=...`），导致父组件 `<StoreProvider>` 在 `store.tsx:549` 读取 `getNativeLaunchUrl()` 时深链已被消耗殆尽。同时 `App.tsx:98` 的依赖数组包含 `[prefs.onboardingDone, go]`，会在状态更新时重复调用 `consumeNativeDeepLink()` 并反复重绑 `onNativeDeepLink()`（同样影响 Capacitor 双处监听）。
- **根因分析**：
  原生深链的冷启动消费与热事件订阅分散在 `App.tsx` 和 `store.tsx` 两处，缺少单一分发者。
- **建议修复方案**：
  1. 将原生冷启动深链消费（`getNativeLaunchUrl()`）与热深链监听（`onNativeDeepLink()`）统一收口至 `StoreProvider`（或独立模块级单例分发器），同时处理 `resolveWidgetDeepLink()` 与 `extractConnectCodeFromUrl()`。
  2. 移除 `App.tsx:87-98` 的重复消费与监听；`App.tsx` 改为订阅 `pendingConnectCode` 变化触发 `setSetupPaused(false)` 与路由跳转。
- **备注 / 已做缓解**：
  桌面端 `desktop/src/preload.cjs:15,59-66` 已对并发 in-flight `consumeDeepLink()` 请求做 Promise 合并（coalescing），缓解了 Electron 冷启动同帧竞态丢链，但未根治跨 tick 重调及 Capacitor 端重复消费。

---

### P2（中优先级）

#### CUX-04：移动端本地提醒调度过度取消未分类通知、缺失点击跳转 `extra.hash` 且未接入免打扰过滤

- **位置**：
  - `web/src/lib/native.ts:235-243`（`notifyNow()` 使用 ID `100_000..1_999_999_999`）
  - `web/src/lib/native.ts:355-366,375-396`（`onNativeNotificationClick`、`Reminder` 与 `scheduleReminders()`）
  - `web/src/shell/Shell.tsx:118-129`（汇总日程/待办/服务端提醒并调用 `scheduleReminders(rem)`）
  - `web/src/pages/settings/quietHours.ts:163-172`（已导出的 `shouldSilenceInQuietHours()`）
- **现象与复现**：
  1. `native.ts:388-389` 在重新调度前无条件取消 `pending.notifications` 中的**全部** Capacitor 本地通知，而非仅取消定时提醒专用区间 `1000..1059`，可能把 `notifyNow()` 刚刚投递（800ms 延迟、ID 在 `100_000..2e9`）的即时提醒误取消。
  2. `native.ts:393` 写入的通知对象不包含 `extra.hash`，用户点击定时提醒通知时 `onNativeNotificationClick` 无法跳转到对应路由。
  3. `Shell.tsx:118-129` 未参考用户的免打扰配置，处于静默时段内的本地定时提醒仍会被原样排程弹出。
- **建议修复方案**：
  1. `native.ts:388-389` 取消前先过滤 `typeof n.id === 'number' && n.id >= 1000 && n.id < 1060`，避免误伤 `notifyNow()`。
  2. 为 `Reminder` 增加可选 `hash?: string`，在 `scheduleReminders()` 经安全哈希校验后写入 `extra: { hash }`，并在 `Shell.tsx:120-124` 为日程/待办/服务端提醒填充对应路由 hash。
  3. 在 `Shell.tsx:118-129` 结合用户免打扰配置调用 `shouldSilenceInQuietHours(quietCfg, category, r.at.getTime())` 过滤应静音的提醒。

#### CUX-05：`webPush.ts` 原生壳检测不完整、全局 `Notification` 判空隐患及 VAPID 密钥轮换未比对 `applicationServerKey`

- **位置**：
  - `web/src/lib/webPush.ts:29-43`（`isWebPushSupported()`、`isIosSafariInstallRequired()`）
  - `web/src/lib/webPush.ts:128-136`（`subscribeWebPush()`）
- **现象与复现**：
  1. `:31` 与 `:37` 仅判断 `window.aaNative || window.Capacitor?.isNativePlatform?.()`，未检查 `window.aaDevice` 与 `window.aaShell`。
  2. `:32` 使用 `'Notification' in window` 而非 `typeof Notification !== 'undefined'`（与同文件 `:104` 写法不一致，在 `window.Notification = undefined` 的受限/模拟环境中易误判）。
  3. `subscribeWebPush()`（`:128-136`）在获取中枢最新 VAPID 公钥 `appServerKey` 后，只要 `reg.pushManager.getSubscription()` 返回已有订阅就直接复用，未校验旧订阅的 `sub.options.applicationServerKey` 是否与新公钥一致；一旦中枢轮换 VAPID 密钥，客户端无法自动重订并将持续投递失败。
- **建议修复方案**：
  1. 在 `webPush.ts` 统一检测 `window.aaNative || window.aaDevice || window.aaShell || window.Capacitor?.isNativePlatform?.()`，并将 `:32` 改为 `typeof Notification !== 'undefined'`。
  2. 在 `subscribeWebPush()` 复用旧 `sub` 前比对 `arrayBufferToBase64Url(sub.options?.applicationServerKey ?? null)` 与中枢返回的 `publicKey`；不匹配时先 `await sub.unsubscribe()` 再以新 `appServerKey` 重新订阅。
- **备注 / 已做缓解**：
  `web/src/pages/settings/Notifications.tsx` 页面层已通过 `detectNativePushShell` 覆盖 `aaDevice`/`aaShell` 检测，且 `web/src/shell/Shell.tsx:87-109` 已完成 `aa:navigate` 安全校验与 `aa:push-subscription-changed` 订阅重同步。

#### CUX-06：桌面冒烟脚本 `desktop/scripts/smoke.mjs` 契约漂移与目标窗口误选（20/23）

- **位置**：
  - `desktop/scripts/smoke.mjs:30,36,66,69`
  - 对照：`desktop/src/preload.cjs:18-80`（21 个 `window.aaNative` 导出键）、`desktop/src/tray-popover.cjs:617`（隐藏预热 `trayWin`）
- **现象与复现**：
  执行 `cd desktop && node scripts/smoke.mjs` 仅 20/23 通过，3 项历史漂移失败：
  1. `:30` 断言 `window.aaNative` 仍为旧版 13 键白名单，而 `preload.cjs:18-80` 现已暴露 21 键（新增 8 个深链/唤醒/下载方法：`cancelDownload`、`consumeDeepLink`、`downloadFile`、`onDeepLink`、`onDownloadProgress`、`onSystemResume`、`openDownloadedFile`、`revealDownloadedFile`）。
  2. `:36`、`:66`、`:69` 直接使用 `BrowserWindow.getAllWindows()[0]`，命中了预热隐藏的托盘浮窗 `trayWin`（`tray.html`）而非主应用回环窗口，导致 `aa:navigate` 与 `aa:capture` 断言失败。
- **根因分析**：
  新桥接能力与托盘预热窗口上线后，`smoke.mjs` 未同步更新白名单与主窗定位方式。
- **建议修复方案**：
  1. 更新 `smoke.mjs:30` 的白名单数组与 `desktop/src/preload.cjs:18-80` 的 21 键精确对齐。
  2. 在 `smoke.mjs` 中新增 `findMainWindow` 辅助筛选（排除 `tray.html`/`pet.html`/`snip.html` 且匹配回环应用窗口），替换 `:36`、`:66`、`:69` 的 `getAllWindows()[0]`，随后实跑确认 23/23 全通。

#### CUX-07：剩余输入框缺失中文 IME 守卫及 `CommandPalette` / `Composer` 缺失 Safari `compositionend` 宽限窗口

- **位置**：
  - 缺失 IME 守卫（4 个文件、5 处）：
    - `web/src/widgets/index.tsx:691-693`（`WidgetCapture` 的 `onKey`）
    - `web/src/pages/settings/DataPrivacy.tsx:211`（自定义附件保留天数输入）
    - `web/src/pages/settings/ModelConfiguration.tsx:539`（自定义模型输入）
    - `web/src/pages/settings/QuickApiModal.tsx:458,600`（API Key 回车提交与自定义模型输入）
  - 仅有 `isComposing || keyCode === 229`、缺失 post-`compositionend` 宽限窗口：
    - `web/src/features/command/CommandPalette.tsx:229-242` 与 `web/src/features/command/commandModel.ts:130-136`（`isImeComposing`）
    - `web/src/features/chat/Composer.tsx:1400-1435` 与 `web/src/features/chat/composerKeys.ts:30-38`（`shouldSubmitOnEnterKey`）
  - 可选统一收敛：
    - `web/src/pages/settings/Notifications.tsx:806,827,865` 与 `web/src/pages/settings/VoiceInput.tsx:1043-1047`（本轮已补齐 `!e.nativeEvent.isComposing && e.keyCode !== 229`，但尚未接入 60ms 宽限窗口）
- **现象与复现**：
  1. 在 `WidgetCapture` 与设置页上述输入框内使用中文输入法按 `Enter` 上屏候选字或英文时，会直接误触发提交。
  2. 在 macOS Safari / WebKit 下，部分输入法会在确认 `Enter` 的 `keydown` 之前先触发 `compositionend`（导致 `keydown` 瞬间 `isComposing === false`），已在 Chromium 合成竞态测试中复现 `CommandPalette` 误执行高亮命令，同理可致 `Composer` 误发未完成消息。
- **根因分析**：
  多处键盘处理为早期分散手写，未统一接入共享 IME 守卫。
- **建议修复方案**：
  复用本轮新增的共享模块 `web/src/ui/ime.ts`（导出 `isImeEvent`、`createImeGuard`，内置 `isComposing`、`keyCode === 229`、`key === 'Process'` 与 60ms `DEFAULT_IME_GRACE_MS` 后置宽限窗口及卸载自清理）：
  1. 为 `widgets/index.tsx`、`DataPrivacy.tsx`、`ModelConfiguration.tsx`、`QuickApiModal.tsx` 补齐 `if (isImeEvent(e)) return`。
  2. 在 `CommandPalette.tsx` 与 `Composer.tsx`（及可选在 `Notifications.tsx`、`VoiceInput.tsx`）统一接入 `isImeEvent(e)` / `createImeGuard()`，同时保持 `commandModel.ts` / `composerKeys.ts` 纯函数单测兼容。

#### CUX-08：Android 原生状态栏底色与 `store.tsx` 主题色硬编码未适配非 `ink` 强调色调色板

- **位置**：
  - `web/src/lib/native.ts:447-455`（`setStatusBarDark`，`:452` 硬编码 `dark ? '#070708' : '#ededed'`）
  - `web/src/lib/store.tsx:508-518`（`:512` 调用 `setStatusBarDark(dark)`，`:513-517` 硬编码 `#ededed` / `#070708` / `#111115` 写 `<meta name="theme-color">`）
- **现象与复现**：
  在 `terracotta` / `sage` / `cobalt` / `iris` 等非默认 `ink` 强调色主题下，Android Capacitor 原生状态栏仍固定使用默认灰/黑（`#ededed` / `#070708`），与页面实际 `--bg` / `--surface` 纸面色出现明显色差。
- **根因分析**：
  `setStatusBarDark(dark)` 仅接受明暗布尔值并硬编码 `ink` 色值，未从当前 `:root` 计算样式读取实际 `--bg` / `--surface` Token。
- **建议修复方案**：
  扩展 `setStatusBarDark(dark, color?: string)` 读取经校验的十六进制颜色并同步至 `StatusBar.setBackgroundColor`，将 `<meta name="theme-color">` 与 Android 状态栏同步逻辑统一收口（参考 `web/src/shell/Shell.tsx:132-155` 的计算样式读取逻辑），消除 `store.tsx` 与 `Shell.tsx` 两处重复写 `meta[name="theme-color"]`。
- **备注 / 已做缓解**：
  Web / PWA 的 `<meta name="theme-color">` 已由 `web/src/shell/Shell.tsx:132-155` 的 `MutationObserver` 动态覆盖并经 Chromium 跨 5 调色板验通；当前仅剩 Android 原生状态栏与 `store.tsx` 冗余写入。

---

### P3（低优先级）

#### CUX-09：顶部通知未读角标 `.strip-notif-count` 未达 WCAG 2.1 AA 对比度

- **位置**：`web/src/features/notifications/top-bar-notifications.css:59-78`
- **现象与复现**：
  浅色模式使用 `#ffffff` 配 `var(--terra)`（`#d97757`），对比度 **3.12:1**；深色模式使用 `#ffffff` 配 `#cf6444`，对比度 **3.78:1**，均低于 WCAG 2.1 AA 普通文本 4.5:1 标准（且字号仅 `10px`）。
- **建议修复方案**：
  对齐 `web/src/styles/ui.css` 对 `.badge-alert` 的修复：浅色改用 `background: var(--terra-ink); color: #ffffff;`（5.82:1），深色改用 `background: var(--terra); color: #1d0e09;`（7.12:1）。

#### CUX-10：文档 Markdown 渲染中硬编码中文兜底 `'查看工作过程'` 在英文界面泄漏

- **位置**：`web/src/pages/docs/markdown.tsx:396`（`const label = alias || '查看工作过程'`）
- **现象与复现**：
  英文界面（`lang === 'en'`）渲染未带自定义别名的 `[[worker:...]]` 双链时，按钮文案直接露出中文「查看工作过程」。
- **建议修复方案**：
  在 `web/src/i18n/{zh,en}/` 对称新增双语键（如 `docs.worker.viewProcess`：`查看工作过程` / `View work process`），在 `markdown.tsx:396` 改为 `t(...)`，并跑 `npm run check:i18n` 与 `i18n-symmetry.test.ts` 确认零漂移。

#### CUX-11：外观设置页浅色 `terracotta` 预览色块与新 WCAG AA Token 不一致

- **位置**：`web/src/pages/settings/lookControls.tsx:22`（`light: '#c25936'`，对照 `web/src/styles/tokens.css:159` 的 `--accent: #aa4626`）
- **现象与复现**：
  外观设置与引导页中的 `terracotta` 浅色预览圆点仍展示旧色值 `#c25936`，与实际应用的浅色 `terracotta` 主色 `#aa4626` 存在色差。
- **建议修复方案**：
  将 `web/src/pages/settings/lookControls.tsx:22` 的 `light` 更新为 `'#aa4626'`。

---

## 二、受本机环境限制未验证项（共 7 类）

下表汇总本轮受验证宿主机工具链、系统权限与网络条件限制而**未完成真实端到端实测**的项目、已执行的替代验证，以及在目标就绪环境下的验收步骤。

### ENV-01：iOS 原生编译（Xcode / Simulator / `.ipa`）与真机硬件能力

- **未验证项**：
  `App.xcodeproj` 与 `AnywhereAIWidgetExtension` 的真实编译归档、iOS 模拟器/真机运行、WidgetKit 真实时间线刷新与 Medium/Large 行级 `Link(destination:)` 跳转、`AnywhereSpeechPlugin` 真机麦克风与语音识别主线程回调、物理刘海/灵动岛安全区（`safe-area-inset-*`）、原生状态栏配色及真机软键盘 `keyboardWillShow`/`keyboardWillHide` 联动。
- **环境限制原因**：
  当前验证宿主机未安装完整 Xcode 与 iOS Simulator（仅具备 Command Line Tools 提供的 `swiftc` 6.4）。
- **当前已执行的替代验证**：
  - 使用 `swiftc -parse-as-library` 独立编译并实跑 `mobile/ios/App/WidgetShared/{WidgetSharedModels,WidgetSharedStore,WidgetMarkdownParser,WidgetHubFetcher}.swift` + `mobile/scripts/test-ios-widget-shared.swift`（全部断言通过，含 RFC 3986 深链编码、缺字段 JSON 容错、回环 302 禁重定向与 4 MiB 上限）。
  - 使用 `swiftc -parse` 语法校验 `AnywhereAIWidgets.swift`、`AnywhereWidgetPlugin.swift`、`AnywhereSpeechPlugin.swift`（均通过）。
  - `cd mobile && ./node_modules/.bin/cap ls` 校验 7 个 Capacitor 插件声明完整；真 Chromium `390×844` 注入合成 iOS 软键盘事件与全 13/16 视图触控热区（`≥44×44px`）校验通过。
- **目标环境验证步骤 / 命令**（需 macOS + Xcode 26.x + iOS Simulator / 真机）：
  ```bash
  cd web && npm run build
  cd ../mobile && npx cap sync ios
  xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
    -destination 'platform=iOS Simulator,name=iPhone 16e' -derivedDataPath ios/DerivedData build
  ```
  真机/模拟器手工验收：桌面添加 Small/Medium/Large 小组件 → 点击单条日程/待办验证深链直达 → 验证跨午夜刷新、401 跳 `settings&param=server` 与断开服务器后清凭据 → 验证语音识别启停与物理安全区/状态栏。

### ENV-02：Android 原生编译（Gradle / `.apk`）、JUnit 执行与真机硬件能力

- **未验证项**：
  Android Gradle 构建与 `.apk` 打包、`WidgetMarkdownParserTest.java` / `WidgetHubFetcherTest.java` 的 JVM JUnit 实跑、Android `AppWidget` 真实桌面刷新与 `ACTION_OPEN_DEEP_LINK` 广播拦截、`@capacitor-mlkit/barcode-scanning` 真机摄像头扫码及拒绝权限流程、`StatusBar.setBackgroundColor` 及真机软键盘交互。
- **环境限制原因**：
  当前验证宿主机缺少 JDK 21（`javac`）、Gradle 构建环境与 Android SDK / `adb` / 模拟器。
- **当前已执行的替代验证**：
  - 静态契约与代码逐行审计 `AndroidManifest.xml`、`build.gradle`、`MainActivity.java`、`AnywhereSpeechPlugin.java` 与全部 `widget/*.java` 及新增 JUnit 断言。
  - `cd mobile && ./node_modules/.bin/cap ls` 校验 7 个 Android 插件；真 Chromium `390×844` 模拟 Android 视口收缩（验证无双重收缩）与扫码取消/拒绝降级粘贴验证通过。
- **目标环境验证步骤 / 命令**（需 JDK 21 + Android SDK Platform 35 / Build-Tools 35.0.0 + 真机或 AVD）：
  ```bash
  cd web && npm run build
  cd ../mobile && npx cap sync android
  cd android && ./gradlew testDebugUnitTest assembleDebug
  ```
  真机安装验收：添加桌面小组件并验证 UTC 时间戳、跨午夜过期过滤、断连清凭据与恶意深链广播拦截 → 验证摄像头扫码配对与权限拒绝降级 → 验证亮/暗色及多强调色下状态栏背景（修复 CUX-08 后复测）。

### ENV-03：公网 Web Push 网关（APNs / FCM / Mozilla Autopush）真实送达与手机 PWA 后台唤醒

- **未验证项**：
  经公网 HTTPS 中枢向 Apple Push Service（iOS 16.4+ Standalone PWA / Safari）、FCM（Chrome/Edge/Android）及 Mozilla Autopush（Firefox）投递真实 RFC 8291 加密推送；锁屏或应用关闭后点击推送唤醒并精准路由；浏览器真实触发 `pushsubscriptionchange` 事件后的自动续订；iOS Safari 添加至主屏幕后的完整推送闭环。
- **环境限制原因**：
  本机自动化验证仅在本地回环与无头 Chromium 进行，缺乏公网可信 HTTPS 域名、浏览器厂商推送网关通道与物理移动设备。
- **当前已执行的替代验证**：
  - `server/core` 24/24 真实 HTTP + 内嵌 Postgres 测试（覆盖 VAPID ES256 JWT、RFC 8291 `aes128gcm` 加解密与 3993B 边界、SSRF/DNS 重绑定拦截、安静时段队列及 404/410 清理）。
  - `web/test/sw-push.test.ts`（4/4）与真实无头 Chromium 注册 `web/public/sw.js`、订阅/并发开关/测试推送/撤销权限与 `aa:navigate` 端到端模拟全部通过。
- **目标环境验证步骤 / 命令**（需公网 HTTPS 中枢 + 真机 iOS Safari PWA / Android Chrome / 桌面浏览器）：
  - 在目标浏览器访问公网 HTTPS 中枢 → 进入 `设置 › 通知` 开启浏览器推送并发送测试推送确认系统通知栏真实送达 → 关闭标签页或锁屏后触发中枢待审批/提醒推送，点击验证跳转；在 iOS 真机核验非 Standalone 仅展示一次安装引导，添加到主屏幕后可正常订阅接收。

### ENV-04：Windows / Linux 桌面壳原生渲染与多平台打包

- **未验证项**：
  Windows 11 与 Linux（X11 / Wayland）下 Electron 44 `titleBarOverlay` 窗口按钮配色与顶部拖拽区对齐、底部/侧边任务栏与多 DPI 缩放下的托盘定位、全局快捷键系统冲突降级、Windows 保留设备文件名落盘拦截，以及 `.exe` / `.AppImage` / `.deb` 正式安装运行验证。
- **环境限制原因**：
  当前验证宿主机为 macOS（arm64），无法运行原生 Windows / Linux 窗口管理器与打包验证。
- **当前已执行的替代验证**：
  - `desktop` 104/104 单元测试（覆盖底部任务栏/小屏托盘定位数学模型、`titleBarOverlay` hex 校验、Windows 保留文件名 `CON`/`NUL` 拦截、全局快捷键降级与重绑）+ macOS 上独立隔离 Electron 44.7.0 实跑 9/9 通过。
- **目标环境验证步骤 / 命令**（需 Windows 11 与 Linux X11/Wayland 宿主机）：
  ```bash
  cd web && npm run build
  cd ../desktop && node --test "test/*.test.cjs"
  # Linux 无头环境使用 xvfb-run -a；待 CUX-06 修复后执行：
  node scripts/smoke.mjs
  ```
  并在真机图形桌面手动验收：亮/暗色与 5 套调色板切换时窗口控制按钮对比度、托盘弹窗定位、全局快捕快捷键、`anywhereai://` 协议拉起与文件下载。

### ENV-05：macOS 交互式 TCC 权限弹窗、物理多显示器热拔插与刘海屏真机截屏

- **未验证项**：
  macOS 系统原生 TCC 授权弹窗的真实用户交互（麦克风与屏幕录制首次请求、拒绝后引导打开系统设置并恢复授权）、物理外接显示器线缆热拔插后的窗口/桌宠自动回迁，以及带刘海 Retina 屏上桌宠区域框选截屏的真实像素级对齐。
- **环境限制原因**：
  隔离自动化测试无法操作 macOS 系统级 TCC 权限模态窗，亦无物理外接显示器插拔事件。
- **当前已执行的替代验证**：
  - 通过 mock `systemPreferences` / `screen` 事件并在独立 Electron 44 实跑预置越界/超大 `window-state.json` 恢复测试，验证窗口边界夹紧、屏幕权限预检、并发权限合并及 `object-fit: cover` 裁剪数学公式（`main-shell`、`desktop-pet-adversarial`、`speech-and-aux-adversarial` 全通）。
- **目标环境验证步骤 / 命令**（需 macOS 图形桌面 + 外接显示器）：
  - 在测试机重置对应 Bundle ID 的 TCC 权限（`tccutil reset Microphone <bundle-id>`、`tccutil reset ScreenCapture <bundle-id>`）后冷启动签名版 `AnywhereAI.app` → 实测首次弹窗、拒绝引导与授权恢复 → 将主窗与桌宠拖至副屏后拔掉副屏线缆确认自动回迁主屏 → 在刘海内置屏执行桌宠框选截屏核对边缘像素无偏移。

### ENV-06：真实 SenseVoice ONNX 语音模型推理与真实麦克风采集

- **未验证项**：
  桌面本地 `local-speech.cjs` 与中枢 `server/core/src/speech/` 下载完整 SenseVoice ONNX 权重后的真实模型加载与推理、真实麦克风 PCM/WAV 采集、多语种（中/英/粤/日/韩）转写准确率与延迟、内存占用及空闲回收。
- **环境限制原因**：
  本机隔离环境未下载外部百兆级 ONNX 模型文件，且无真实麦克风音频输入回环。
- **当前已执行的替代验证**：
  - `server/core/test/{speech,speech-adversarial}.test.ts` 与 `desktop/test/speech-and-aux-adversarial.test.cjs` 验证了鉴权、base64/WAV 校验、孤儿 worker 清理、mid-response 断连错误包装与并发准备/删除锁；真 Chromium 验证了 `VoiceInput` UI 错误回滚、目录重检解锁及准备/删除状态流转。
- **目标环境验证步骤 / 命令**（需可访问 HuggingFace / `hf-mirror` 且配备真实麦克风的宿主机）：
  - 在桌面客户端或已配置 Core Speech 的中枢进入 `设置 › 语音输入` → 执行模型下载（核验镜像切换、取消与断点/删除重装）→ 验证麦克风实时音量条 → 在对话页 `VoiceBar` 实录中/英混合短句与长句，验证识别上屏、重试与取消。

### ENV-07：真实 macOS Safari / WebKit 浏览器与系统中文输入法引擎（IME）实测

- **未验证项**：
  原生 macOS Safari（WebKit）及 iOS Safari 搭配真实系统中文输入法（macOS 简体拼音 / 搜狗 / 鼠须管 Rime 等）的 `compositionstart` / `compositionend` / `keydown` 实机交互（包括确认候选字 `Enter`、关闭候选框 `Escape` 在 `Overlay`、`CaptureSheet`、`SelectField`、`CommandPalette`、`Composer` 及设置页输入框中的表现）。
- **环境限制原因**：
  本机自动化浏览器环境为 Chromium（`chrome-headless-shell-1255`），无法直接驱动真实 macOS Safari WebKit 与系统 IME 进程。
- **当前已执行的替代验证**：
  - `web/test/ux-theme-ime-overlay.test.ts` 单测 + 真 Chromium 合成 `CompositionEvent` + `KeyboardEvent`（覆盖 `isComposing: true`、`keyCode: 229` 及 `compositionend` 后 0ms 紧随 `Enter`/`Escape` 的 WebKit 竞态）全部通过。
- **目标环境验证步骤 / 命令**（需 macOS Safari + 真实中文输入法）：
  - 运行 `cd web && npm run build && npx vite preview` 并使用原生 macOS Safari 打开 → 在 `Cmd+J` 快速记录、`Overlay` 弹窗、`SelectField` 下拉搜索、以及修复 CUX-07 后的 `Cmd+K` 命令面板与对话输入框中用中文拼音输入法实测 `Enter` 上屏英文与 `Escape` 取消候选框，确认零误提交、零误关弹窗、零误触快捷键。
