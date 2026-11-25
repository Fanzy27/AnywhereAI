# 窗口顶栏与页面缓存（shell / titlebar / keep-alive）

> 2026-11-23 顶栏更新：所有页面使用同一个窗口栏，搜索与全局记录按钮已移除；对话的检查器、新建会话移入顶框，删除会话和草稿的额外标题行。手机导航也并入窗口栏。当前设计见 [统一窗口栏交付](backend/unified-window-bar-2026-11-23.md)，前一轮 [顶框收敛记录](backend/titlebar-controls-2026-11-23.md) 属于历史方案。页面缓存机制不因这次顶栏修改而调整。

本文记录两件互相关联的改造：

1. **无边框窗口顶栏**——去掉原来那条「AnywhereAI」文字行，把系统按钮、历史前后退、页面标题、搜索/速记合并成一条连续的拖拽区。
2. **页面缓存（keep-alive）**——切换页面不再重新挂载，滚动位置与组件内部状态原样保留，配合 chunk 预取与 stale-while-revalidate，让「切回去」看起来是瞬时的。

涉及文件见文末。所有改动在桌面、平板、手机三种布局下都验证过。

---

## 一、窗口顶栏（frameless chrome）

### 1.1 为什么要自己画

现代桌面应用（Obsidian、Claude Desktop、DS-Bot…）都不再有一条灰色的系统标题栏，而是让内容一直顶到窗口最上沿，把系统按钮「融进」界面。代价是：**没有系统标题栏就没有默认的拖拽区**——这正是改造前「窗口拖不动」的原因。

三件事必须一起做，缺一不可：

| 要素 | 谁负责 |
|---|---|
| 隐藏系统标题栏 | Electron `BrowserWindow` 的 `titleBarStyle` |
| 给 UI 一条拖拽区 | CSS `-webkit-app-region: drag` |
| 让拖拽区里的按钮还能点 | 子元素 `-webkit-app-region: no-drag` |

### 1.2 主进程（`desktop/src/main.cjs`）

```js
titleBarStyle: MAC ? 'hiddenInset' : 'hidden',
...(MAC ? { trafficLightPosition: { x: 16, y: 16 } }
        : { titleBarOverlay: { color, symbolColor, height: 44 } })
```

- **macOS 用 `hiddenInset`**：红黄绿三个交通灯仍然由系统画在内容区里，位置由 `trafficLightPosition` 控制。用 `hidden` 会把它们一起藏掉，用户就关不了窗口了。
- **Windows / Linux 用 `hidden` + `titleBarOverlay`**：最大/最小/关闭由系统画在右上角，`height` 要和 Web 顶栏高度一致（都取 44px），否则按钮会超出顶栏。
- 顶栏高度是跨层契约，改一处要改三处：`main.cjs` 的 `STRIP_H`、`preload.cjs` 的 `STRIP_H`、`shell.css` 的 `--strip-h` 默认值。目前 **44px**。
- 窗口背景色跟着主题走（`setBackgroundColor`），否则窗口刚出现、页面还没画时会闪一下白。

另外补了两件与顶栏相关的窗口状态：

- **窗口位置/大小/最大化/全屏都会记住**（`window-state.json`）。保存的位置如果已经不在任何显示器上（拔掉外接屏），就丢弃坐标交给系统摆放，避免窗口打开在看不见的地方。
- **全屏状态单独处理**：进出全屏会 `send('aa:fullscreen', bool)`，因为交通灯在全屏时消失，左内边距必须跟着归零。

### 1.3 预加载（`desktop/src/preload.cjs`）

Web 层不能自己去猜「系统按钮画在哪儿」，所以由 preload 直接报给它：

```js
titleBar: {
  style: 'hiddenInset' | 'overlay',
  insetLeft:  84,    // macOS：让开交通灯
  insetRight: 8,     // macOS：右侧没有任何系统按钮
  height: 44,
}
```

Windows/Linux 是 `insetLeft: 8, insetRight: 146`（146 ≈ 三个按钮 + 余量）。`contextIsolation` 仍然开着，桥面仍然是白名单，只是多了 `titleBar / isFullscreen / onFullscreen / toggleMaximize / setTitleBarOverlay` 五个成员——`desktop/scripts/smoke.mjs` 里的白名单断言已同步更新。

