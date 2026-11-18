// Resident guides (AGENTS.md) of the demo vault, zh + en. Seeded into BODIES (pages/docs/data.ts), tree nodes in data/mock.ts.
// Lists that must match the code (widgets + settings, todo states / machine keys, event fields) are generated from it, so a guide
// can't drift; scripts/check-guides.mjs verifies it. Examples sit inside fences (4 backticks wrap the 3-backtick ones) so the todo / event
// parsers never mistake them for real lines.
// Read-order contract: lib/guides.ts. Spec: platform/docs/home-workbench.md §Guides.
import type { Lang } from '../../data/types'
import { HOME_LIMITS, WIDGET_SPECS, describeSetting } from '../../lib/workbench'
import { TODO_META_KEYS, TODO_PRIOS, TODO_STATES } from '../../lib/mdTodos'
import { EVENT_BYS, EVENT_META_KEYS, EVENT_STATUSES, EVENT_TAGS } from '../../lib/mdEvents'

export const GUIDE_PATHS = { root: 'AGENTS.md', system: 'system/AGENTS.md', calendar: 'calendar/AGENTS.md' } as const

const doc = (...lines: string[]) => lines.join('\n')
const F3 = '```', F4 = '````'
const fm = () => ['---', 'type: guide', 'created: 2026-11-18', '---']

const STATE_ZH: Record<string, string> = { open: '未开始', ready: '可启动', launching: '启动中', running: 'Agent 在做', waiting_user: '等你回答', review: '待你验收', done: '已完成', blocked: '被阻塞', failed: '失败', cancelled: '已取消' }
const STATE_EN: Record<string, string> = { open: 'not started', ready: 'ready to launch', launching: 'launching', running: 'agent is working', waiting_user: 'waiting for you', review: 'awaiting your review', done: 'done', blocked: 'blocked', failed: 'failed', cancelled: 'cancelled' }
const KEY_ZH: Record<string, string> = { state: '待办状态', by: '谁创建', sessions: '绑定的会话', active: '当前会话', task: '关联任务', launch: '启动参数(JSON)', parent: '父待办', recur: '重复规则', sensitive: '敏感标记', blocked: '阻塞原因', notes: '备注', accept: '验收标准', links: '链接', src: '来源', result: '结果摘要' }
const KEY_EN: Record<string, string> = { state: 'todo state', by: 'creator', sessions: 'bound sessions', active: 'current session', task: 'linked task', launch: 'launch params (JSON)', parent: 'parent todo', recur: 'recurrence', sensitive: 'sensitive flag', blocked: 'blocked reason', notes: 'notes', accept: 'acceptance criteria', links: 'links', src: 'source', result: 'result summary' }

