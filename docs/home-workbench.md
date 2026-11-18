# 首页工作台（Home / today）

路由 id 仍为 `today`，标签为「首页 / Home」。首页只做一件事：一眼看全。所有组件只展示摘要，点击才跳转，首页本身不会自动导航，也不内嵌原始 markdown。「文档」页是按目录浏览与写笔记的地方。

## 组件模型

- 组件实现：`web/src/widgets/index.tsx`，每个组件接收 `{ go, settings }`。
- 注册表：`WIDGET_COMPONENTS`（组件）与 `lib/workbench.ts` 的 `WIDGET_REGISTRY`（默认大小、是否默认开启）。
- 现有组件：`schedule` 今日日程、`todos` 待办（每项带 ▶ 启动，走 `useTodoLaunch()`，调用点只有 `TodoRow` 一处）、`inbox` 需要你、`agents` 代理、`running` 任务、`projects` 项目下一步、`recent_docs` 最近文档、`capture` 快速记录、`calendar` 迷你月历、`week_stats` 本周进度、`pinned` 置顶。
- 新增组件：写组件、加进 `WIDGET_COMPONENTS`、在 `WIDGET_REGISTRY` 与 `WidgetId` 里登记、在 `i18n/{zh,en}/today.ts` 增加 `home.widget.<id>`。

## 布局 schema（`aa.workbench.v1`）

```json
{
  "v": 1,
  "cols": 2,
  "density": "normal",
  "showGreeting": true,
  "accent": "default",
  "slots": [
    { "id": "slot_todos", "widgetId": "todos", "size": "md", "order": 1,
      "settings": { "count": 5 } }
  ]
}
```

- `cols`：1 到 3，窄屏自动降列。
- `size`：`sm` / `md` / `lg`，对应列跨度。
- `density`：`compact` / `normal` / `relaxed`。
- `accent`：只能取设计 token（`default` / `warm` / `cool`），不接受任意颜色。
- `settings`：每个组件自己的选项（如范围、条数）。
- 读取时校验并迁移，非法或旧版本回退到默认布局。`v` 升级时在 `loadLayout` 里加迁移分支。
- 整份布局是纯 JSON，后续可以作为一篇文档同步。

## 编辑模式

首页右上「编辑工作台」。可添加、移除、上移/下移（键盘可用）、拖拽排序、切换 S/M/L、列数、密度、问候显示，以及预设「专注 / 全览 / 极简」；「恢复默认」清除本地存储。

## 文档页

- 左侧文件树、搜索、最近、反链保持不变。
- 新增「新建笔记」：在「我的笔记」目录下创建用户自己的笔记，正文通过 `putDocumentBody` 保存，笔记索引存 `localStorage`（`aa.userNotes`），因为 store 暂无创建文档的 action。