### 1.4 Web 层（`lib/native.ts`）

`installChrome()` 在 `main.tsx` 里**渲染之前**调用一次，做四件事：

1. `<html data-chrome="hiddenInset|overlay|web">` —— 让 CSS 能按平台分支。
2. 把 `--strip-inset-left / --strip-inset-right / --strip-h` 三个自定义属性写到 `<html>`。**首帧就有正确的内边距**，不会出现「先画在交通灯下面再跳开」。
3. 监听全屏变化，全屏时把两个 inset 归零（并把 `data-fullscreen` 置为 `on`）。
4. 主题切换时（`data-theme` 变化 + 系统深色）把当前配色通知主进程，重画 Windows/Linux 的系统按钮。

`windowChrome()` 是纯函数版本，任何组件想读当前几何都可以直接调。

### 1.5 结构（`shell/Shell.tsx` + `styles/shell.css`）

原来有两种顶栏：桌面的 `.topbar`（标题 + 两个按钮）和手机的 `.topbar-phone`。现在只有 **一个 `<TopStrip>`**，桌面和手机共用：

```
┌──────────────────────────────────────────────────────────┐
│ [◀][▶]  Inbox                              [+] [⌘K]      │  ← 顶栏（整条是拖拽区）
├────────┬─────────────────────────────────────────────────┤
│ 侧栏   │ 页面内容                                        │
└────────┴─────────────────────────────────────────────────┘
```

- 桌面用 `grid-template-rows: var(--strip-h) 1fr`，顶栏 `grid-column: 1 / -1` 横跨侧栏与内容——一整条连续的拖拽区，不是两段。
- **品牌名不再有文字行**。侧栏顶部只留一个 `Sparkles` 图标（`aria-hidden`），名字只在窗口标题与「关于」里出现。
- **左右内边距**用 `max(--strip-inset-left, env(titlebar-area-x))`：Electron 走自定义属性，浏览器/PWA 若以 Window Controls Overlay 安装则走 `env()`，两者都取不到就是 0。
- **所有可交互子元素都标了 `no-drag`**（`button / a / input / [role=button] / .no-drag`）。这条漏了，按钮就完全点不动——最容易踩的坑。
- **双击最大化**：拖拽区上的双击由系统处理（macOS、Windows 原生行为）。Linux 没有原生行为，交由 `toggleMaximize()` 走 IPC。JS 只在 `e.target === e.currentTarget`（点的是空白处）时动手，避免和系统行为互相取消。
- **手机**：同一条顶栏，额外吃掉 `--safe-top`（刘海/状态栏），高度 44 + safe-top，标题字号放大到 `--fs-lg`。底部标签栏和新增/更多逻辑完全没动。

---

## 二、页面缓存（keep-alive）

### 2.1 结构

`App.tsx` 不再只渲染当前页面，而是维护一组 **page slot**：

```tsx
<Shell ...>
  {slots.map(s => <PageSlot key={s.key} host={s} active={s.page === route.page} />)}
</Shell>
```

- 每个访问过的页面一个 `.page-slot`，**挂在 `.main` 里不卸载**。
- `.main` 自己不再滚动（`overflow: hidden`），**每个 slot 是自己的滚动容器**（`overflow-y: auto`）——这是滚动位置能保留的前提。若仍由外层滚动，所有页面共享一个 `scrollTop`。
- 隐藏用 `visibility: hidden + content-visibility: hidden`，**不用 `display: none`**：`display:none` 会丢滚动位置，而 `content-visibility` 还额外让浏览器跳过隐藏页的排版与绘制。
- 隐藏的 slot 同时带 `inert` + `aria-hidden`：不进 Tab 顺序、不进无障碍树。
- **LRU 上限 5 个**（`KEEP_ALIVE`）。超了就淘汰**最久没看的**那个，当前页永不淘汰。
- `param` 变化（`#/docs/xxx` → `#/docs/yyy`）视为**同一页面内的导航**，复用同一个 slot，不重建。

### 2.2 滚动位置