/* ------------------------------------------------------------------ root */
const root = (lang: Lang): string => {
  const zh = lang === 'zh'
  const states = TODO_STATES.map((s) => `\`${s}\`（${(zh ? STATE_ZH : STATE_EN)[s] ?? s}）`).join(zh ? '、' : ', ')
  const keys = TODO_META_KEYS.map((k) => `\`${k}\`=${(zh ? KEY_ZH : KEY_EN)[k] ?? k}`).join(zh ? '；' : '; ')
  return zh ? doc(
    ...fm(), '# AGENTS.md · 知识库总则', '',
    '> 常驻规则。读或写这个知识库里的任何文档之前，先读它，再读该文档所在目录链上更近的 AGENTS.md。', '',
    '## 必须遵守', '',
    '1. **先读规则链。** 动任何文档前，按「根 `AGENTS.md` → 每一级目录的 `AGENTS.md`（越近越靠后）」读完整条链。读文档（`doc_read`）时系统会把这条链附在结果里；没读就写会被拒绝（`E_GUIDE_UNREAD`）。',
    '2. **近的覆盖远的。** 目录里的 AGENTS.md 只补充或收紧根规则，冲突时以更近的为准。',
    '3. **写完必须校验。** 用 `doc_validate`（`doc_write` 也会校验）。错误是结构化的：`code` / `line` / `expected` / `fix`。照 `fix` 改，再试；不要绕过校验、不要删掉校验失败的内容了事。',
    '4. **破坏性改动先问用户。** 删文档、清空或整篇重写、批量替换、改 `system/` 下的文档、改别人写的内容：先说清「会改什么、怎么撤销」，等用户确认。',
    '5. **只改必要的行。** 看不懂的内容（未知 key、注释、`<!-- agent:… -->` 来源标记）原样保留。',
    '6. **不要手改系统字段。** 行末 `todo:` / `event:` 机器注释里的 id 和机器字段由系统维护；新建行不要自己编 id，让系统补。',
    '7. **写入要可追溯。** 你写的行末尾保留或加上 `<!-- agent:你的名字@0m -->` 来源标记。',
    '8. **不确定就问。** 缺信息时问用户，不要猜日期、人名、路径。', '',
    '## 目录与文档类型', '',
    '| 目录 | 放什么 | `type` | 另有 AGENTS.md |', '|---|---|---|---|',
    '| `journal/` | 日记，一天一篇 | `daily` | 否 |',
    '| `calendar/` | 日程，每月一篇 `YYYY-MM` | `calendar` | 是 |',
    '| `projects/` | 项目，及其日志、决策 | `project` `project-log` `project-decisions` | 否 |',
    '| `research/` `people/` `areas/` | 论文、人物、长期领域 | `paper` `person` `area` | 否 |',
    '| `inbox/` | 收集箱，杂事待办 `inbox/tasks` | `tasks` | 否 |',
    '| `system/` | 规则与首页 | `system` `workbench` `guide` | 是 |', '',
    '首页或指南被改乱了：用 `/restore-pack` 技能从启动包（`pack_list` / `pack_diff` / `pack_reset`）恢复，先给用户看差异并确认，不要手工重写。', '',
    '新目录就是一个普通的 Markdown 文件夹：建目录、放文档、每篇带 `type` 与 `created` 两个 frontmatter 字段即可。要让它出现在首页，是另一个可选步骤，见 `system/AGENTS.md`。目录需要专属规则时，在里面放一份 `AGENTS.md`。', '',
    '## 任务行语法（摘要）', '',
    F4 + 'md',
    '- [ ] 补交叉实验 @due(2026-11-20) @prio(high) <!-- todo:t1 state=running by=agent -->',
    F4, '',
    `- 可见部分是普通 Markdown：\`- [ ]\` 未完成，\`- [x]\` 已完成；\`@due\`（括号内写真实日期，格式见上例）；\`@prio(${TODO_PRIOS.join('|')})\`；\`@project(名)\`（在项目文档里默认就是该项目，不写）。`,
    '- 新建待办：只写可见部分，不写 `todo:` 机器注释，系统会补 id。放在所属项目文档的「待办」章节，或 `inbox/tasks`。',
    `- 状态 \`state\`：${states}。已勾选的行忽略 state。`,
    `- 机器字段（系统维护，不要手改）：${keys}。`,
    '- 完整语法、绑定规则与不变量：`platform/docs/todo-sessions.md` §12。日程行语法见 `calendar/AGENTS.md`。', '',
    '## 校验错误：怎么改', '',
    '| 错误码 | 意思 | 怎么改 |', '|---|---|---|',
    '| `E_GUIDE_UNREAD` | 没读规则链就写 | 先读错误里列出的 AGENTS.md，再重试 |',
    '| `E_FM_MISSING` `E_FM_REQUIRED` `E_FM_TYPE` | frontmatter 缺失 / 缺 `type`、`created` / type 未知 | 补 `---` 块，type 取已有类型 |',
    '| `E_DATE_FORMAT` | 日期不是真实的 `YYYY-MM-DD` | 改成 `2026-11-20` 这种写法 |',
    '| `E_TASK_FORMAT` | 任务行不是 `- [ ] 文本` / `- [x] 文本` | 方括号里只放空格或 x，后面空一格再写文本 |',
    '| `E_TODO_STATE` `E_TODO_PRIO` `E_TODO_META` `E_TODO_ID_DUP` | 待办的状态 / 优先级 / 机器注释 / id 重复有问题 | 改成上面列出的取值；重复的 id 删掉让系统重新分配 |',
    '| `E_EVENT_*` | 日程行问题 | 见 `calendar/AGENTS.md` |',
    '| `E_WB_*` | 首页文档问题 | 见 `system/AGENTS.md` |',
    '| `E_FENCE_UNCLOSED` `E_QUERY_VERB` `E_MARK_FORMAT` | 代码块没闭合 / 查询只支持 `tasks` / 来源标记格式 | 补上结尾的围栏行；第一个词用 `tasks`；标记写成 `<!-- agent:名字@35m -->` |',
  ) : doc(
    ...fm(), '# AGENTS.md · Vault rules', '',
    '> Resident rules. Before reading or writing any document in this vault, read this file, then every closer AGENTS.md on the document’s directory chain.', '',
    '## Rules', '',
    '1. **Read the guide chain first.** Before touching a document read root `AGENTS.md` → the `AGENTS.md` of each directory down to the document’s (nearest last). Reading a document (`doc_read`) attaches the chain; writing without having read it is rejected (`E_GUIDE_UNREAD`).',
    '2. **Closer wins.** A directory’s AGENTS.md adds to or tightens the root rules; on conflict the nearer one applies.',
    '3. **Validate every write.** Use `doc_validate` (`doc_write` validates too). Errors are structured: `code` / `line` / `expected` / `fix`. Apply the `fix` and retry; never bypass validation or delete the failing content to make it pass.',
    '4. **Ask before destructive changes.** Deleting a document, emptying or rewriting a whole one, bulk replace, editing anything under `system/`, editing what someone else wrote: say what changes and how to undo it, then wait for the user’s OK.',
    '5. **Touch only the lines you need.** Keep what you do not understand byte for byte (unknown keys, comments, `<!-- agent:… -->` provenance markers).',
    '6. **Never hand-edit system fields.** The ids and machine fields in the trailing `todo:` / `event:` machine comments belong to the system; do not invent ids for new lines — the system adds them.',
    '7. **Stay traceable.** End the lines you write with `<!-- agent:your-name@0m -->`.',
    '8. **Ask when unsure.** Do not guess dates, names or paths.', '',
    '## Directories and document types', '',
    '| Directory | Holds | `type` | Own AGENTS.md |', '|---|---|---|---|',
    '| `journal/` | daily notes, one per day | `daily` | no |',
    '| `calendar/` | events, one `YYYY-MM` document per month | `calendar` | yes |',
    '| `projects/` | projects, their logs and decisions | `project` `project-log` `project-decisions` | no |',
    '| `research/` `people/` `areas/` | papers, people, long-term areas | `paper` `person` `area` | no |',
    '| `inbox/` | capture box; loose todos in `inbox/tasks` | `tasks` | no |',
    '| `system/` | rules and the home page | `system` `workbench` `guide` | yes |', '',
    'Home page or guides messed up: use the `/restore-pack` skill to restore from the starter pack (`pack_list` / `pack_diff` / `pack_reset`); show the user the diff and get a confirmation first, do not rewrite by hand.', '',
    'A new directory is just a plain Markdown folder: create it, put documents in it, give each `type` and `created` frontmatter. Showing it on the home page is a separate, optional step — see `system/AGENTS.md`. If a directory needs its own rules, put an `AGENTS.md` in it.', '',
    '## Task line syntax (summary)', '',
    F4 + 'md',
    '- [ ] Run the cross experiment @due(2026-11-20) @prio(high) <!-- todo:t1 state=running by=agent -->',
    F4, '',
    `- The visible part is plain Markdown: \`- [ ]\` open, \`- [x]\` done; \`@due\` (a real date in the parentheses, format as in the example); \`@prio(${TODO_PRIOS.join('|')})\`; \`@project(name)\` (omit inside a project document: it defaults to that project).`,
    '- New todo: write only the visible part, no `todo:` machine comment; the system adds the id. Put it in the project’s “Open tasks” section or in `inbox/tasks`.',
    `- \`state\`: ${states}. Ticked lines ignore state.`,
    `- Machine fields (system-owned, do not hand-edit): ${keys}.`,
    '- Full syntax, bindings and invariants: `platform/docs/todo-sessions.md` §12. Event lines: `calendar/AGENTS.md`.', '',
    '## Validation errors: how to fix', '',
    '| Code | Meaning | Fix |', '|---|---|---|',
    '| `E_GUIDE_UNREAD` | wrote without reading the guide chain | read the AGENTS.md files named in the error, then retry |',
    '| `E_FM_MISSING` `E_FM_REQUIRED` `E_FM_TYPE` | frontmatter missing / no `type`, `created` / unknown type | add the `---` block; use an existing type |',
    '| `E_DATE_FORMAT` | not a real `YYYY-MM-DD` date | write it like `2026-11-20` |',
    '| `E_TASK_FORMAT` | task line is not `- [ ] text` / `- [x] text` | only a space or x inside the brackets, one space, then the text |',
    '| `E_TODO_STATE` `E_TODO_PRIO` `E_TODO_META` `E_TODO_ID_DUP` | bad state / priority / machine comment / duplicate id | use the values listed above; delete a duplicated id so the system reassigns it |',
    '| `E_EVENT_*` | event line problem | see `calendar/AGENTS.md` |',
    '| `E_WB_*` | home document problem | see `system/AGENTS.md` |',
    '| `E_FENCE_UNCLOSED` `E_QUERY_VERB` `E_MARK_FORMAT` | unclosed code fence / queries only support `tasks` / provenance marker format | add the closing fence line; start with `tasks`; write `<!-- agent:name@35m -->` |',
  )
}

