# 首页工作台（Home / today）

路由 id 仍为 `today`，标签为「首页 / Home」。首页只做一件事：一眼看全。所有组件只展示摘要，点击才跳转，首页本身不会自动导航，也不内嵌原始 markdown。「文档」页是按目录浏览与写笔记的地方。

## 组件模型

- 组件实现：`web/src/widgets/index.tsx`，每个组件接收 `{ go, settings }`。
- 注册表：`WIDGET_COMPONENTS`（组件）与 `lib/workbench.ts` 的 `WIDGET_SPECS`（机器可读契约：id、`core: true`、默认栏、设置项的 type / min / max / default / enum）。组件用 `numSetting(id, settings, key)` 读设置。
- 现有组件：`schedule` 今日日程、`todos` 待办（每项带 ▶ 启动，走 `useTodoLaunch()`，调用点只有 `TodoRow` 一处）、`inbox` 需要你、`agents` 代理、`running` 任务、`projects` 项目下一步、`recent_docs` 最近文档、`capture` 快速记录、`calendar` 迷你月历、`week_stats` 本周进度、`pinned` 置顶。
- 新增组件：写组件、加进 `WIDGET_COMPONENTS`、在 `WIDGET_SPECS` 与 `WidgetId` 里登记（并补 `system/AGENTS.md`，`node scripts/check-guides.mjs` 会检查）、在 `i18n/{zh,en}/today.ts` 增加 `home.widget.<id>`。

## 首页只读，定制在「设置 → 首页」

首页（`pages/today`）没有编辑模式、拖拽、尺寸或添加组件的界面，只渲染文档 `system/home`，只保留一条校验提示（第一条错误 + 「查看源文档」）。定制是设置里的事（`pages/settings/Home.tsx`）：

- 当前布局的只读预览（主栏 / 侧栏的卡片与块）。
- 「让 Agent 定制」：`prefillDraft('se_chief', '/customize-docs 请定制首页（文档 system/home）：我想要')`（`features/chat/prefill.ts`）+ `go('chat', 'se_chief')`，聊天页把它放进总管会话的输入框草稿。
- 「查看源文档」：`go('docs', 'system/home')`。「恢复默认」：改写为 `defaultWorkbenchText(lang)`，toast 带撤销。

## 布局 = 一篇文档（`system/home`，`type: workbench`）

正文存在 store 的 `documentBodies`，写入走 `putDocumentBody`，有修订记录。每次文档变化首页重新解析，所以在文档页或被 Agent 改了立即生效。

```markdown
---
type: workbench
created: 2026-11-01
density: normal      # compact | normal | relaxed
accent: default      # default | warm | cool
cards: bordered      # bordered | plain | divided
greeting: true       # true | false
---
# 首页工作台
> （说明文字，保留即可）

## main
### 今日日程

（widget 围栏）schedule {days: 2}

### 论文待办

（query 围栏）tasks project=论文项目A due=week

### 本周重点
普通 Markdown 文字。

![[projects/paper-a#目标]]

## side
### 需要你
（widget 围栏）inbox
```

- 只有 `## main`（宽栏）与 `## side`（窄栏）；最多一个侧栏。窄屏上侧栏卡片排在主栏之后。
- 每个 `###` 是一张卡片；卡片里按顺序放块：
  - ` ```widget `：一行 `id` 或 `id {key: value}`，内置组件，全文档每个组件一次。
  - ` ```query `：一条查询（目前只有 `tasks …`）。
  - 普通 Markdown：沙箱——不渲染 HTML（`E_WB_HTML`）、不执行脚本，只有 http(s) 链接可点；内部文档用 `[[wikilink]]`。
  - `![[文档#小节]]`：独占一行的只读嵌入，显示该节（最多 40 行），带「打开原文」；找不到文档 / 小节时显示提示；嵌入里的嵌入不展开。
  - 兼容：`## main` 下直接写 `- 组件id {设置}` = 只含该组件的卡片。
- 只含一个组件的卡片，首页直接显示该组件（`###` 标题只是备注）；其他卡片显示标题与各块。
- 上限（`HOME_LIMITS`）：12 张卡片（main + side）、每卡 8 块、每段文字 2000 字、整篇 20000 字、嵌入 40 行（`E_WB_LIMIT`）。
- 出错的块在首页就地显示为错误卡片（消息 + 怎么改 + 行号），其余卡片照常显示；文档页保存时仍报告全部错误。无法理解的内容（错误块、未知 `##` 小节、`## main` 与第一张卡片之间的 `>` 注释）在写回时原样保留（`serializeWorkbench`）。
- 迁移：首次进入时若发现旧 `aa.workbench.v2`，转换后删除该键。

### 机器可读契约 `WIDGET_SPECS`

每个内置组件一条：`id`、`core: true`、`title`、`defaultSize`、`does`、`settings`。设置项 `SettingSpec` = `{type:'int', min, max, default}` | `{type:'enum', values, default}` | `{type:'bool', default}`。校验器按它检查键与值；`system/AGENTS.md` 的组件表由它生成。当前组件：`schedule {days 1–7, 默认 1}`、`todos {limit 1–20, 默认 7}`、`projects {limit 1–20, 默认 4}`、`recent_docs {limit 1–20, 默认 4}`，其余（`inbox agents capture calendar week_stats pinned running`）无设置。

### 校验错误