滚动偏移从 `onScroll` 记录（只在可见时记）。**不能在「变成隐藏」的 layout effect 里读 `scrollTop`**——那时 class 已经切成隐藏态、元素已是 `position: absolute`，读出来是 0，会把要保的值擦掉。恢复时若内容还没铺开（chunk 未到），再补一次 `requestAnimationFrame` 重试。

### 2.3 chunk 预取

- 侧栏/底栏导航项在 `pointerenter` 与 `focus` 时 `prefetchPage(id)`。
- 首屏渲染后，按 `PREFETCH_ORDER` 用 `requestIdleCallback` 依次预取其余页面。**只预取 chunk，不预渲染页面**——渲染仍由 `keep-alive` 按需触发。
- 预取失败会从 pending 表里删掉，不会污染真正的加载。

### 2.4 过渡动效

```css
@media (prefers-reduced-motion: no-preference) {
  .page-slot[data-active="on"] { animation: page-in 110ms var(--ease) both; }
}
```

110ms 的轻微位移 + 淡入（`translateY(3px)` → `0`）：足够提示「换页了」，短到不会被感知成等待。`prefers-reduced-motion: reduce` 下**完全不加动画**。

### 2.5 隐藏页面不许抢输入（`lib/active.tsx`）

keep-alive 的副作用：隐藏页面**还活着**，它的 `window/document` 键盘监听照样触发。收件箱的 J/K/A/X、控制台与日历的 Esc、文档的 `/` 都会同时响应——按一下 J 两个页面一起动。

解决办法是给每个 slot 包一层 `PageActiveProvider`，页面里：

```tsx
const onActive = useActivePage()
useEffect(() => {
  if (!onActive) return                    // 隐藏时不挂监听
  const on = (e: KeyboardEvent) => { ... }
  window.addEventListener('keydown', on)
  return () => window.removeEventListener('keydown', on)
}, [onActive, /* … */])
```

**`onActive` 必须进依赖数组**，否则页面从「可见」变「隐藏」时 effect 不会重跑，监听会漏关。

三个层级别搞混：

| Hook | 何时为真 |
|---|---|
| `useActivePage()` | 我这个**页面**是当前显示的那一页 |
| `useAppActive()` | **整个窗口**在前台（未最小化、未切标签页） |
| `usePageLive()` | 两者都为真 —— 轮询、流式输出、动画用这个 |

Shell 自己的快捷键也加了一条：有 `[role=dialog]` 时不响应数字跳页，免得在速记框里敲 1 就跳走。

### 2.6 数据缓存（`lib/cache.ts`）

keep-alive 解决「切回来」，这个解决「第一次进」和「重开应用」。

```tsx
const { data, refreshing, stale, refresh } = useCached(`inbox:${lang}`, () => api.inbox(), { ttl: 30_000 })
if (!data) return <Skeleton />              // 只有真正没数据时才骨架
return <List dim={stale} items={data} />    // 旧数据先渲染，后台刷新
```

- 命中缓存时**第一帧就有内容**，所以不会闪骨架屏——真正消掉「假的骨架屏闪烁」。
- `refreshing` 用来画一条细进度线，而不是把已有内容换成骨架。
- `persist: true` 时同时写 localStorage（`aa.cache.*`，单条上限 200KB、总量超预算按最旧淘汰），重开应用也能秒开。
- `invalidate(key)` 在破坏性修改后清掉快照。
- `onIdle(fn)`：`requestIdleCallback` 的兜底封装。

---

## 三、页面怎么接入（给写页面的同学）

**什么都不做**就已经能享受 keep-alive（状态保留、滚动保留、chunk 预取、过渡动效）。只有三件事需要你确认：

1. **有全局键盘/窗口监听的页面**，按 §2.5 加 `useActivePage()` 守卫（收件箱、日历、控制台、文档已加，可作为范例）。
2. **异步取数**用 `useCached()` 而不是自己写 `useEffect + setState`，才能拿到 stale-while-revalidate。
3. **不要再自己画顶部标题条**。页面标题已经在顶栏里（`t('nav.' + page)`）。页面内部可以有工具栏（如文档的 `.docs-toolbar`），但不要再出现第二行应用级标题。