/* ---------------------------------------------------------------- system */
const system = (lang: Lang): string => {
  const zh = lang === 'zh'
  const rows = WIDGET_SPECS.map((w) => {
    const st = Object.entries(w.settings)
    const d = (x: (typeof st)[number][1]) => x.type === 'int' ? (zh ? `整数 ${x.min}–${x.max}` : `integer ${x.min}–${x.max}`) : describeSetting(x)
    const settings = st.length ? st.map(([k, x]) => `\`${k}\`: ${d(x)}${zh ? '，默认 ' : ', default '}${String(x.default)}`).join(zh ? '；' : '; ') : (zh ? '无' : 'none')
    return zh ? `| \`${w.id}\` | ${w.title.zh} | ${w.does.zh} | ${settings} | ${w.defaultSize === 'sm' ? '侧栏' : '主栏'} |` : `| \`${w.id}\` | ${w.title.en} | ${w.does.en} | ${settings} | ${w.defaultSize === 'sm' ? 'side' : 'main'} |`
  })
  const L = HOME_LIMITS
  const example = [
    '---', 'type: workbench', 'created: 2026-11-01', 'density: normal', 'accent: default', 'cards: bordered', 'greeting: true', '---',
    zh ? '# 首页工作台' : '# Home workbench', '',
    '## main', '',
    zh ? '### 今日日程' : '### Schedule', '', F3 + 'widget', 'schedule {days: 2}', F3, '',
    zh ? '### 论文待办' : '### Paper to-dos', '', F3 + 'query', zh ? 'tasks project=论文项目A due=week' : 'tasks project=Paper-A due=week', F3, '',
    zh ? '### 本周重点' : '### This week', '', zh ? '专注 rebuttal，其余往后排。' : 'Focus on the rebuttal; everything else can wait.', '',
    zh ? '### 项目目标' : '### Project goal', '', '![[projects/paper-a#' + (zh ? '目标' : 'Goal') + ']]', '',
    '## side', '',
    zh ? '### 需要你' : '### Needs you', '', F3 + 'widget', 'inbox', F3,
  ]
  return zh ? doc(
    ...fm(), '# system/AGENTS.md · 首页文档格式', '',
    '> 改 `system/home`（首页）前读完本文。首页只读，布局全部由这篇文档决定；你改文档，首页立刻变。先读根 `AGENTS.md`。', '',
    '## 文档骨架', '',
    '- frontmatter：`type: workbench`（必须）、`created`，可选 `density`（compact | normal | relaxed）、`accent`（default | warm | cool）、`cards`（bordered | plain | divided）、`greeting`（true | false）。',
    '- 第一个 `## ` 之前是说明文字，原样保留。',
    '- 只有两个二级标题：`## main`（宽栏）与 `## side`（窄栏）。最多一个侧栏，不要写别的 `##`（会报 `E_WB_SECTION_UNKNOWN`）。',
    '- 每个 `###` 标题是一张卡片，卡片里按顺序放块。', '',
    '## 卡片里能放的块', '',
    '| 块 | 写法 | 说明 |', '|---|---|---|',
    '| `widget` | 代码围栏，语言标记写 `widget`，里面一行 `id` 或 `id {设置}` | 内置组件，见下表；每个组件全文档只能出现一次 |',
    '| `query` | 代码围栏，语言标记写 `query`，里面一条查询 | 实时任务列表，目前只支持 `tasks`：`tasks project=名 due=today|week|overdue done=false|true|any by=agent` |',
    '| 文字 | 普通 Markdown | 沙箱：不能有 HTML 标签和脚本（`E_WB_HTML`）；只有 http(s) 链接可点 |',
    '| 嵌入 | 单独一行 `![[文档路径或标题#小节]]` | 只读显示另一篇文档的一节，卡片上有「打开原文」；不要在嵌入里放嵌入 |',
    '| 兼容写法 | `## main` 下直接写 `- 组件id {设置}` | 旧写法：等于一张只含这个组件的卡片 |', '',
    '只含一个组件的卡片，首页直接显示该组件（`###` 标题只是备注）；其余卡片显示标题和块。出错的块在首页显示为就地的错误卡片，其余内容照常显示。', '',
    '## 内置组件与设置（`WIDGET_SPECS`）', '',
    '| id | 标题 | 作用 | 设置 | 默认栏 |', '|---|---|---|---|---|', ...rows, '',
    `上限：全文档最多 ${L.cards} 张卡片（main + side 合计）、每张卡片 ${L.blocksPerCard} 个块、每段文字 ${L.mdChars} 字、整篇 ${L.docChars} 字、嵌入最多显示 ${L.embedLines} 行（\`E_WB_LIMIT\`）。`, '',
    '## 完整示例（可直接复制）', '',
    F4 + 'md', ...example, F4, '',
    '## 常见错误与修复', '',
    '| 错误码 | 原因 | 修复 |', '|---|---|---|',
    '| `E_WB_TYPE` | `type` 不是 workbench | 改成 `type: workbench` |',
    '| `E_WB_FM_VALUE` | density / accent / cards / greeting 取值非法 | 取上面列出的值 |',
    '| `E_WB_SECTION_UNKNOWN` | 出现 main / side 之外的 `##` | 改名为 main 或 side，或删掉 |',
    '| `E_WB_ITEM_FORMAT` | widget 块不是一行 `id {设置}`；空 query | 一个组件一个围栏，一行内容 |',
    '| `E_WB_WIDGET_UNKNOWN` | 组件 id 不存在 | 用上表的 id；要的功能没有就用 `query` 或嵌入，不要自造 id |',
    '| `E_WB_WIDGET_DUP` | 同一组件出现两次 | 删掉一个 |',
    '| `E_WB_SETTING_FORMAT` `E_WB_SETTING_KEY` `E_WB_SETTING_VALUE` | 设置不是 `键: 值` / 没有这个键 / 超出范围或类型不对 | 按上表的键与范围改 |',
    '| `E_WB_HTML` | 文字里有 HTML 标签 | 删掉，或放进行内代码 / 代码块 |',
    '| `E_WB_EMBED_FORMAT` | 嵌入括号不全或不是独占一行 | 写成 `![[路径#小节]]` 独占一行 |',
    '| `E_WB_LIMIT` | 超出上限 | 合并 / 删卡片；长内容改嵌入 |',
    '| `E_QUERY_VERB` | query 第一个词不是 `tasks` | 改成 `tasks …` |', '',
    '## 怎么验证', '',
    '1. 写完调用 `doc_validate system/home`，必须没有错误。',
    '2. 打开首页看一眼：错误块会显示为错误卡片并带行号。',
    '3. 向用户汇报：改了哪些卡片、前后差异、怎么撤销（文档页「修订」里恢复上一版，或设置 → 首页 →「恢复默认」）。', '',
    '## 新目录与接入首页', '',
    '新目录只是普通 Markdown 文件夹，**建目录本身不会动首页**。想让它出现在首页是单独的、可选的一步：编辑 `system/home`，在 `## main` 或 `## side` 下加一张卡片——用 `query` 卡片显示它里面的任务，或用 `![[目录/文档#小节]]` 嵌入其中的一节。只加一张卡片，别改其他卡片。',
  ) : doc(
    ...fm(), '# system/AGENTS.md · Home document format', '',
    '> Read this before changing `system/home` (the home page). The home page is read-only; this document alone decides the layout, and edits show up at once. Read the root `AGENTS.md` first.', '',
    '## Skeleton', '',
    '- Frontmatter: `type: workbench` (required), `created`, optional `density` (compact | normal | relaxed), `accent` (default | warm | cool), `cards` (bordered | plain | divided), `greeting` (true | false).',
    '- Everything before the first `## ` is intro text, kept as is.',
    '- Only two level-2 headings: `## main` (wide column) and `## side` (narrow column). At most one side column; any other `##` is `E_WB_SECTION_UNKNOWN`.',
    '- Each `###` heading is a card; blocks go inside it, in order.', '',
    '## Blocks a card may hold', '',
    '| Block | Syntax | Notes |', '|---|---|---|',
    '| `widget` | a code fence tagged `widget` holding one line `id` or `id {settings}` | built-in widget, table below; each widget appears once per document |',
    '| `query` | a code fence tagged `query` holding one query | live task list; only `tasks` for now: `tasks project=NAME due=today|week|overdue done=false|true|any by=agent` |',
    '| text | plain Markdown | sandboxed: no HTML tags, no scripts (`E_WB_HTML`); only http(s) links are clickable |',
    '| embed | a line of its own: `![[path-or-title#Section]]` | read-only view of one section of another document, with an “open source” link; no embeds inside embeds |',
    '| legacy | `- widget_id {settings}` directly under `## main` | old shorthand: a card holding just that widget |', '',
    'A card holding only one widget shows that widget as is (the `###` title is a remark); other cards show the title and their blocks. A broken block renders as an inline error card; the rest of the page is unaffected.', '',
    '## Built-in widgets and settings (`WIDGET_SPECS`)', '',
    '| id | Title | Does | Settings | Default column |', '|---|---|---|---|---|', ...rows, '',
    `Limits: at most ${L.cards} cards in the whole document (main + side together), ${L.blocksPerCard} blocks per card, ${L.mdChars} characters per text block, ${L.docChars} characters per document, embeds show at most ${L.embedLines} lines (\`E_WB_LIMIT\`).`, '',
    '## Complete example (copy-paste)', '',
    F4 + 'md', ...example, F4, '',
    '## Common errors and fixes', '',
    '| Code | Cause | Fix |', '|---|---|---|',
    '| `E_WB_TYPE` | `type` is not workbench | set `type: workbench` |',
    '| `E_WB_FM_VALUE` | bad density / accent / cards / greeting | use a listed value |',
    '| `E_WB_SECTION_UNKNOWN` | a `##` other than main / side | rename to main or side, or delete |',
    '| `E_WB_ITEM_FORMAT` | widget block is not one line `id {settings}`; empty query | one fence per widget, one line inside |',
    '| `E_WB_WIDGET_UNKNOWN` | no such widget id | use an id from the table; for anything else use `query` or an embed — never invent ids |',
    '| `E_WB_WIDGET_DUP` | same widget twice | delete one |',
    '| `E_WB_SETTING_FORMAT` `E_WB_SETTING_KEY` `E_WB_SETTING_VALUE` | not `key: value` / unknown key / out of range or wrong type | use the keys and ranges in the table |',
    '| `E_WB_HTML` | an HTML tag in card text | remove it, or put it in inline code / a code fence |',
    '| `E_WB_EMBED_FORMAT` | broken brackets, or not alone on its line | write `![[path#Section]]` on its own line |',
    '| `E_WB_LIMIT` | over a limit | merge / delete cards; use an embed for long content |',
    '| `E_QUERY_VERB` | first word of a query is not `tasks` | write `tasks …` |', '',
    '## How to verify', '',
    '1. After writing run `doc_validate system/home`; there must be no errors.',
    '2. Open the home page: broken blocks show as error cards with a line number.',
    '3. Report to the user: which cards changed, before / after, and how to undo (restore the previous revision in the Docs page, or Settings → Home → Restore default).', '',
    '## New directories and wiring into home', '',
    'A new directory is just a plain Markdown folder; **creating it never touches the home page**. Showing it on home is a separate, optional step: edit `system/home` and add one card under `## main` or `## side` — a `query` card for its tasks, or a `![[dir/doc#Section]]` embed of one of its sections. Add only that card; leave the others alone.',
  )
}