形状统一：`{ code, line, params, expected, fix }`（`expected` / `fix` 是给 Agent 的英文；文档页按 `code` 本地化 `docs.err.<CODE>.{msg,expect,fix}`）。

| 错误码 | 含义 |
|---|---|
| `E_WB_TYPE` / `E_WB_FM_VALUE` | type 不是 workbench / density、accent、cards、greeting 取值非法 |
| `E_WB_SECTION_UNKNOWN` | 出现 `## main` / `## side` 之外的二级标题 |
| `E_WB_ITEM_FORMAT` | widget 块不是一行 `id [{…}]`；query 为空 |
| `E_WB_WIDGET_UNKNOWN` / `E_WB_WIDGET_DUP` | 组件 id 不存在 / 重复 |
| `E_WB_SETTING_FORMAT` / `_KEY` / `_VALUE` | 设置不是 `键: 值` / 无此键 / 超范围或类型不对（params 含 `expect`） |
| `E_WB_HTML` | 卡片文字含 HTML 标签 |
| `E_WB_EMBED_FORMAT` | 嵌入括号不全或不独占一行 |
| `E_WB_LIMIT` | 超过上限（`what` = cards / blocks / text / chars） |

代码：`lib/workbenchDoc.ts`（`parseWorkbench` / `serializeWorkbench` / `validateWorkbench` / `defaultWorkbenchText` / `extractSection`，纯函数）、`lib/workbench.ts`、`pages/today/{index,Cards}.tsx`。自检：`node scripts/workbench-doc.mjs`。

## 常驻指南（AGENTS.md）与 skill

### 指南

知识库里放 `AGENTS.md`（`type: guide`，演示数据在 `pages/docs/guides.ts`，树节点在 `data/mock.ts`）：

| 路径 | 内容 |
|---|---|
| `AGENTS.md`（根） | 知识库索引与总则：有哪些目录 / 文档类型；读写前必须读规则链；结构化校验错误怎么改；破坏性改动先问用户；不要手改 `todo:` / `event:` 机器注释字段；任务行语法摘要（状态、机器 key，细节见 `todo-sessions.md` §12） |
| `system/AGENTS.md` | 首页文档完整格式：所有块类型、内置组件与设置 / 上限 / 默认（由 `WIDGET_SPECS` 生成）、可复制示例、常见错误与修复、如何验证、新目录与接入首页 |
| `calendar/AGENTS.md` | 日程行语法、字段、系统字段、错误与修复（取自 `lib/mdEvents.ts`） |

`node scripts/check-guides.mjs`：`system/AGENTS.md` 含每个组件 id 与设置键（及范围 / 默认）；根指南含每个待办状态与机器 key；日历指南含每个日程字段；所有指南能通过文档校验器。

### 工具契约（`lib/guides.ts`，纯函数）

- `requiredGuides(docPath)`：从根到文档所在目录的 `AGENTS.md` 链，最近的在最后。`system/home` → `['AGENTS.md', 'system/AGENTS.md']`。
- `doc_read(path)`：结果附带这条链的正文（`attachGuides(docPath, getBody)` → `{ guides, receipts, text }`），会话记下 `GuideReceipt { path, hash, at }`。
- `doc_write(path)`：`source=agent` 且链上存在的某份指南没有回执（或指南之后改过，hash 不符）→ 拒绝，返回结构化错误 `E_GUIDE_UNREAD { code, line, params:{paths, doc}, expected, fix: 'read <paths> first' }`（`guideIssue` / `validate(body, writeCtx)`）。人工与同步写入不受影响。
- 前端能做的：`docWrite({ path, body, source, receipts, getBody, validate, put })`——先查指南、再校验、通过才写；目前聊天流程是演示，没有 Agent 真写文档的调用点，真正的强制由中枢执行。
- 外部 CLI Agent（Claude Code / Codex 等）：以知识库为 cwd 时本来就会自动读取沿路的 `AGENTS.md` / `CLAUDE.md`，等价于 `doc_read` 附带规则链；中枢仍按同一规则在 `doc_write` 处校验回执。

### Skill：`/customize-docs`

内置 skill 注册表 `lib/skills.ts`，skill 文本在 `src/skills/customize-docs.md`（Vite `?raw` 引入）：frontmatter 有 `id`、中英 `label` / `when`、必读 `guides`、可用 `tools`（`doc_read`、`doc_write`、`doc_validate`），正文按语言分段，含步骤（读 AGENTS.md 链 → 计划 → 改文档 → 校验 → 汇报差异与撤销方法）与检查清单。新目录只是普通 Markdown 文件夹；接入首页是单独、可选的一步（在 `system/home` 加 `query` 卡片或嵌入），写在 skill 与 `system/AGENTS.md` 里。

聊天输入框输入 `/` 会列出 skill（`/customize-docs`）；选中后草稿变为 `/customize-docs `，消息以该前缀发送。演示用 `lib/mockAgentRun.ts` 识别前缀：先 `doc_read` 规则链与 `system/home`，给出计划，不真的写文档。

## 文档页

- 左侧文件树、搜索、最近、反链保持不变。
- 新增「新建笔记」：在「我的笔记」目录下创建用户自己的笔记，正文通过 `putDocumentBody` 保存，笔记索引存 `localStorage`（`aa.userNotes`），因为 store 暂无创建文档的 action。