`PageProps` 的签名没变（`{ param, go }`），所有既有页面无需改动即可编译通过。

---

## 四、已知取舍与坑

| 事项 | 说明 |
|---|---|
| 顶栏高度三处同步 | `main.cjs` / `preload.cjs` 的 `STRIP_H` 与 `shell.css` 的 `--strip-h`。改一处必须三处一起改。 |
| macOS 全屏时 inset 归零 | 交通灯消失，若仍留 84px 会凭空多一段空白。`native.ts` 与 CSS 都做了。 |
| `no-drag` 必须给交互元素 | 漏标就是「按钮点不动」。已用属性选择器兜底（`button/a/input/[role=button]`）。 |
| Windows 按钮配色 | 由 `setTitleBarOverlay` 在主题切换时重画；系统深色模式跟随 `prefers-color-scheme`。 |
| LRU 淘汰会丢状态 | 超过 5 个页面后，最久未访问的页面会被卸载；再回去是重新挂载（数据靠 `useCached` 快照补齐，滚动位置丢失）。可以调 `KEEP_ALIVE`，但每多一个页面就多一份常驻内存。 |
| 隐藏页面仍在跑 effect | `inert` 挡不住定时器和事件监听，**必须**靠 `useActivePage()`。这是本设计唯一的自觉约定。 |
| 浏览器/PWA | 没有 `window.aaNative` 时 insets 全 0，顶栏退化成普通一条工具条，不显示任何系统按钮占位；`env(titlebar-area-*)` 只在 Window Controls Overlay 安装态生效。 |
| 手机布局 | 同一条顶栏 + `--safe-top`；`.app-phone` 是纵向 flex，顶栏 `flex: none`，`main` 仍然不滚动、slot 自己滚。已验证 390×844 无页面级滚动条。 |

---

## 五、改动文件

**桌面壳**
- `desktop/src/main.cjs` —— frameless 窗口、交通灯位置、titleBarOverlay、全屏事件、窗口状态（含全屏）、显示器校验、顶栏配色 IPC
- `desktop/src/preload.cjs` —— 桥面新增 `titleBar / isFullscreen / onFullscreen / toggleMaximize / setTitleBarOverlay`
- `desktop/scripts/smoke.mjs` —— 白名单断言更新，新增顶栏/拖拽区/inset 三项检查

**Web 外壳**
- `web/src/lib/native.ts` —— `windowChrome / isFullscreen / onFullscreenChange / toggleMaximize / syncTitleBarOverlay / installChrome`
- `web/src/lib/router.tsx` —— 保留 hash 路由与深链；新增 `useHistoryNav()`（前进/后退，含正确的 disabled 状态）
- `web/src/lib/cache.ts` —— **新增**：`useCached`（SWR）、`snapshot/put/invalidate`、`onIdle`
- `web/src/lib/active.tsx` —— **新增**：`useActivePage / useAppActive / usePageLive`
- `web/src/lib/pagePreload.ts` —— **新增**：页面懒加载注册表 + `prefetchPage`（打破 App↔Shell 循环依赖）
- `web/src/App.tsx` —— keep-alive slot 宿主、LRU、滚动保存、chunk 预取调度
- `web/src/shell/Shell.tsx` —— 统一 `<TopStrip>`（历史 + 标题 + 速记/搜索）、移除标题文字行、侧栏/底栏 hover 预取
- `web/src/styles/shell.css` —— 顶栏/拖拽区/no-drag、inset、slot 布局与隐藏、110ms 过场
- `web/src/main.tsx` —— 首帧前 `installChrome()`
- `web/src/i18n/{zh,en}/common.ts` —— `shell.back` / `shell.forward`

**页面（仅最小必要改动：一处 import + 一行 hook + 只读守卫）**
- `web/src/pages/inbox/index.tsx`、`calendar/index.tsx`、`console/index.tsx`、`docs/index.tsx`

**验证**：`cd platform/web && npx tsc -p . --noEmit` 通过；浏览器实测 7 个页面无遮挡/无页面级滚动、keep-alive 与 LRU=5、滚动位置往返一致、前进后退可用、隐藏页不抢键、390×844 手机布局正常、`prefers-reduced-motion` 下无动效。