/* -------------------------------------------------------------- calendar */
const calendar = (lang: Lang): string => {
  const zh = lang === 'zh'
  const ev = [
    '- 2026-11-20 09:30-10:30 组会 @loc(会议室) @with(张三,李四) @project(论文项目A) <!-- event:e1 status=confirmed by=agent -->',
    '- 2026-11-20 all-day 讨论期截止 <!-- event:e6 status=confirmed by=human -->',
    '- 2026-11-20..2026-11-22 all-day 会议周 <!-- event:e9 status=pending by=agent -->',
    '- 2026-11-21 23:00-2026-11-22 01:00 夜班',
  ]
  const newEv = '- 2026-11-25 14:00-15:00 和张三对齐 rebuttal @with(张三) <!-- agent:总管@0m -->'
  const newEvEn = '- 2026-11-25 14:00-15:00 Align rebuttal with Alex @with(Alex) <!-- agent:Chief@0m -->'
  const tags = EVENT_TAGS.map((t) => `\`@${t}(…)\``).join(' ')
  return zh ? doc(
    ...fm(), '# calendar/AGENTS.md · 日程规则', '',
    '> 读写 `calendar/` 下任何文档前读完本文。先读根 `AGENTS.md`。日程就是 Markdown 行，文档是事实来源，日历页只是它的视图。', '',
    '## 文档', '',
    '- 每月一篇 `calendar/YYYY-MM`，frontmatter：`type: calendar`、`created`、`month: YYYY-MM`。行按开始时间从早到晚排。',
    '- 日程也可以内嵌在别的文档里，但**非日历文档里只有行末带 `event:` 机器注释的行才算日程**。', '',
    '## 日程行语法', '',
    F4 + 'md', ...ev, F4, '',
    '- 格式：`- 日期 时间 标题 [标签…] [行末 event 机器注释]`。日期必须是真实的 `YYYY-MM-DD`。',
    '- 时间：`HH:MM-HH:MM`（24 小时，结束晚于开始）；全天写 `all-day`（也认 `全天`）；多天 `起..止 all-day`；跨午夜在结束前写日期，如 `23:00-2026-11-22 01:00`；只写开始时间默认 1 小时。',
    `- 标签（写在标题后，括号内不要有 \`)\`）：${tags}。\`@with\` 用逗号分隔多人。`, '',
    '## 字段', '',
    '| 字段 | 取值 | 谁维护 |', '|---|---|---|',
    `| \`status\` | ${EVENT_STATUSES.map((s) => `\`${s}\``).join(' / ')}（缺省 confirmed） | Agent 新建的写 \`pending\`，用户确认后系统改成 confirmed |`,
    `| \`by\` | ${EVENT_BYS.map((s) => `\`${s}\``).join(' / ')} | 系统 |`,
    '| `synced` `local` `conflict` | 外部日历同步状态 | 系统，**不要手改** |',
    '| `event:ID` 里的 id | 稳定标识，同一文档内唯一 | 系统，**不要手编** |', '',
    `机器注释里的 key 只有：${EVENT_META_KEYS.map((k) => `\`${k}\``).join('、')}；其他 key 原样保留。`, '',
    '## 新建 / 修改日程', '',
    '1. 新建：只写可见部分，加到当月文档（没有就先建 `calendar/YYYY-MM`），按时间插到正确位置；不要写 event 机器注释，系统会补 id 和 `status=pending by=agent`。',
    '2. 改期 / 改标题：只改那一行的可见部分，保留行尾注释原样。',
    '3. 取消：不要删行，让用户在日历页取消（`status=cancelled`）。删行属于破坏性改动，先问用户。',
    '4. 写前检查冲突：同一时间段已有日程就告诉用户，不要悄悄重叠。', '',
    F4 + 'md', newEv, F4, '',
    '## 校验错误：怎么改', '',
    '| 错误码 | 原因 | 修复 |', '|---|---|---|',
    '| `E_EVENT_FORMAT` | 日期开头却不符合语法的行 | 改成 `- 2026-11-20 09:30-10:30 标题` |',
    '| `E_EVENT_TIME` | 时间超范围，或结束不晚于开始 | 用 00:00–23:59；跨午夜在结束前加日期 |',
    '| `E_EVENT_STATUS` | status 不是三种之一 | 改成 pending / confirmed / cancelled |',
    '| `E_EVENT_META` | 机器注释没闭合 / 缺 id / 值格式错 | 补 `-->`；删掉坏注释让系统重建，不要自己编 |',
    '| `E_EVENT_ID_DUP` | 同文档 id 重复 | 删掉重复的 id，让系统重新分配 |',
    '| `E_DATE_FORMAT` | 日期不是真实日期 | 改成 `2026-11-20` |',
  ) : doc(
    ...fm(), '# calendar/AGENTS.md · Calendar rules', '',
    '> Read this before reading or writing anything under `calendar/`. Read the root `AGENTS.md` first. Events are plain Markdown lines: the document is the source of truth, the calendar page is just a view of it.', '',
    '## Documents', '',
    '- One document per month, `calendar/YYYY-MM`; frontmatter `type: calendar`, `created`, `month: YYYY-MM`. Lines are sorted by start time.',
    '- Events may be embedded in other documents, but **outside calendar documents only lines ending in an `event:` machine comment count as events**.', '',
    '## Event line syntax', '',
    F4 + 'md', ...ev, F4, '',
    '- Shape: `- date time title [tags…] [trailing event machine comment]`. The date must be a real `YYYY-MM-DD`.',
    '- Time: `HH:MM-HH:MM` (24-hour, end after start); all-day is `all-day` (`全天` is accepted too); multi-day `from..to all-day`; across midnight put the date before the end: `23:00-2026-11-22 01:00`; a start time alone means one hour.',
    `- Tags (after the title, no \`)\` inside): ${tags}. \`@with\` takes comma-separated names.`, '',
    '## Fields', '',
    '| Field | Values | Owner |', '|---|---|---|',
    `| \`status\` | ${EVENT_STATUSES.map((s) => `\`${s}\``).join(' / ')} (default confirmed) | agents create \`pending\`; the system sets confirmed when the user confirms |`,
    `| \`by\` | ${EVENT_BYS.map((s) => `\`${s}\``).join(' / ')} | system |`,
    '| `synced` `local` `conflict` | external-calendar sync state | system — **never hand-edit** |',
    '| the id in `event:ID` | stable identity, unique per document | system — **never invent one** |', '',
    `Keys in the machine comment: ${EVENT_META_KEYS.map((k) => `\`${k}\``).join(', ')}; any other key is preserved as is.`, '',
    '## Creating / changing events', '',
    '1. Create: write only the visible part into the month document (create `calendar/YYYY-MM` first if missing), at the right place by time; no event machine comment — the system adds the id and `status=pending by=agent`.',
    '2. Reschedule / retitle: change only the visible part of that line; keep the trailing comment untouched.',
    '3. Cancel: do not delete the line — let the user cancel it in the calendar page (`status=cancelled`). Deleting a line is destructive: ask first.',
    '4. Check conflicts before writing: if the slot is taken, tell the user instead of silently overlapping.', '',
    F4 + 'md', newEvEn, F4, '',
    '## Validation errors: how to fix', '',
    '| Code | Cause | Fix |', '|---|---|---|',
    '| `E_EVENT_FORMAT` | line starts with a date but does not match the syntax | write `- 2026-11-20 09:30-10:30 Title` |',
    '| `E_EVENT_TIME` | time out of range, or end not after start | use 00:00–23:59; across midnight put the date before the end time |',
    '| `E_EVENT_STATUS` | status is not one of the three | use pending / confirmed / cancelled |',
    '| `E_EVENT_META` | machine comment unclosed / no id / bad value | add `-->`; delete a broken comment so the system rebuilds it — never make one up |',
    '| `E_EVENT_ID_DUP` | duplicate id in the document | delete the duplicated id so the system reassigns it |',
    '| `E_DATE_FORMAT` | not a real date | write `2026-11-20` |',
  )
}

export const GUIDES: Record<Lang, Record<string, string>> = {
  zh: { [GUIDE_PATHS.root]: root('zh'), [GUIDE_PATHS.system]: system('zh'), [GUIDE_PATHS.calendar]: calendar('zh') },
  en: { [GUIDE_PATHS.root]: root('en'), [GUIDE_PATHS.system]: system('en'), [GUIDE_PATHS.calendar]: calendar('en') },
}
