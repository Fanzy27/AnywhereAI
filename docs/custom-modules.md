# 自定义文档模块（Custom Modules）设计规格 v0.1

状态：设计稿（只写规格，未改任何源码）。日期：2026-11-20。
补充：平台方案 v1.3 §4（文档系统）、§5（内置功能与写入校验）、§11.2（可替换的部分：结构包 / 模块）；
前端现状见 `web/src/pages/docs/{data,validate,index,parts,markdown}.ts(x)`、`features/DocumentHub.tsx`、`lib/{workbench,workbenchDoc,mdIndex,mdCore}.ts`、
`docs/{home-workbench,todo-sessions}.md`。

> 一句话：**模块 = 一篇 `system/modules/<id>.md` 定义文档**（声明式，没有代码）。
> 内置核心模块在代码里注册、锁定；预设模块以同格式的定义文档随结构包发布、可改；用户/Agent 新建的模块也是定义文档。
> 三者进同一个 `ModuleRegistry`，同一条 `commit()` 管线，同一套五层校验与错误格式。

---

## 0. 读了什么 / 集成点会动的地方（给并行改动的人）

已读：`pages/docs/{data,validate,index,parts,markdown}`、`features/DocumentHub.tsx`、`lib/workbench.ts`、`lib/workbenchDoc.ts`、`lib/mdIndex.ts`、`lib/mdCore.ts`（前 60 行）、`shell/Shell.tsx` 的 `CommandPalette`、`i18n/zh/docs.ts` 的错误码约定、`data/mock.ts` 的文档树、`docs/home-workbench.md`、`docs/todo-sessions.md`（前 80 行）、v1.3 §4/§5/§11。

下表是**本规格要接的现有点**。其他 Agent 正在改 store / widgets / 首页文档 / todos-events markdown，这些点**可能移动**，落地前先 grep 当前名字。

| 现有点（文件 · 符号） | 现状 | 本规格要它变成 | 易变？ |
|---|---|---|---|
| `pages/docs/validate.ts` · `KNOWN_TYPES` `REQUIRED_KEYS` `FIXED_SECTIONS` `validate(body)` | 硬编码常量；`validate` 只收 body | 常量搬进 `CORE_MODULES`；`validate(body, {path, registry, actor, prev})` | 低（我方主改） |
| `pages/docs/validate.ts` · `parseFrontmatter` | 平铺 `key: value`，值不去引号、不解析 `[a, b]` | 增 `parseValue()`：去引号、解析行内列表（见 §2.3） | 低 |
| `pages/docs/validate.ts` · `E_QUERY_VERB` 只认 `tasks` | 其它动词报错 | 动词表来自 registry（`tasks` `docs`） | 中（todos/events 在改） |
| `pages/docs/parts.tsx` · `TYPE_ICON` `typeIcon` `typeLabel` `flatten` `Tree` | 图标/标签硬编码，`docs.type.*` i18n | registry 查 `iconOf(type)` `labelOf(type, lang)`；`docs.type.*` 作为核心类型的 fallback | 低 |
| `pages/docs/index.tsx` · `createNote` `notes` `docs` memo `area` `startEdit/save` | 笔记索引存 `localStorage('aa.userNotes')`；`@projects…` 五个固定 area；系统文档保存前确认 | 「新建」按 registry 出菜单；模块文件夹从 `documentBodies` 路径派生；`@m:<id>` 模块首页；`save()` 带 registry | **高**（home/store 在改） |
| `pages/docs/markdown.tsx` · `QueryBlock` | 只会 `tasks` | 按动词分派；`docs` 动词走 `runQuery` | 中 |
| `features/DocumentHub.tsx` · `AREAS` `documentArea` | 5 个固定 area；`life` 里硬编码 `book travel wish recipe checklist` 类型 | 由 registry 的 `nav.area` 决定；这 5 个类型 id 列入保留字（§3.5） | 低 |
| `lib/workbench.ts` · `WidgetId` 联合类型 `WIDGET_IDS` `WIDGET_REGISTRY` `slotId` | 静态联合类型 | 加 `ModuleWidgetId = \`m:${string}.${string}\``；注册表支持动态项 | **高**（首页在改） |
| `lib/workbenchDoc.ts` · `validateWorkbench` `E_WB_WIDGET_UNKNOWN` `ITEM_RE` | 未知组件 id 报错 | `m:` 开头的 id 去 registry 查；模块停用时降级为警告 `W_WB_MODULE_INACTIVE`；`ITEM_RE` 已允许 `:`（`[^\s{<]+`） | **高** |
| `widgets/index.tsx` · `WIDGET_COMPONENTS` | `Record<WidgetId, …>` | `m:*` 统一走 `ModuleCardWidget` | **高** |
| `lib/store.tsx` · `documentBodies` `putDocumentBody` `docs`（树） | store 无 createDoc；树来自 `mock.ts` | 模块文档只靠 `documentBodies` 的 key 存在即可入树（`docOrder` 已支持「无树节点的正文」） | **高** |
| `lib/mdIndex.ts` · `buildIndex` `docOrder` | 产出 `{todos, events}` | 并列加 `records`（模块实例的 frontmatter 记录） | **高**（todos/events 在改） |
| `shell/Shell.tsx` · `CommandPalette` | 仅 goto / agent / 文档 | 加「新建 <类型>」项（来自 `nav.palette`） | 低 |
| `i18n/{zh,en}/docs.ts` · `docs.err.<CODE>.{msg,expect,fix}` | 错误码三件套 | 新增 `E_MOD_*` / `E_EXT_*`；新建 `i18n/{zh,en}/modules.ts` | 低 |
| `pages/docs/data.ts` · `BODIES` · `data/seedMd.ts` `seedMarkdown` | demo 正文 | 增 `system/guide/*` `system/modules/*` 种子 | 中 |

**没读 / 无法核实**：`backend/`、`collectors/`（仓库根，未读）；`lib/store.tsx` 全文；`features/ProposalCard.tsx`；`widgets/index.tsx` 实现细节；聊天适配层如何给 Agent 注入工具；服务端 `commit()` 是否已存在（v1.3 只是方案，我没看到前端之外的实现）。凡依赖这些的地方在 §11 标了「未核实」。

---

## 1. 设计决策（先说结论）

| # | 决策 | 理由 |
|---|---|---|
| D1 | 模块是**文档**，不是代码。定义写在 `system/modules/<id>.md`，只有声明式语法，**不执行任何脚本/正则/HTML** | 人和 Agent 都能直接读写；安全面最小；同步/历史/撤销免费复用文档能力 |
| D2 | 三层：`core`（代码注册、锁定）/ `preset`（定义文档随结构包发布、用户可改）/ `user`（用户或 Agent 新建） | 对「核心必须被代码约束」与「预设可定制」同时负责 |
| D3 | 核心模块**只允许加可选字段、加视图、改标签/模板（模板仍须含全部固定章节）、收紧权限**，禁止删/改名/改类型/改必填/改枚举/改固定章节/放宽权限 | 代码里有解析器与提醒逻辑依赖它们 |
| D4 | 类型 id、字段名是稳定英文标识（`[a-z][a-z0-9-]*` / `[a-z][a-z0-9_]*`），显示名随语言 | 同 v1.3 §11.3 |
| D5 | **一条管线**：模块定义变更和实例文档写入都走 `commit()`；定义文档本身也被一个校验器（`type: module`）校验 | 复用 v1.3 §5.3 五层；不另造通道 |
| D6 | Agent **只能写 `status: draft` 的定义**；转 `active`/`archived` 由人批准（`needs_review` 卡） | 模块定义在 system 分区，v1.3 §4.2 要求 Agent 不改 system |
| D7 | 视图 = 「命名的保存查询」，与文档里的 ` ```query ` 块**同一套语法**；首页卡片 = 某个视图 + 条数 | 少一个概念；Agent 学一次 |
| D8 | 模板里**不允许围栏代码块与机器注释**；需要查询块时用 `{{query:<视图名>}}` 占位，实例化时才展开 | 定义文档自身保持无围栏，渲染器/校验器都不会被嵌套围栏搞乱（现渲染器只识别 3 个反引号围栏） |
| D9 | 破坏性变更必须带 `version+1` 和声明式迁移，迁移与定义同一个变更集提交、可整体撤销 | v1.3 §4.1 变更集 |

---

## 2. 模块定义文档格式（规范）

### 2.1 位置与总体

```
system/modules/<id>.md            用户/预设模块定义（type: module）
system/modules/<core-id>.ext.md   核心模块的扩展叠加层（type: module-ext，见 §3.3）
system/guide/*.md                 给 Agent 的指南（type: system，见附录 B）
```

- 全部在 `system` 分区：人可直接改（仍走校验器），Agent 只能写 `draft`（D6）。
- 定义文档语法 = 现有 frontmatter（平铺 `key: value`）+ **固定英文关键字的二级标题** + 列表行。沿用 `workbenchDoc.ts` 的风格：`- 名字: 值 {k: v, 旗标}`。
- 定义文档**不得含围栏代码块**（D8）；`>` 引用行、HTML 注释行、`#` 一级标题后的说明文字被忽略（`## labels` 之前的内容原样保留）。

### 2.2 frontmatter

```yaml
---
type: module            # 固定
spec: 1                 # 定义语法版本（整数）；校验器按它选语法
id: books               # 模块 id：^[a-z][a-z0-9-]{1,23}$，全局唯一
version: 1              # 模块 schema 版本，整数，只增不减（见 §2.11）
status: draft           # draft | active | archived
core: false             # 用户/预设恒为 false；写 true 被拒（E_MOD_CORE_FLAG）
preset: false           # 随结构包发布的定义为 true（仅信息，影响升级合并）
root: books             # 根文件夹：1–2 段，^[a-z][a-z0-9-]*(/[a-z][a-z0-9-]*)?$
icon: book-open         # 图标白名单（见 doc-types 指南 §图标）
created: 2026-11-20     # YYYY-MM-DD
---
```

必填：`type spec id version status root icon created`。`core` 缺省按 false。多余键报 `E_MOD_FM`（提示未知键）。

### 2.3 字段语法（`### fields` 列表行）

```
- <key>: <type>[!] [{<选项>, ...}]
```

- `key`：`^[a-z][a-z0-9_]{0,31}$`；保留字：`type created updated source title path by id module version core zone __proto__ constructor`（`title/path/created/updated/by` 作为**伪字段**可在 `cols` `sort` 里用，但不能被定义）。
- `type`：

| type | frontmatter 里怎么写 | 校验 |
|---|---|---|
| `string` | `author: 弗兰克·赫伯特` | 单行；`max` 默认 200 |
| `number` | `rating: 4` | 有限数；`min` `max`；`int` 旗标要求整数 |
| `bool` | `active: true` | 仅 `true` / `false` |
| `date` | `started: 2026-11-18` | 真实日期 `YYYY-MM-DD`（复用 `isRealDate`） |
| `enum` | `status: reading` | 必须是 `values` 之一；`values` 用 `\|` 分隔，2–50 个，每个 `^[a-z0-9][a-z0-9_-]*$` |
| `link` | `routine: "[[fitness/routines/ppl]]"` | 值是带引号的 wikilink；L4 检查目标存在；`to: <类型id>` 限定目标类型（`to: *` 任意） |
| `list` | `tags: [科幻, 经典]` | 行内列表，≤ 30 项；`of: string\|number\|link`；`of: link` 时可加 `to` |

- 末尾 `!` = 必填。选项：`default`（类型必须匹配；`date` 可写 `today`）、`min` `max`、`values`、`to`、`of`、`int`、`zh` `en`（显示名）、`hint`（给 Agent 的一句话填写说明，≤120 字，要加引号）、`immutable`（创建后不可改）、`unique`（同类型内唯一）。
- 选项里的值不能含 `,` `}` 换行；含空格或标点请加双引号。
- 空值（`key:` 后面什么都没有）等于**未设置**，必填字段为空报缺失。
- `parseFrontmatter` 现状返回原始字符串；落地时在其后加 `parseValue(raw, fieldDef)`：去外层引号、`[a, b]` 拆列表、`true/false`、数字。

### 2.4 类型块 `## type <type-id>`

类型 id：`^[a-z][a-z0-9-]{1,31}$`，**跨所有模块全局唯一**，不得与核心类型、保留类型（§3.5）重名。约定：易冲突的泛词加模块前缀。

```
## type <type-id>
- label: {zh: 书, en: Book}          # 必填，zh/en 都要
- icon: book                         # 白名单，缺省沿用模块 icon
- path: books/{slug}                 # 新建路径模式，必填
- expose: true                       # 是否进入全局搜索/doc_query，缺省 true

### fields            # 至少 1 个字段，≤ 40
### sections          # 可选
### rules             # 可选，≤ 30 条
### template.zh      # 必填（zh/en 至少一份；缺的那份回退另一份并警告）
### template.en
```

**`### sections`**（固定章节，替代现在硬编码的 `FIXED_SECTIONS`）：

```
- <zh标题> | <en标题> {required, agent: free|append|readonly}
```

- `required`：缺失报 `E_SECTION_MISSING`（沿用现有码与 i18n）。
- `agent`：Agent 对该章节的权限——`free` 自由改（默认）、`append` 只能追加行、`readonly` 不可直接写，只能写进 `> [!agent]` 草稿 callout（对应 v1.3 论文「一句话总结」规则）。L3 校验。
- 标题匹配与现有 `FIXED_SECTIONS` 一致：大小写不敏感，中英任一均可。

**路径模式 `path`**：根为 `root`，≤ 4 段，占位符 `{slug}`（H1 标题规整：去 `/\:*?"<>|#^[]`，空白变 `-`，≤ 60 字，CJK 保留）、`{date}`（有名为 `date` 的字段则取它，否则取创建日）、`{year}` `{month}`、`{field.<name>}`（必须是必填的 string/enum/date/number）。必须含 `{slug}` 或 `{date}` 或 `{field.*}` 之一以保证区分度；重名自动加 `-2`。**路径模式只在创建时用**；之后文档可在 `root` 内任意移动（只检查前缀，`E_MOD_OUT_OF_ROOT`）。

**模板 `### template.<lang>`**：正文模板，每行以 `>` 开头（去掉一个 `> `），`>` 单独一行代表空行。frontmatter **不写**，由字段 schema 自动生成（`type`、`created`、再按声明顺序输出有值或有 default 的字段）。占位符（闭集）：`{{title}}` `{{date}}` `{{year}}` `{{month}}` `{{field.<name>}}` `{{query:<视图名>}}`。第一行必须是 `# {{title}}`；必须包含全部 `required` 章节的标题（用该语言那一份）；不得含围栏、`<!-- agent:` / `<!-- todo:` / `<!-- event:`。`module_validate` 会用合成的样例值实例化模板并跑一遍实例校验器，通不过报 `E_MOD_TEMPLATE_INVALID`。

### 2.5 规则 `### rules`（声明式闭集，无表达式）

```
- <rule-id>: <kind> <args> [{warn: true, fix: "怎么改"}]
```

`rule-id`：`^[a-z][a-z0-9_]*$`，类型内唯一。`warn: true` 降级为警告；`fix` 给 Agent 的自定义修复建议（≤120 字）。

| kind | 写法 | 层 | 含义 |
|---|---|---|---|
| `date-order` | `date-order started <= finished` | L2 | 两个 date 字段都有值时 a ≤ b |
| `not-after-today` | `not-after-today finished` | L2 | 日期不得晚于今天 |
| `required-when` | `required-when finished when status=done` | L2 | g 取值命中（`a\|b` 任一）时 f 必填 |
| `forbidden-when` | `forbidden-when finished when status=want` | L2 | g 命中时 f 必须为空 |
| `flow` | `flow status: want>reading, reading>done` | L3 | **更新**时枚举字段只能按列出的迁移走；创建不限 |
| `immutable` | `immutable date, author` | L3 | 更新时不可改（等价于字段选项 `immutable`） |
| `unique` | `unique isbn` | L4 | 同类型内唯一 |

规则不能引用不存在的字段（`E_MOD_RULE_REF`）；类型不符报 `E_MOD_RULE_FORMAT`。没有「自定义表达式」——要更复杂的逻辑，属于后续由核心提供新的 kind，而不是让模块写代码。

### 2.6 视图与查询 `## views`

```
- <view-name>: docs type=<type-id> [过滤…] [sort=…] [limit=N] [view=list|table|board|calendar] [cols=a,b] [group=f] [date=f] label.zh=… label.en=…
```

- 与文档里的查询块**逐字相同**（见 `queries.md` 指南）：块内第一个词是动词，`tasks`（现有）或 `docs`（新）。
- 过滤 token：`<字段><op><值>`，op 为 `= != >= <= > < ~=`（`~=` 子串，仅 string）；`=a|b` 任一；日期值支持 `today`、`-6d`、`+3d`；`in=<子目录>`；`q=<关键词>`。
- `sort=-updated`（`-` 降序）；`limit` ≤ 200，缺省 50；`cols` 缺省 `title`；`view` 缺省 `list`。
- `view=board` 要求 `group=<enum 字段>`；`view=calendar` 要求 `date=<date 字段>`；`view=table` 用 `cols`。违反报 `E_MOD_VIEW_REF`。
- 视图名 `^[a-z][a-z0-9-]*$`，模块内唯一；**第一条视图是模块首页（`@m:<id>`）的默认视图**。≤ 20 条。
- 别处引用：`use=<模块id>.<视图名>`，例如 ` ```query ` 块内写 `use=books.reading-now`，或首页卡片。

### 2.7 导航 `## nav`

```
- tree: {order: 120}                                   # 文档树里的位置，数字小的靠前；用户模块缺省 100+，核心固定 10–90
- area: knowledge                                      # 文档中心 DocumentHub 计数归哪一区：projects|knowledge|life|journal|inbox
- card: {id: shelf, view: reading-now, size: main, limit: 5}   # 首页卡片，可多条，id 模块内唯一
- palette: {new: book-entry}                           # 命令面板「新建 <类型>」
```

- 首页卡片的组件 id = `m:<模块id>.<card.id>`，在 `system/home` 里就写 `- m:books.shelf {limit: 5}`（设置项沿用「整数 + 范围」，只开放 `limit`，1–20）。
- `size`：`main`（宽栏）| `side`（窄栏），仅作为「加入首页」时的默认栏位。
- 缺省：无 `card` 则不出现在组件选择器；无 `palette` 则无新建命令。

### 2.8 权限 `## permissions`

```
- zone: open                 # open | personal（system / sealed 不允许模块使用）
- agent-create: true         # false = Agent 的新建走「修改建议」卡（needs_review）
- agent-edit: free           # free | append | readonly（上限；章节级 agent: 只能更严）
```

- `zone` 决定实例文档的 `DocNode.zone`；`personal` 沿用 v1.3：Agent 只能追加或提建议。
- 任何情况下 Agent **不能删除**实例；归档用状态字段或移动到 `archive/`（核心操作，未决，见 §11）。

### 2.9 限额（`E_MOD_LIMIT`，参数里带哪一项超了）

| 项 | 上限 |
|---|---|
| 启用中的用户/预设模块 | 30（草稿另计，≤ 30） |
| 每模块类型数 | 8 |
| 每类型字段数 | 40；枚举值 50；list 项 30 |
| 每模块视图 / 卡片 / 每类型规则 | 20 / 6 / 30 |
| 定义文档大小 | 32 KB；单个模板 8 KB |
| 实例文档大小 | 256 KB（沿用全局限制，若无则新增；未核实） |
| 标签 / 提示长度 | 名称 ≤ 40 字；`hint`/`fix` ≤ 120 字 |
| 路径深度 | ≤ 4 段 |

### 2.10 模块生命周期

```
draft ──人批准──▶ active ──▶ archived
  ▲                 │            │
  └── 仅无实例时 ───┘◀───────────┘（可重新激活）
```

| 状态 | 在 registry 里 | 能新建实例 | 能改已有实例 | 文档树 / 卡片 / 命令 |
|---|---|---|---|---|
| `draft` | 仅供 `module_validate/preview` | 否（实例校验报 `E_MOD_TYPE_INACTIVE`） | — | 不出现 |
| `active` | 完整生效 | 是 | 是 | 出现 |
| `archived` | 只读登记 | 否（`E_MOD_ARCHIVED`） | 是（按最后一个 active 版本校验） | 树里进「已归档模块」，卡片/命令移除；首页文档里的 `m:` 条目降级为警告并跳过 |

- `active → draft` 仅当没有任何实例时允许；有实例只能 `archived`（`E_MOD_HAS_DOCS`）。
- 删除定义文档：同样须无实例，否则拒绝，提示改成 `archived`。
- 状态转换只能由「人」作者提交（D6）；Agent 写 `status: active` → 整笔 `needs_review`，转成「启用模块」卡。

### 2.11 版本与迁移

兼容性分类（校验器对比「已生效版本」与新文稿）：

| 变更 | 分类 | 要求 |
|---|---|---|
| 加可选字段、加枚举值、加视图/卡片/命令、改标签/hint、加规则（`warn`） | 兼容 | `version` 可不变（建议 +1）；记 changelog 警告 `W_MOD_NO_CHANGELOG` |
| 加必填字段（带 `default`）、加非 warn 规则、收紧 min/max、加 required 章节 | 需检查 | `version` +1；影响分析必须通过（既有实例全部合规）否则 `E_MOD_BREAKS_EXISTING`，或配迁移 |
| 删字段、改名、改类型、删枚举值、加必填字段（无 default）、改 `root`、改类型 id | 破坏性 | `version` +1 **且**有对应 `## migrations`，否则 `E_MOD_BREAKING` |

迁移 `## migrations`（声明式，闭集，按 `from>to` 顺序执行）：

```
- 1>2: rename-field type=book-entry old=pages new=page_count
- 1>2: set-default type=book-entry field=format value=paper
- 2>3: map-enum type=book-entry field=status from=paused to=dropped
- 2>3: drop-field type=book-entry field=legacy_note
- 3>4: move-root old=books new=reading
```

- `module_preview`/`module_validate` 做**干跑**：列出会改动的文档数与前 20 个路径、改动前后 frontmatter 片段。
- 迁移与定义同一变更集提交；整体撤销 = 回到旧定义 + 旧实例文本（v1.3 §4.1：撤销前检查后续是否有人改过同一处）。
- `## changelog`（可选，自由列表）：`- v2: 加 rating 字段`。
- 离线设备带着旧 `registry_rev` 提交 → 服务端返回 `E_STALE_REGISTRY`（L1，提示重新拉取），不静默按旧 schema 通过。

---

## 3. 核心 / 预设 / 用户模块

### 3.1 三层对照

| | core | preset | user |
|---|---|---|---|
| 定义在哪 | **代码** `CORE_MODULES`（前端 + 服务端各一份，共用一组一致性夹具，§9 P6） | `system/modules/<id>.md`，`preset: true`，随结构包安装 | `system/modules/<id>.md` |
| 用户/Agent 能改定义吗 | 不能；只能写 `<id>.ext.md` 扩展层 | 能改（整篇都是用户的）；升级时三方合并，冲突留 `.new`（未决） | 能 |
| 有代码级行为 | 有（todos/events 解析、提醒、同步、首页组件） | 无 | 无 |
| 文档树里能删吗 | 不能 | 能（须无实例） | 能（须无实例） |
| 校验 | 代码校验器（权威） | 声明式 | 声明式 |

### 3.2 用户那 10 个文件夹的归属（建议，未最终决定）

| 你的模块 | 层 | 模块 id（根） | 类型 | 说明 |
|---|---|---|---|---|
| 收件箱 | core | `inbox` | `tasks` | 待办行语法归核心 |
| 日记 / 复盘 | core | `journal` | `daily`（周/月复盘类型待定） | 固定章节、Agent 追加分区 |
| 项目 | core | `projects` | `project` `project-log` `project-decisions` | `parent`、`next_action` 规则 |
| 人物 | core | `people` | `person` | 生日/久未联系提醒 |
| 日程 | core | `calendar` | `calendar` | 事件语法（`lib/mdEvents.ts`） |
| 待办（跨文档） | core | `todos`（无根，无类型） | — | 行语法 + 启动/会话（`todo-sessions.md`） |
| 系统 | core | `system` | `system` `workbench` `module` `module-ext` | 本模块自己也被锁 |
| 笔记 | core | `notes`（根 `my-notes`） | `note` | 通用笔记 |
| 台账 | core（待定） | `ledger` | 待定 | 到期提醒在服务端；前端无实现，**未核实**，先按 core 规划 |
| 研究 | preset | `research` | `paper`（+ 概念卡等） | 目前 `paper` 的固定章节在 `FIXED_SECTIONS`，P5 迁成定义文档 |
| 领域 | preset | `areas` | `area` | `personal` 分区默认 |
| 生活 | preset | `life` | 目前仅是 `documentArea` 里预留的 `book travel wish recipe checklist` | 落地时挑选 |
| 产出 | preset | `outputs` | `output` | 普通文档 |
| 归档 | **操作而非模块** | — | — | 「移动到 `archive/` + 状态」；未决（§11） |

### 3.3 核心模块的扩展叠加层 `system/modules/<core-id>.ext.md`

```
---
type: module-ext
spec: 1
extends: projects        # 核心模块 id
version: 1
status: active           # draft | active | archived
created: 2026-11-20
---
# 项目扩展

## type project
### fields
- budget: number {min: 0, zh: 预算, en: Budget}
- venue: string {zh: 会议/期刊, en: Venue}
### sections
- 风险 | Risks {agent: append}
### template.zh
> ……（完整替换模板，必须包含 project 的全部固定章节）
## views
- stalled: docs type=project status=active updated<=-30d label.zh=停滞项目 label.en=Stalled
## nav
- card: {id: stalled, view: stalled, size: side, limit: 5}
## labels
- type.project: {zh: 课题, en: Project}
```

允许 / 禁止（`E_EXT_*`，由 registry 对比核心定义逐条检查）：

| 动作 | 允许 | 错误码 |
|---|---|---|
| 给核心类型加**可选**字段（非必填，或必填但有 `default`——后者按「需检查」走影响分析） | ✅ | — |
| 字段名与核心字段同名 | ❌ | `E_EXT_REMOVE` / `E_EXT_RENAME` / `E_EXT_RETYPE`（视情况） |
| 加必填且无 default 的字段 | ❌ | `E_EXT_REQUIRED` |
| 给核心枚举加值 | ❌（核心代码会分支） | `E_EXT_RETYPE` |
| 加**非固定**章节；`agent` 权限只能更严 | ✅ | — |
| 改/删核心固定章节 | ❌ | `E_EXT_SECTION` |
| 覆盖模板 | ✅，但须含全部核心固定章节标题；机器注释行（`<!-- todo:` 等）不得出现 | `E_EXT_TEMPLATE_CORE` |
| 加视图、首页卡片、命令、改类型显示名 | ✅ | — |
| 加规则 | ✅，只能 `warn: true`（不得新增阻断规则，避免拒绝核心 Agent 的写入） | `E_EXT_PERM_LOOSEN` 的同族：`E_EXT_RULE` |
| 放宽 `zone` / `agent-edit` | ❌，只能收紧 | `E_EXT_PERM_LOOSEN` |
| 改 `root` / 类型 id / 模块 id | ❌ | `E_EXT_TARGET` |

扩展层字段的实例校验在核心校验之**后**运行，错误带 `origin: ext`。

### 3.4 冲突规则

| 冲突 | 检测 | 错误 | 处理 |
|---|---|---|---|
| 模块 id 与 core/preset/保留字/其它模块相同 | 提交定义时 | `E_MOD_ID_CLASH` | 整笔拒绝，提示换 id |
| 类型 id 全局重名 | 同上 | `E_MOD_TYPE_CLASH` | 提示加模块前缀 |
| `root` 与其它模块的 root 互为前缀（含相等），或落入保留根 | 同上 | `E_MOD_ROOT_OVERLAP` | 提示换 root；保留根见 §3.5 |
| 卡片 id 在模块内重复；`m:<mod>.<card>` 与已有重复 | 同上 | `E_MOD_CARD_CLASH` | — |
| 实例 `type` 属于模块 A 但路径不在 A.root 下 | 写实例时 | `E_MOD_OUT_OF_ROOT` | 提示移动或改 type |
| 实例位于模块 A.root 下却声明了别的模块的类型 | 写实例时 | `E_MOD_FOREIGN_TYPE` | 同上 |
| 同步合并后出现两个同 id 定义（两台设备各自新建） | 同步冲突 | 冲突卡 | 保留先到服务端的，另一份存为冲突修订（沿用 v1.3 §4.3） |

### 3.5 保留字

- 模块 id / root：`inbox journal calendar projects research areas people life outputs archive system my-notes notes todos ledger guide modules` + DocumentHub 五个 area：`projects knowledge life journal inbox`。
- 类型 id：`project project-log project-decisions daily person paper note tasks area system workbench calendar module module-ext folder` + `book travel wish recipe checklist output`（`documentArea` 已硬编码前五个）。
- 组件 id：现有 `WIDGET_IDS`；`m:` 前缀归模块。

---

## 4. 写入管线：核心与模块校验器如何组合

```
commit(changeset, actor, registry_rev)
  1 parse      每个文档：frontmatter + 块；路径在 system/modules/ → 解析为 ModuleDef，得到「候选 registry'」
               （对同一变更集里的其它文档，用 registry' 而不是旧 registry）
  2 validate   对每个文档按 resolveValidators(doc) 得到有序校验链，逐层执行（下表）
  3 impact     若变更集里有定义文档：用 registry' 重验所有受影响类型的既有实例；跑迁移干跑
  4 changeset  通过则一并落库：定义 + 迁移后的实例（一个变更集，可整体撤销）
  5 index      registry_rev++；重建 registry 派生物：records 索引、树、卡片目录、命令目录；核心派生（todos/events）照旧
  6 sync       作为普通修订下发 seq；各端用同一份纯函数从正文重建 registry
```

### 4.1 校验链（`resolveValidators`）

对一个实例文档，按 `type` 找到所属模块，链条为：

| 序 | 校验器 | 来源 | 可被模块绕过吗 | `origin` |
|---|---|---|---|---|
| G | **全局体检**：frontmatter 存在/闭合、`type`+`created` 必填、日期合法、待办行格式、`@due`、来源标记、围栏闭合、`todo/event` 机器注释 | 现有 `validate.ts` 通用部分 + `mdTodos/mdEvents` | **不能**，对所有文档（含用户模块实例）恒运行 | `core` |
| C | **核心类型校验器**（仅核心类型，如 `workbench`→`validateWorkbench`、`project` 的 `next_action`、`daily` 的 Agent 追加分区） | 代码 | **不能** | `core` |
| X | **扩展层校验器**（`.ext.md` 的字段/章节/warn 规则） | 声明式 | 在 C 之后；只产出新增检查 | `ext` |
| M | **模块校验器**（用户/预设类型：字段 schema、章节、规则） | 声明式 | 仅用户/预设类型 | `module` |
| P | **权限与策略 L5**：分区、Agent 范围、`agent-create/edit`、章节 `agent:`、改动行数/频率、定义文档的 status 转换 | 代码 | 不能；取交集 | `core` |

规则：
- 错误按 `(layer, 链序, 行号)` 排序返回；同一文档**任何一条错误整笔拒绝**（v1.3 §5.3）。
- 模块规则的 `warn: true` 与 `W_*` 只产生警告（`accepted+warn`）。
- **有效权限 = 核心 ∩ 模块声明 ∩ Agent 注册表范围**（v1.3 §9）。模块只能收紧，不能放宽。
- 用户模块类型永远不进入 C；用户不能让自己的类型冒充核心类型（类型 id 保留，§3.5）。
- 未知 frontmatter 键：对 **Agent** 作者是错误 `E_MOD_FIELD_UNKNOWN`（防拼写错误悄悄入库），对**人**是警告 `W_MOD_FIELD_UNKNOWN`（手写友好）。核心类型沿用现状（不检查）。

### 4.2 五层映射（模块相关）

| 层 | 定义文档校验 | 实例文档校验 |
|---|---|---|
| L1 语法 | 标题关键字、列表行语法、选项语法、围栏、`E_FM_*` | frontmatter 解析、值类型可解析、`E_STALE_REGISTRY` |
| L2 Schema | id/类型/字段/路径/模板/视图的结构合法、限额、保留字、图标白名单 | 必填、类型、枚举、范围、`date-order` 等 L2 规则 |
| L3 不变量 | 版本只增、破坏性变更需迁移、状态转换、模块有实例不可删 | `immutable`、`flow`、固定章节、Agent 章节权限、id 不可改 |
| L4 语义/跨文档 | id/类型/root 冲突、视图/规则引用的字段存在、**影响分析**、模板能通过自身校验 | `link` 目标存在、`unique`、与外部同步一致 |
| L5 权限/策略 | Agent 只能写 `draft`、zone 不得放宽、扩展层不得放宽 | 分区、`agent-create`、`agent-edit`、频率 |

### 4.3 失败反馈（沿用 v1.3 §5.4，加两个字段）

```json
{
  "status": "rejected",
  "doc": "system/modules/books.md", "base_rev": 3, "registry_rev": 17,
  "errors": [
    { "code": "E_MOD_FIELD_TYPE", "layer": "L2", "origin": "module", "line": 31,
      "path": "type book-entry › fields › rating",
      "message": "字段 rating 的类型 “int” 不存在",
      "expected": "string | number | bool | date | enum | link | list",
      "fix": "改成 `- rating: number {min: 1, max: 5, int}`",
      "see": "system/guide/custom-modules.md#错误码" }
  ],
  "warnings": [], "retry_left": 2
}
```

新增 `origin`（core|ext|module）与 `path`（定义内的逻辑位置，帮助 Agent 定位）。`message/expected/fix` 按「Agent 语言」出 zh 或 en（i18n：`docs.err.<CODE>.{msg,expect,fix}`），`params` 里带用户写的标签/字段名原文。重试上限与 v1.3 一致（同一变更集连拒 3 次 → 打包成卡片交给人）。

---

## 5. 用 Agent 建模块的流程

### 5.1 Agent 读哪些文档（`system/guide/`，种子见附录 B）

| 文件 | 内容 | 本规格附录 |
|---|---|---|
| `README.md` | 总入口：写文档的铁律、阅读顺序、工具清单 | B.1（全文） |
| `custom-modules.md` | 怎么建/改模块：流程、定义语法、错误码、清单、回滚 | B.2（全文） |
| `doc-types.md` | 字段类型、规则、章节、模板、路径、核心类型一览、图标白名单 | B.3（全文） |
| `queries.md` | 查询/视图语法、动词、过滤、示例 | B.4（要点；落地前补全文） |
| `home-workbench.md` | 首页工作台文档（**已存在** `docs/home-workbench.md`，复制进 guide，补 `m:` 组件一节） | B.5（要点） |
| `todos-events.md` | 待办/日程行语法与机器注释（来自 `lib/mdTodos.ts` `lib/mdEvents.ts`，其他 Agent 在改，**落地时按当时代码生成**） | B.6（要点） |

Agent 的工具说明里只放一句话：「写任何文档之前先读 `system/guide/README.md`；建模块再读 `custom-modules.md` 与 `doc-types.md`」。

### 5.2 工具契约

所有工具只读/干跑，**除 `module_apply` 外都不写入**。

**`module_scaffold`** → 生成能通过校验的最小草稿文本（不写入）

```json
{ "id": "books", "name": {"zh": "读书", "en": "Books"}, "root": "books", "icon": "book-open",
  "types": [ { "id": "book-entry", "label": {"zh": "书", "en": "Book"},
               "fields": ["author:string!", "status:enum!:want|reading|done|dropped", "rating:number:1-5"] } ] }
→ { "content": "---\ntype: module\n…", "notes": ["已按字段简写生成 sections/template/views，请补全"] }
```

**`module_validate`** → 只校验不写入（对应 v1.3 `doc_validate`）

```json
in : { "content": "…整篇定义…" }  或  { "path": "system/modules/books.md" }   // 可选 "base_rev"
out: { "status": "accepted|accepted+warn|rejected",
       "module": {"id": "books", "version": 1, "status": "draft"},
       "errors": [ … §4.3 … ], "warnings": [ … ],
       "impact": { "affected_docs": 0, "failing": [ {"path": "…", "codes": ["E_MOD_FIELD_REQUIRED"]} ],
                   "migrations": [ {"op": "rename-field", "docs": 12} ] },
       "limits": { "modules": "4/30", "fields": "7/40" },
       "registry_rev": 17 }
```

**`module_preview`** → 渲染「如果启用会长什么样」，让 Agent 和人都能核对

```json
in : { "content": "…", "lang": "zh", "samples": [ { "type": "book-entry", "title": "沙丘", "fields": {"author": "弗兰克·赫伯特"} } ] }
out: { "tree":   [ "books/（读书）  ← 位置 120" ],
       "samples": [ { "path": "books/沙丘.md", "markdown": "---\ntype: book-entry…", "valid": true, "issues": [] } ],
       "views":  [ { "name": "reading-now", "source_count": 0, "rows": [] } ],      // 对现有文档干跑
       "cards":  [ { "widget_id": "m:books.shelf", "title": "在读", "rows": [] } ],
       "palette": [ "新建 书" ], "i18n_missing": [], "reserved_hits": [] }
```

**`module_apply`** → 唯一会写的工具

```json
in : { "path": "system/modules/books.md", "expect_version": 1, "activate": true }
out: Agent 调用 → { "status": "needs_review", "proposal_id": "pr_…" }   // 变成「启用模块」卡，复用提案卡片
     人在界面点「启用」→ 以人为作者提交一个变更集（含迁移）
     仅保存 draft（activate=false）→ { "status": "accepted", "rev": 4 }
```

**配套通用工具（模块文档也走它们，不为每个模块生成新工具）**
- `doc_schema(type)`：对模块类型返回字段表 + 规则 + 路径模式 + 样例（由 registry 生成）。
- `doc_create(type, fields, title)`：按路径模式与模板生成并校验；这是写实例的**首选**。
- `doc_fields_set(path, fields, base_rev)`（新增建议）：只改 frontmatter 字段，校验 `immutable`/`flow`；等价于现有语义工具里的 `task_complete` 之类，但对所有模块通用。
- `doc_query(query)`：执行 `docs …` 查询；与 `use=<模块>.<视图>` 一致。

### 5.3 Agent 建模块的步骤

1. 读 `README.md`、`custom-modules.md`、`doc-types.md`；`doc_schema` 看一个相近的现有类型。
2. 向用户确认（最多一轮，≤ 5 个问题）：模块名（中英）、一条记录是什么、要记哪些字段（哪些必填）、有无状态流转、放哪个区（普通/个人）、要不要首页卡片/日历视图。
3. `module_scaffold` 起草；补 `fields / sections / rules / views / nav / template`。
4. `doc_create` 把草稿写到 `system/modules/<id>.md`，`status: draft`（L5 允许 Agent 写 draft）。
5. `module_validate`；按 `fix` 逐条改，**每轮改完整篇再验**；最多 3 轮（与 v1.3 重试上限一致）。
6. `module_preview`，把「树位置 / 样例文档 / 视图 / 卡片」概括给用户看。
7. `module_apply(activate: true)` → 生成「启用模块」卡；等用户批准。**不要自己把 status 改成 active。**
8. 批准后：`doc_create` 建一份样例实例，`doc_query use=<模块>.<首个视图>` 验证能列出来；告诉用户怎么用、在哪找。
9. 汇报：模块 id、类型、字段、视图、卡片 id、已知限制。

### 5.4 自检清单（写进 `custom-modules.md`，Agent 提交前逐条过）

见附录 B.2「提交前清单」。

### 5.5 手写路径（同一校验器）

1. 文档页 → 系统 → 模块 →「新建模块」：用 `module_scaffold` 的前端实现生成一份 `draft` 并打开编辑器（`startEdit` 对 system 区先弹 `sysAsk` 确认，现状已有）。
2. 编辑器右侧「预览」页签对 `type: module` 文档换成**模块预览**（等价 `module_preview`：树位置、样例、视图空跑、卡片、命令）。
3. 保存 = `validate(draft, {path, registry})`；有错误不能存（现有 `save()` 逻辑）；警告可存。
4. 把 `status` 改为 `active` 的保存，弹确认框显示**影响分析**（现有 `ConfirmDialog`），点确认才提交。
5. 「让 Agent 帮我建」按钮：跳聊天并预填一句话 + 让 Agent 先读 guide（聊天预填接口**未核实**）。

### 5.6 回滚

- 模块定义/迁移/启用都在一个变更集里 → 用现有「撤销变更集」。撤销前检查：撤销点之后是否有实例按新 schema 创建；有则拒绝并提示改用 `archived`（`E_MOD_HAS_DOCS`）。
- 模块停用（archived）不删数据；重新激活即恢复。
- 迁移出错：整变更集撤销，实例文本回到迁移前。

---

## 6. 两个完整示例

示例类型 id 取 `book-entry`、`workout`、`routine`，避开 §3.5 的保留类型。

### 6.1 读书（`books`）

**定义文档 `system/modules/books.md`**

~~~~markdown
---
type: module
spec: 1
id: books
version: 1
status: draft
core: false
preset: false
root: books
icon: book-open
created: 2026-11-20
---
# 读书模块

## labels
- zh: 读书
- en: Books
- desc.zh: 在读、想读、读完的书，以及读书笔记
- desc.en: Books I'm reading, want to read and have finished, with notes

## nav
- tree: {order: 120}
- area: knowledge
- card: {id: shelf, view: reading-now, size: main, limit: 5}
- palette: {new: book-entry}

## permissions
- zone: open
- agent-create: true
- agent-edit: free

## type book-entry
- label: {zh: 书, en: Book}
- icon: book
- path: books/{slug}
- expose: true

### fields
- author: string! {zh: 作者, en: Author, hint: "只写作者名，多个作者用顿号分隔"}
- status: enum! {values: want|reading|done|dropped, default: want, zh: 状态, en: Status}
- progress: number {min: 0, max: 100, int, default: 0, zh: 进度, en: Progress}
- rating: number {min: 1, max: 5, int, zh: 评分, en: Rating}
- started: date {zh: 开始, en: Started}
- finished: date {zh: 读完, en: Finished}
- tags: list {of: string, zh: 标签, en: Tags}

### sections
- 笔记 | Notes {required, agent: append}
- 我的看法 | My take {required, agent: readonly}

### rules
- r_flow: flow status: want>reading, want>dropped, reading>done, reading>dropped, done>reading, dropped>want
- r_done: required-when finished when status=done
- r_rate: required-when rating when status=done {warn: true, fix: "读完后补一个 1-5 的评分"}
- r_order: date-order started <= finished
- r_future: not-after-today finished

### template.zh
> # {{title}}
>
> ## 笔记
>
> ## 我的看法

### template.en
> # {{title}}
>
> ## Notes
>
> ## My take

## views
- reading-now: docs type=book-entry status=reading sort=-updated limit=10 cols=title,author,progress label.zh=在读 label.en=Reading
- shelf: docs type=book-entry view=board group=status cols=title,author label.zh=书架 label.en=Shelf
- finished: docs type=book-entry status=done sort=-finished view=table cols=title,author,rating,finished label.zh=读完 label.en=Finished

## changelog
- v1: 初版
~~~~

**实例文档 `books/沙丘.md`**

~~~~markdown
---
type: book-entry
created: 2026-11-20
author: 弗兰克·赫伯特
status: reading
progress: 35
started: 2026-11-18
tags: [科幻, 经典]
---
# 沙丘

## 笔记
- 第 3 章：贝尼·杰瑟里的训练与「恐惧是思维杀手」。 <!-- agent:研究助理@2h -->

## 我的看法
> [!agent] 草稿
> 想对比它与《基地》对「长期规划」的态度，等你读完再确认。 <!-- agent:研究助理@2h -->
~~~~

**在任意文档里列出它们（查询块）**

~~~~markdown
## 在读
```query
docs type=book-entry status=reading sort=-updated cols=title,author,progress
```

## 同一个视图，按名字引用
```query
use=books.reading-now
```
~~~~

**首页卡片**：定义里 `card: {id: shelf, view: reading-now, …}` → 组件 id `m:books.shelf`。在 `system/home` 里加一行：

~~~~markdown
## main
- schedule {days: 2}
- todos {limit: 8}
- m:books.shelf {limit: 5}
- recent_docs
~~~~

卡片渲染：标题取 `reading-now` 的 `label`（在读），行 = `title · author · progress`，点行打开文档，点标题去 `@m:books`（模块首页，默认视图 `reading-now`）。

### 6.2 健身（`fitness`，个人分区、带日历视图）

**定义文档 `system/modules/fitness.md`**

~~~~markdown
---
type: module
spec: 1
id: fitness
version: 1
status: draft
core: false
preset: false
root: fitness
icon: dumbbell
created: 2026-11-20
---
# 健身模块

## labels
- zh: 健身
- en: Fitness
- desc.zh: 每次训练一份记录，加上可复用的训练计划
- desc.en: One note per workout, plus reusable routines

## nav
- tree: {order: 130}
- area: life
- card: {id: week, view: this-week, size: side, limit: 7}
- palette: {new: workout}

## permissions
- zone: personal
- agent-create: false
- agent-edit: append

## type workout
- label: {zh: 训练, en: Workout}
- icon: dumbbell
- path: fitness/{year}/{date}-{slug}

### fields
- date: date! {default: today, immutable, zh: 日期, en: Date}
- kind: enum! {values: strength|cardio|mobility|sport, zh: 类型, en: Kind}
- duration_min: number! {min: 1, max: 600, int, zh: 时长(分钟), en: Minutes}
- rpe: number {min: 1, max: 10, int, zh: 主观强度, en: RPE, hint: "1 很轻松，10 力竭"}
- routine: link {to: routine, zh: 计划, en: Routine}
- with: list {of: link, to: person, zh: 同练的人, en: With}

### sections
- 内容 | Log {required}
- 备注 | Notes {agent: append}

### rules
- r_future: not-after-today date
- r_rpe: required-when rpe when kind=strength {warn: true, fix: "力量训练请补 rpe（1-10）"}

### template.zh
> # {{title}}
>
> ## 内容
>
> ## 备注

### template.en
> # {{title}}
>
> ## Log
>
> ## Notes

## type routine
- label: {zh: 训练计划, en: Routine}
- icon: clipboard-list
- path: fitness/routines/{slug}

### fields
- goal: enum! {values: strength|fat-loss|endurance|mobility, zh: 目标, en: Goal}
- days_per_week: number {min: 1, max: 7, int, default: 3, zh: 每周几练, en: Days/week}
- active: bool {default: true, zh: 使用中, en: Active}

### sections
- 动作 | Moves {required}

### template.zh
> # {{title}}
>
> ## 动作

### template.en
> # {{title}}
>
> ## Moves

## views
- this-week: docs type=workout date>=-6d sort=-date cols=title,date,kind,duration_min label.zh=近 7 天 label.en=Last 7 days
- calendar: docs type=workout view=calendar date=date label.zh=训练日历 label.en=Workout calendar
- strength: docs type=workout kind=strength view=table cols=title,date,duration_min,rpe sort=-date limit=20 label.zh=力量训练 label.en=Strength
- routines: docs type=routine active=true cols=title,goal,days_per_week label.zh=计划 label.en=Routines

## changelog
- v1: 初版
~~~~

**实例文档 `fitness/2026/2026-11-19-腿部力量.md`**（`personal` 区，Agent 要建只能走建议卡）

~~~~markdown
---
type: workout
created: 2026-11-19
date: 2026-11-19
kind: strength
duration_min: 55
rpe: 8
routine: "[[fitness/routines/push-pull-legs]]"
with: ["[[people/alex]]"]
---
# 腿部力量

## 内容
- 深蹲 5×5 @ 80kg
- 罗马尼亚硬拉 4×8 @ 60kg

## 备注
下蹲最后一组速度掉得明显，下周减 2.5kg 重做。
~~~~

**查询块与首页卡片**

~~~~markdown
```query
docs type=workout date>=-6d sort=-date cols=title,date,kind,duration_min
```

```query
use=fitness.calendar
```
~~~~

`system/home` 的 `## side` 里加 `- m:fitness.week {limit: 7}`。

**这个例子演示的约束**：`zone: personal` → Agent 只能追加或提建议（`agent-create: false` 时 `doc_create` 返回 `needs_review`）；`date` 带 `immutable`；`routine` 是 `link {to: routine}`，指向不存在的计划报 `E_MOD_LINK_BROKEN`；`with` 的 `to: person` 指向**核心**类型，说明用户模块可以引用核心类型但不能改它。

---

## 7. 前端架构（现有 React 应用内）

### 7.1 `ModuleRegistry`

新目录 `web/src/lib/modules/`（**纯函数，无 React，node 可跑**，仿 `workbenchDoc.ts` + `scripts/workbench-doc.mjs` 的自检方式）：

| 文件 | 内容 |
|---|---|
| `types.ts` | `ModuleDef` `TypeDef` `FieldDef` `RuleDef` `ViewDef` `NavDef` `PermDef` `Registry` `ModIssue`（`{code, layer, origin, line, path, params}`，与 `Issue` 兼容） |
| `core.ts` | `CORE_MODULES: ModuleDef[]`：把 `KNOWN_TYPES` / `REQUIRED_KEYS` / `FIXED_SECTIONS` / `TYPE_ICON` / `documentArea` 的类型映射 / 现有 `docs.type.*` 搬进来；`core: true`；并挂代码级校验器钩子 `validators: {workbench: validateWorkbench, …}` |
| `parse.ts` | `parseModuleDoc(md): {def, issues}`、`parseModuleExt(md)`；字段/规则/视图行解析；`parseValue()` |
| `registry.ts` | `buildRegistry(core, defDocs, lang): Registry`（按 §3.4 解决冲突，坏定义被隔离，不影响别的模块）；查询：`typeOf(id)` `moduleOfType` `moduleOfPath` `fieldsOf(type)` `fixedSections(type)` `knownTypes()` `iconOf` `labelOf(type,lang)` `navTree()` `cards()` `palette()` `viewsOf(module)` |
| `validateModule.ts` | 定义文档校验（L1–L5，§4.2 左列）、扩展层对比、影响分析、版本/迁移检查 |
| `validateInstance.ts` | 实例校验链 G→C→X→M→P（§4.1）；输出与现有 `Issue` 同形 |
| `template.ts` | `instantiate(type, {title, fields, lang, date})` 生成 frontmatter + 正文；路径模式展开 |
| `query.ts` | `parseQuery(text)`、`runQuery(registry, records, spec)`；`tasks` 动词仍走现有实现 |
| `records.ts` | 正文 → `{path, type, title, fields, updatedAt, by}`；缓存键 = 正文哈希 + `registry_rev` |
| `migrate.ts` | 迁移干跑与执行（纯文本变换，保留未知字节） |
| `preview.ts` | `module_preview` 的前端实现 |
| `tools.ts` | `module_scaffold/validate/preview` 的前端 mock 实现，供聊天适配层或 mock Agent 调用 |
| `context.tsx` | `ModuleProvider` + `useModules()`、`useModuleRecords(query)` |

`ModuleProvider` 的数据来源只有一个：store 的 `documentBodies` 里 `system/modules/*` 的正文（加种子里的 preset）。`useMemo` 依赖 = 这些正文拼接后的字符串键 + `lang`；**与其它文档的编辑完全无关**，所以打字不会重建 registry。

### 7.2 各消费方怎么用

| 消费方 | 现在 | 改成 |
|---|---|---|
| 文档树（`Tree` / `flatten` / `docs` memo） | `mock.ts` 的静态树 + `my-notes` 本地笔记 | 保留静态树作为核心种子；对 `documentBodies` 里**不在树里**的路径，按路径段派生文件夹/文件节点（`docOrder` 已把这类路径排进来）；文件夹标题 = 模块标签（顶层）或路径段（子级）；`zone` 取模块声明；按 `nav.tree.order` 排序；archived 模块进「已归档模块」文件夹 |
| 新建笔记（`createNote`） | 只能建 `type: note` 到 `my-notes/` | 「新建」变成菜单：笔记 + registry 里所有 active 类型（`palette.new` 或全部）；选类型 → 一个小表单（标题 + 必填字段，来自 `fieldsOf(type)`）→ `instantiate()` → `putDocumentBody` → 进入编辑器（和现状一样）。`aa.userNotes` 索引逐步由「路径即索引」取代（P2） |
| 校验器（`validate` / `Editor` / `save`） | `validate(draft)` | `validate(draft, {path: cur.node.path, registry})`；`type: module`/`module-ext` 的文档额外跑 `validateModule`；错误展示不变，新码的文案在 `docs.err.E_MOD_*` |
| 类型图标/标签（`typeIcon` `typeLabel`） | 硬编码 | `registry.iconOf/labelOf`，找不到才回落 `docs.type.*` 再回落 `FileText`/原 id |
| 搜索（`hits`） | 标题 + 正文片段 | 加 `type:<id>` 与 `field=value` 前缀语法（走 `runQuery`）；`expose: false` 的类型不进全局搜索；字段值进入可搜索文本（frontmatter 当前被跳过） |
| 文档中心（`DocumentHub` `documentArea`） | 5 区硬编码 | `documentArea(node)` = `registry.areaOf(type)`；`AREAS` 保持 5 个（不引入自定义区，未决） |
| 模块首页 `@m:<id>` | 无 | `index.tsx` 的 `area` 判断扩展：`param` 以 `@m:` 开头 → `ModuleHome`（标题、描述、默认视图渲染、全部视图页签、「新建 X」按钮、「编辑定义」跳 `system/modules/<id>`） |
| 查询块（`QueryBlock`） | 仅 `tasks` | 按动词分派；`docs`/`use=` → `ModuleQueryView`（list/table/board/calendar 四种渲染；calendar 复用迷你月历组件，**未核实**可复用性）；`E_QUERY_VERB` 用 registry 的动词表 |
| 首页组件选择器 / `system/home` | `WIDGET_REGISTRY` 静态 | `widgetCatalog()` = 静态 + `registry.cards()`；`m:<mod>.<card>` 统一渲染 `ModuleCardWidget`；停用模块的条目：首页跳过 + 小提示，`validateWorkbench` 给警告 `W_WB_MODULE_INACTIVE` 而非错误 |
| 命令面板（`CommandPalette`） | goto/agent/doc | 追加 `registry.palette()` → 「新建 书」；动作 = 打开新建表单 |
| 待办/日程索引（`buildIndex`） | 全文档解析 | 不变——用户模块实例里的 `- [ ]` 待办与事件照常被核心解析（核心语法是全局的）。`defaultProjectOf` 仍只对 `project` 生效 |
| i18n | `docs.type.*` | 用户标签直接从定义文档取，不进 i18n 文件；`check-i18n` 只管系统文案 |

### 7.3 缓存与失效

- `registryRev`：`system/modules/*` 正文集合的哈希；只有它变，registry 才重建。
- 实例校验缓存：`Map<path, {bodyHash, registryRev, issues}>`；`registryRev` 变时仅让「属于变更类型」的条目失效（`diffRegistry` 给出变化的 type 集合）。
- `records` 索引：与 `buildIndex` 同级，按文档增量更新（正文哈希 + 类型是否变化）；视图/卡片是 `useMemo(runQuery)`，依赖 `records` 版本号。
- 树：依赖路径集合 + registry 的 nav；不依赖正文。
- 坏定义隔离：某个模块定义校验失败（比如旧版同步来的）→ 该模块标记 `invalid`，registry 保留 `localStorage('aa.moduleCache')` 里的上一个有效版本继续服务；文档页顶部提示「模块 books 的定义有错误」+「去修改」（沿用首页工作台的做法）。核心模块永不受影响。
- 服务端权威：前端校验只是即时反馈；`commit()` 带 `registry_rev`，服务端拒绝过期的（`E_STALE_REGISTRY`）。

### 7.4 用户标签的多语言

- 模块/类型必须同时有 `zh` 与 `en`（`E_MOD_LABEL_MISSING`）；字段的 `zh/en` 可选，缺则回落字段名并警告 `W_MOD_LABEL_MISSING`。
- 取值顺序：当前界面语言 → 另一种语言 → id。
- 模板有两份时按**文档语言**（v1.3 §11.3 的第二种语言设置）取；只有一份则两种语言共用并警告 `W_MOD_TEMPLATE_LANG`。
- 路径、类型 id、字段名永远是英文标识，不随语言变（v1.3 §11.3）。
- 错误文案走 `docs.err.*` 的中英两套；`params` 里的用户标签原样插入。

### 7.5 安全

- **不执行代码**：没有脚本、正则、表达式、HTML、外链加载。规则/过滤/占位符都是闭集语法；解析器遇到未知 token 一律报错而不是忽略。
- 用户字符串（标签、hint、fix）按纯文本渲染，已有渲染器不插 HTML。
- 图标、视图类型、字段类型、规则 kind 都是白名单。
- 键名 `^[a-z][a-z0-9_]*$` + 保留字（含 `__proto__ constructor`），records 用 `Object.create(null)` 或 `Map`。
- 模块不能声明 `sealed`/`system` 分区；查询只在调用者可见的分区里取数（`sealed` 永不进入 `records`）。
- 限额见 §2.9；`module_validate` 对超限给出具体项。
- 模块不能放宽核心权限（§3.3、§4.1）。
- 模板不得含机器注释，防止伪造 Agent 来源标记或待办/事件 id。
- 上限也是防滥用：一个 Agent 一次变更集最多触及 1 个模块定义 + 其迁移。

---

## 8. 分阶段实施（文件级任务 + 验收）

### P0 · 无行为变化的重构（先立 registry 骨架）

- 新增 `lib/modules/{types,core,registry}.ts`，`CORE_MODULES` 里搬入 `KNOWN_TYPES`/`REQUIRED_KEYS`/`FIXED_SECTIONS`/图标/area 映射/`docs.type.*` 标签。
- 改 `validate.ts`：常量改为从 `coreRegistry` 派生并继续导出（保持外部 import 不破）；`validate(body, opts?)` 的 `opts` 缺省等价旧行为。
- 改 `parts.tsx` 的 `typeIcon/typeLabel`、`DocumentHub.tsx` 的 `documentArea` 走 registry。
- **验收**：① `BODIES` 里每篇 demo 文档的 `validate()` 输出与改前**逐条相同**（脚本对比快照）；② `tsc -b`、`npm run check:i18n` 通过；③ 页面肉眼无变化。

### P1 · 定义文档解析 + 校验（纯函数 + 表驱动测试）

- 新增 `parse.ts`、`validateModule.ts`、`parseValue`；`scripts/modules-doc.mjs`（照 `workbench-doc.mjs`：esbuild 内存打包后断言）；夹具 `platform/fixtures/modules/{ok,bad}/*.md`（每个 `E_MOD_*`/`E_EXT_*` 一个反例，外加 §6 两个示例为正例）。
- `i18n/{zh,en}/docs.ts` 加全部新错误码三件套；新增 `i18n/{zh,en}/modules.ts`。
- **验收**：① 6.1/6.2 两个示例 `accepted`；② 附录 B.2 错误码表里每个码都有且仅有对应的反例夹具并被命中；③ 极端输入（空文件、只有 frontmatter、超限、含围栏、`__proto__` 字段名）不抛异常；④ 解析→序列化→解析幂等（若提供 scaffold 输出）。

### P2 · 实例校验、模板、树、新建流程

- `validateInstance.ts`、`template.ts`、`records.ts`、`context.tsx`；`validate.ts` 接入；`index.tsx`：树派生、新建菜单、`createNote` 泛化；`parts.tsx` `Tree` 支持模块文件夹；`BODIES` 种子加两个示例定义（`status: active`，仅 demo 模式）与各一份实例。
- **验收**：① 按示例新建一本书/一次训练，生成的 frontmatter+正文通过校验；② 人手改坏（枚举取值、日期、缺章节、`flow` 非法迁移）都被拦并显示 `E_MOD_*`；③ 实例放在 root 外被拒；④ 草稿模块的类型不可建实例；⑤ 切语言后标签与模板语言随之切换，路径不变；⑥ 大量文档（1000）下打字不重建 registry（性能断言：`useModules` 重建次数 = 0）。

### P3 · 查询、模块首页、首页卡片、命令面板

- `query.ts` + `QueryBlock` 分派 + `ModuleQueryView`（list/table/board/calendar）；`@m:<id>` 路由；`workbench.ts` 的类型/注册表动态化、`workbenchDoc.ts` 的 `m:` id 校验与 `W_WB_MODULE_INACTIVE`、`widgets/index.tsx` 的 `ModuleCardWidget`；`Shell.tsx` 命令面板。**先 grep 这几个文件的当前形态，其他 Agent 正在改。**
- **验收**：① 示例 6.1 的 `use=books.reading-now` 在文档里实时列出实例，改一本书的 `status` 后列表即时变化；② `system/home` 加 `- m:books.shelf {limit: 5}` 校验通过并渲染；归档 `books` 后该行只给警告、首页不崩；③ board 按枚举分列、calendar 按日期落格；④ 未知动词/字段报 `E_QUERY_VERB`/`E_MOD_VIEW_REF`；⑤ `node scripts/workbench-doc.mjs` 仍全绿。

### P4 · Agent 工具、指南种子、模块管理界面

- `tools.ts`（scaffold/validate/preview/apply 的前端实现）；`system/guide/*` 种子写进 `data.ts` 与 `mock.ts` 的系统文件夹；`ModuleManager`（列表、状态、影响分析、启用/归档按钮，复用 `ProposalCard` 做「启用模块」卡——该组件未细读）；模块定义编辑器的「预览」页签。
- **验收**：① 用 mock Agent 脚本按 §5.3 走一遍：scaffold → 写 draft → 故意写错 3 个地方 → 按 `fix` 修 → preview → apply 出卡 → 人批准 → 实例可建；② Agent 写 `status: active` 被转 `needs_review`；③ 连续 3 次被拒触发打包卡；④ 手写路径：改 `status` 弹影响分析确认；⑤ 撤销启用变更集在无实例时成功、有实例时被拒并提示归档。

### P5 · 版本/迁移、核心扩展层、预设迁移

- `migrate.ts`；`.ext.md` 解析与对比；把 `paper`/`area` 的 `FIXED_SECTIONS` 迁成 preset 定义（`research`、`areas`），`documentArea` 的 life 预留类型落成 `life` preset。
- **验收**：① 重命名字段 `pages→page_count` 且带迁移：干跑列出受影响文档，应用后实例全部合规，撤销后复原；② 无迁移的破坏性变更 → `E_MOD_BREAKING`；③ `.ext.md` 每条允许/禁止行都有对应用例；④ P0 的快照仍一致（preset 迁移不改变既有文档的校验结果）。

### P6 · 后端对齐与开源文档

- 把 `core.ts` + 校验逻辑按同一份夹具移植到服务端（语言待定，`todo-sessions.md` 已把纯函数「可对照移植」作为约定）；`commit()` 带 `registry_rev`；`doc_schema/doc_create/doc_fields_set/doc_query` 通用工具；Module SDK 文档（v1.3 §11.6）以本文为底稿。
- **验收**：前后端对同一批夹具产出**完全相同**的 `{code, layer, line}` 集合（一致性测试）；`module_*` 工具在真实 Agent 上完成 §5.3 全流程。

---

## 9. 明确未决 / 未核实

**未决（需要你拍板）**

1. 「归档」是模块、操作还是目录约定？实例的「软删除」如何统一（状态字段 vs 移到 `archive/`）。
2. 是否允许模块自带 area（DocumentHub 现固定 5 区）；目前规格里只能挂到现有 5 区。
3. 用户模块的日期字段是否投影到日历（只读叠加层）？目前不做；日程仍只由核心事件语法产生。
4. preset 升级时与用户改动的合并策略（三方合并 / `.new` 旁路文件）。
5. 指南文档升级策略：App 升级时覆盖未改过的、对改过的写 `.new`，还是只提示。
6. `module_apply(activate)` 是否对「只含兼容变更的 active 模块更新」免批准（目前：任何 `status` 以外的字段变更对 active 模块都由人提交，Agent 走建议卡）。
7. 视图 `calendar` / `board` 的渲染复用哪些现有组件；移动端是否降级为 list。
8. 周/月复盘、台账的具体类型和字段（只列了归属）。
9. 是否把模板里的 `{{query:…}}` 之外再开放「插入 callout」之类占位。
10. Agent 对未知 frontmatter 键「错误」而人「警告」的非对称策略是否保留。
11. 实例文档大小上限、`records` 的内存上限（无实测数据）。
12. 指南的英文版：本规格只给中文全文；`BODIES` 是 zh/en 双份，英文版需补（CI 是否也检查指南的双语，未定）。

**未核实（我没读到或没能运行）**

- 服务端 `commit()`、五层校验是否已有实现；`backend/`、`collectors/` 未读。本规格里「服务端」均按 v1.3 方案书理解。
- `lib/store.tsx` 全文：是否已有/将有 `createDoc`；`docs` 树的构建与 `applyDocumentMeta` 如何处理无树节点的文档（`home-workbench.md` 说 store 暂无创建文档的 action）。
- `widgets/index.tsx` 与 `WIDGET_COMPONENTS` 的当前签名，是否会被其他 Agent 改为别的结构。
- `ProposalCard`、聊天预填、`mockAgentRun` 的工具注入点。
- 现有迷你月历组件是否能被 `calendar` 视图复用。
- lucide-react 图标白名单里每个名字在当前版本（^0.468）是否都存在——只在 `parts.tsx` 里看到少量静态 import；落地时要在白名单里逐个确认并静态引入（不要用动态 import 全量图标）。
- 我没有运行任何代码，也没有跑 `tsc`/`check-i18n`；规格里的所有示例都是手工对照本文语法检查的，**P1 的夹具测试才是真正的验证**。

---

## 附录 A · 错误码总表（与 `custom-modules.md` §错误码同源）

层：L1 语法 / L2 Schema / L3 不变量 / L4 语义 / L5 权限。`@` = 定义文档（`module`/`module-ext`），`#` = 实例文档。

| 码 | 层 | 对象 | 含义 |
|---|---|---|---|
| `E_MOD_FM` | L1/L2 | @ | frontmatter 缺必填键、值非法或有未知键 |
| `E_MOD_ID_FORMAT` | L2 | @ | 模块/类型/视图/卡片/规则 id 不符合格式 |
| `E_MOD_ID_CLASH` | L4 | @ | 模块 id 与已有/保留重复 |
| `E_MOD_CORE_FLAG` | L5 | @ | 用户定义写了 `core: true` |
| `E_MOD_SECTION_UNKNOWN` | L1 | @ | 出现未知 `##` 关键字标题 |
| `E_MOD_SECTION_MISSING` | L1 | @ | 缺 `## labels` 或缺 `## type …` |
| `E_MOD_LINE_FORMAT` | L1 | @ | 列表行/选项语法解析失败 |
| `E_MOD_LABEL_MISSING` | L2 | @ | 模块或类型缺 zh 或 en 标签 |
| `E_MOD_TYPE_CLASH` | L4 | @ | 类型 id 全局重复/保留 |
| `E_MOD_FIELD_RESERVED` | L2 | @ | 字段名是保留字 |
| `E_MOD_FIELD_DUP` | L2 | @ | 字段名重复 |
| `E_MOD_FIELD_TYPE` | L2 | @ | 字段类型不存在 |
| `E_MOD_FIELD_OPT` | L2 | @ | 选项不存在或值非法 |
| `E_MOD_ENUM_VALUES` | L2 | @ | enum 缺 `values`、重复或越限 |
| `E_MOD_DEFAULT_TYPE` | L2 | @ | `default` 与字段类型/取值不符 |
| `E_MOD_PATH_PATTERN` | L2 | @ | 路径模式不以 root 开头、占位符未知、层级过深、缺区分度 |
| `E_MOD_ROOT_OVERLAP` | L4 | @ | root 与其它模块/保留根重叠 |
| `E_MOD_TEMPLATE` | L2 | @ | 模板缺失、不是 `>` 引用行、首行不是 `# {{title}}`、含围栏/机器注释、占位符未知 |
| `E_MOD_TEMPLATE_INVALID` | L4 | @ | 模板实例化后过不了自身校验（缺固定章节等） |
| `E_MOD_RULE_FORMAT` | L1 | @ | 规则 kind 未知或参数格式不对 |
| `E_MOD_RULE_REF` | L4 | @ | 规则引用了不存在/类型不符的字段 |
| `E_MOD_VIEW_FORMAT` | L1 | @ | 视图查询语法错误 |
| `E_MOD_VIEW_REF` | L4 | @ | 视图引用了不存在的类型/字段，或 board 缺 group、calendar 缺 date |
| `E_MOD_NAV` | L2 | @ | `nav` 行不合法（area 取值、card 的 view 不存在…） |
| `E_MOD_CARD_CLASH` | L4 | @ | 卡片 id 重复 |
| `E_MOD_PERM` | L5 | @ | zone/agent-* 取值非法（含用 system/sealed） |
| `E_MOD_ICON` | L2 | @ | 图标不在白名单 |
| `E_MOD_LIMIT` | L2 | @ | 超出限额（params 带哪项） |
| `E_MOD_VERSION` | L3 | @ | `version` 小于已生效版本，或有变更但没加 |
| `E_MOD_BREAKING` | L3 | @ | 破坏性变更缺迁移 |
| `E_MOD_MIGRATION` | L1/L4 | @ | 迁移行语法错、引用不存在 |
| `E_MOD_BREAKS_EXISTING` | L4 | @ | 既有实例在新 schema 下不合规（带前 20 条） |
| `E_MOD_STATUS` | L3/L5 | @ | 非法状态转换；Agent 试图设 active/archived |
| `E_MOD_HAS_DOCS` | L3 | @ | 有实例时删除或退回 draft |
| `E_EXT_TARGET` | L4 | @ext | `extends` 指向不存在的核心模块，或改了 root/id |
| `E_EXT_REMOVE` `E_EXT_RENAME` `E_EXT_RETYPE` | L3 | @ext | 动了核心字段 |
| `E_EXT_REQUIRED` | L3 | @ext | 加了无 default 的必填字段 |
| `E_EXT_SECTION` | L3 | @ext | 改/删核心固定章节 |
| `E_EXT_TEMPLATE_CORE` | L4 | @ext | 覆盖模板缺核心固定章节 |
| `E_EXT_RULE` | L3 | @ext | 加了阻断型规则（只能 warn） |
| `E_EXT_PERM_LOOSEN` | L5 | @ext | 放宽权限 |
| `E_MOD_TYPE_INACTIVE` | L2 | # | 类型所属模块是 draft |
| `E_MOD_ARCHIVED` | L5 | # | 模块已归档，不能新建 |
| `E_MOD_OUT_OF_ROOT` | L2 | # | 文档不在其类型所属模块的 root 下 |
| `E_MOD_FOREIGN_TYPE` | L2 | # | root 下出现别的模块的类型 |
| `E_MOD_FIELD_REQUIRED` | L2 | # | 必填字段缺失/为空 |
| `E_MOD_FIELD_VALUE` | L2 | # | 值与类型/枚举/范围不符 |
| `E_MOD_FIELD_UNKNOWN` | L2 | # | 未知字段（Agent 作者为错误） |
| `E_MOD_RULE` | L2–L4 | # | 触发了某条规则（params: `rule` `kind`） |
| `E_MOD_FLOW` | L3 | # | 状态迁移不在 `flow` 里 |
| `E_MOD_IMMUTABLE` | L3 | # | 改了 `immutable` 字段 |
| `E_MOD_SECTION_AGENT` | L3 | # | Agent 违反章节权限（readonly/append） |
| `E_MOD_LINK_BROKEN` | L4 | # | `link` 目标不存在或类型不符 |
| `E_MOD_UNIQUE` | L4 | # | `unique` 冲突 |
| `E_STALE_REGISTRY` | L1 | # | 提交时 `registry_rev` 过期 |
| `W_MOD_NO_CHANGELOG` `W_MOD_LABEL_MISSING` `W_MOD_TEMPLATE_LANG` `W_MOD_FIELD_UNKNOWN` | — | 警告 | 见各自含义 |
| `W_WB_MODULE_INACTIVE` | — | 首页文档 | `m:` 组件所属模块非 active |

复用现有码：`E_FM_MISSING/UNCLOSED/REQUIRED/TYPE`、`E_DATE_FORMAT`、`E_TASK_FORMAT`、`E_SECTION_MISSING`、`E_MARK_FORMAT`、`E_QUERY_VERB`、`E_FENCE_UNCLOSED`、`E_WB_*`、`E_TODO_*`、`E_EVENT_*`。

---

## 附录 B · 种子指南全文

以下三篇（B.1–B.3）可直接作为 `system/guide/*.md` 的正文种子（中文，祈使句，示例可复制）。文中示例**不含围栏嵌套**，避免被现有渲染器误解析；用 `text` 围栏展示单行示例。种子文档自己的 frontmatter 是 `type: system`，所以需要有 `## 规则` 章节才能通过现有 `FIXED_SECTIONS.system`——下面三篇都已带「## 规则」。

### B.1 `system/guide/README.md`

~~~~markdown
---
type: system
created: 2026-11-20
---
# 写文档之前先读我

这是 Agent 与人共用的写作入口。**先读这一页，再按任务读对应指南。**不要凭印象写文档：所有写入都要通过校验器，不合规整笔被拒。

## 规则
1. 只写你被授权的分区；`system` 分区只读，改它之前必须得到用户明确确认。
2. 每次写入都带来源标记，放在行尾，例如 `<!-- agent:提取员@35m -->`（`m` 分钟、`h` 小时、`d` 天）。
3. 日期一律 `YYYY-MM-DD`，并且是真实存在的日期。
4. 固定章节标题不能删除、改名；不确定就先读该类型的说明（工具 `doc_schema`）。
5. 待办只写 `- [ ] 内容` 或 `- [x] 内容`。
6. 不删除文档；要结束一件事，改状态或归档。
7. 先预检再写：大改之前用 `doc_validate`；建模块前用 `module_validate`。
8. 被拒绝时按错误里的 `fix` 一次改对；同一变更集连续被拒 3 次就停手，把情况告诉用户。
9. 带 `warn` 的警告也要在回复里告诉用户。
10. 看不懂的格式不要猜：读下面对应的指南。

## 我该读哪一篇
| 你要做的事 | 读 |
|---|---|
| 新建/修改一个自定义模块（比如「读书」「健身」） | `custom-modules.md`，再读 `doc-types.md` |
| 查字段类型、规则、章节、模板、路径、图标 | `doc-types.md` |
| 写查询块、定义视图、首页卡片的数据 | `queries.md` |
| 改首页工作台布局、加卡片 | `home-workbench.md` |
| 写待办、日程、机器注释 | `todos-events.md` |
| 只是往已有文档里追加内容 | 先 `doc_schema(类型)`，再用 `doc_create` / `doc_fields_set` / `doc_patch` |

## 工具速查
| 工具 | 用途 | 会写入吗 |
|---|---|---|
| `doc_read` `doc_search` `doc_query` `doc_backlinks` `doc_history` | 读 | 否 |
| `doc_schema(type)` | 某类型的字段、规则、路径模式和一个正确样例 | 否 |
| `doc_validate` | 预检一篇文档的改动 | 否 |
| `doc_create(type, fields, title)` | 新建；按模板生成再校验 | 是 |
| `doc_fields_set(path, fields, base_rev)` | 只改 frontmatter 字段 | 是 |
| `doc_patch(section, base_rev, new_text)` | 按章节改正文 | 是 |
| `module_scaffold` `module_validate` `module_preview` | 起草/校验/预览模块定义 | 否 |
| `module_apply` | 保存草稿；请求启用 | 保存草稿 / 生成启用卡 |

## 两条红线
- **不要自己启用模块。** 你只能写 `status: draft`；启用由用户在卡片上批准。
- **不要改核心模块的定义。** 想给核心类型加字段，写 `<核心id>.ext.md` 扩展层，规则见 `custom-modules.md`。
~~~~

### B.2 `system/guide/custom-modules.md`

~~~~markdown
---
type: system
created: 2026-11-20
---
# 自定义模块：怎么建、怎么改

模块 = 一篇定义文档 `system/modules/<id>.md`。它声明：叫什么、根文件夹、有哪些文档类型、每个类型的字段/章节/规则/模板、有哪些视图、放在哪里显示、Agent 能写什么。**没有代码**，只有下面这套固定语法。

## 规则
1. 你只能把定义写成 `status: draft`。启用要用户批准。
2. 定义文档里不能有围栏代码块；模板每行以 `>` 开头。
3. id、字段名、类型名都是英文小写稳定标识；显示名放 `zh` / `en` 标签。
4. 每次提交前先 `module_validate`，再 `module_preview`，最后才 `module_apply`。
5. 不要改核心模块（项目、日记、人物、日程、待办、收件箱、系统）的定义；只能写扩展层 `<id>.ext.md`。
6. 用户没说要个人隐私区就用 `zone: open`；健康、财务、人际类先问用户，默认 `personal`。

## 建模块的步骤
1. 读 `README.md`、本篇、`doc-types.md`。
2. 问用户（一轮，最多 5 个问题）：模块中英文名；一条记录是什么；要记哪些字段、哪些必填；有没有状态流转；普通区还是个人区；要不要首页卡片或日历视图。
3. `module_scaffold` 起草，再补全。
4. 用 `doc_create` 写到 `system/modules/<id>.md`，`status: draft`。
5. `module_validate`，读 `errors[].fix` 逐条修，整篇改完再验。最多 3 轮。
6. `module_preview`，把树位置、样例文档、视图、卡片告诉用户。
7. `module_apply` 并 `activate: true`，等用户在卡片上批准。
8. 批准后用 `doc_create` 建一份样例，用 `doc_query` 确认能列出来，告诉用户在哪找。

## 定义文档骨架（可整篇复制再改）
```text
---
type: module
spec: 1
id: myhabit
version: 1
status: draft
core: false
preset: false
root: myhabit
icon: sparkles
created: 2026-11-20
---
# 习惯模块

## labels
- zh: 习惯
- en: Habits

## nav
- tree: {order: 140}
- area: life
- card: {id: today, view: recent, size: side, limit: 5}
- palette: {new: habit-log}

## permissions
- zone: open
- agent-create: true
- agent-edit: free

## type habit-log
- label: {zh: 习惯记录, en: Habit log}
- path: myhabit/{date}-{slug}

### fields
- date: date! {default: today, immutable, zh: 日期, en: Date}
- habit: string! {zh: 习惯, en: Habit}
- done: bool {default: true, zh: 完成, en: Done}

### sections
- 备注 | Notes

### template.zh
> # {{title}}
>
> ## 备注

### template.en
> # {{title}}
>
> ## Notes

## views
- recent: docs type=habit-log sort=-date limit=10 cols=title,date,done label.zh=最近 label.en=Recent
```
上面这份能通过校验，可以直接当起点。

## 各部分写法（细节与全部选项见 `doc-types.md`）
- frontmatter：`type module`、`spec 1`、`id`、`version`、`status`、`core false`、`root`、`icon`、`created` 必填。
- `## labels`：`- zh: …`、`- en: …`，可加 `- desc.zh:`、`- desc.en:`。
- `## type <类型id>`：开头 4 行属性 `label` `icon` `path` `expose`；其下依次是 `### fields`、`### sections`、`### rules`、`### template.zh`、`### template.en`。
- `## views`：每行 `- 视图名: docs type=… 过滤 sort=… cols=… label.zh=… label.en=…`，第一条是模块首页默认视图。
- `## nav`：`tree` `area` `card` `palette`。首页卡片组件 id 是 `m:<模块id>.<card id>`。
- `## migrations`、`## changelog`：改版本时写，见下。

## 改已启用的模块
- 兼容变更（加可选字段、加枚举值、加视图）：改定义，`version` 加 1，在 `## changelog` 写一行。仍须用户批准。
- 破坏性变更（删字段、改名、改类型、删枚举值、加没有 default 的必填字段、改 root）：`version` 加 1，并写 `## migrations`，例如：
```text
- 1>2: rename-field type=book-entry old=pages new=page_count
- 1>2: set-default type=book-entry field=format value=paper
- 2>3: map-enum type=book-entry field=status from=paused to=dropped
- 2>3: drop-field type=book-entry field=legacy_note
- 3>4: move-root old=books new=reading
```
- 先 `module_validate`：看 `impact.affected_docs` 和 `impact.failing`，再 `module_preview`。

## 给核心模块加字段（扩展层）
文件 `system/modules/<核心id>.ext.md`，`type: module-ext`，`extends: <核心id>`。能做：加**可选**字段、加非固定章节、覆盖模板（必须保留全部固定章节）、加视图/卡片/命令、改类型显示名、加 `warn` 规则、收紧权限。不能：删/改名/改类型核心字段，改枚举，改固定章节，加无 default 的必填字段，放宽权限，加阻断规则。

## 提交前清单
1. frontmatter 九个键齐全，`status: draft`，`core: false`，`created` 是真实日期。
2. `id`、`root` 没有和现有模块或保留字（见 `doc-types.md`「保留字」）重复；`root` 不与别的 root 互为前缀。
3. 类型 id 全局唯一；常见泛词加前缀（用 `book-entry` 而不是 `book`）。
4. 模块和每个类型都有 `zh` 与 `en` 标签。
5. 每个类型至少 1 个字段；必填字段尽量少；枚举写全 `values` 并给 `default`。
6. 路径模式以 `root/` 开头，含 `{slug}` 或 `{date}`。
7. 每个 `required` 章节在两份模板里都有同名标题（中文模板用中文标题，英文模板用英文标题）。
8. 模板首行是 `# {{title}}`，每行以 `>` 开头，没有围栏和 `<!-- … -->`。
9. 规则只用允许的 kind，引用的字段都存在；日期先后用 `date-order`，状态流转用 `flow`。
10. 视图：`board` 有 `group=<enum 字段>`，`calendar` 有 `date=<date 字段>`，`cols` 里的字段都存在。
11. `nav` 的 `card.view` 指向存在的视图；`palette.new` 是本模块的类型。
12. 健康、财务、人际类用 `zone: personal`。
13. `module_validate` 无 errors；warnings 已读并告诉用户。
14. `module_preview` 的样例文档 `valid: true`。

## 回滚
- 草稿不满意：直接再改，或让用户删除草稿（没有实例可删）。
- 已启用后后悔：让用户在「变更历史」里撤销那次变更集。如果已经有按新定义创建的文档，撤销会被拒，改为把模块设成 `archived`。
- 迁移出错：撤销整个变更集，实例文本会一并回到迁移前。

## 错误码
读 `errors[]` 时先看 `code`，再看 `fix`。下面是所有模块相关的码；其余（`E_FM_*`、`E_DATE_FORMAT`、`E_TASK_FORMAT`、`E_SECTION_MISSING` 等）见 `README.md` 与各指南。

| 码 | 怎么改 |
|---|---|
| `E_MOD_FM` | 补齐必填键；删掉未知键；`status` 只能是 draft / active / archived |
| `E_MOD_ID_FORMAT` | id 用小写字母、数字、连字符，字母开头；字段名和规则 id 用下划线 |
| `E_MOD_ID_CLASH` | 换一个模块 id |
| `E_MOD_CORE_FLAG` | 把 `core: true` 改成 `core: false` |
| `E_MOD_SECTION_UNKNOWN` | 二级标题只能是 labels / nav / permissions / type <id> / views / migrations / changelog |
| `E_MOD_SECTION_MISSING` | 补 `## labels` 和至少一个 `## type <id>` |
| `E_MOD_LINE_FORMAT` | 列表行写成 `- 名字: 值 {选项}`；选项里的值含空格或逗号要加双引号 |
| `E_MOD_LABEL_MISSING` | 模块和类型都要同时写 zh 和 en |
| `E_MOD_TYPE_CLASH` | 类型 id 全局唯一；加模块前缀，如 `book-entry` |
| `E_MOD_FIELD_RESERVED` | 换名；`type created updated source title path by id module version core zone` 不能当字段名 |
| `E_MOD_FIELD_DUP` | 同一类型里字段名不能重复 |
| `E_MOD_FIELD_TYPE` | 只能是 string number bool date enum link list |
| `E_MOD_FIELD_OPT` | 只用该类型允许的选项（见 `doc-types.md`）；值格式要对 |
| `E_MOD_ENUM_VALUES` | enum 必须写 `values: a|b|c`，2–50 个，不重复，小写 |
| `E_MOD_DEFAULT_TYPE` | default 要符合字段类型；enum 的 default 必须在 values 里；date 可写 today |
| `E_MOD_PATH_PATTERN` | 以 `<root>/` 开头；只用 `{slug} {date} {year} {month} {field.名}`；至多 4 段；至少含一个能区分文档的占位符 |
| `E_MOD_ROOT_OVERLAP` | 换 root，不要等于或包含/被包含于别的模块 root |
| `E_MOD_TEMPLATE` | 每行以 `>` 开头；首行 `# {{title}}`；去掉围栏和 HTML 注释；占位符只用允许的 |
| `E_MOD_TEMPLATE_INVALID` | 模板缺了必填章节标题，或标题和 `### sections` 里的不一致 |
| `E_MOD_RULE_FORMAT` | rule kind 只能是 date-order not-after-today required-when forbidden-when flow immutable unique |
| `E_MOD_RULE_REF` | 规则里的字段必须存在，且类型对（date-order 两边都是 date） |
| `E_MOD_VIEW_FORMAT` | 视图行：`- 名: docs type=… …`；token 之间空格分隔 |
| `E_MOD_VIEW_REF` | type / 字段 / cols 要存在；board 要 `group=` enum 字段；calendar 要 `date=` date 字段 |
| `E_MOD_NAV` | area 只能是 projects knowledge life journal inbox；card 的 view 要存在；size 是 main 或 side |
| `E_MOD_CARD_CLASH` | 同一模块里 card id 不能重复 |
| `E_MOD_PERM` | zone 只能 open 或 personal；agent-edit 只能 free append readonly |
| `E_MOD_ICON` | 图标只能用 `doc-types.md` 白名单里的名字 |
| `E_MOD_LIMIT` | 按提示减少数量或拆成两个模块 |
| `E_MOD_VERSION` | 有变更就把 version 加 1；不能减小 |
| `E_MOD_BREAKING` | 加 `## migrations` 并把 version 加 1；或改成兼容写法（如加可选字段） |
| `E_MOD_MIGRATION` | 迁移行写成 `- 1>2: 操作 键=值`；引用的类型和字段要存在 |
| `E_MOD_BREAKS_EXISTING` | 看 `impact.failing`：给新必填字段加 default，或写迁移，或改为可选 |
| `E_MOD_STATUS` | 你只能写 draft；有实例的模块不能退回 draft，只能 archived |
| `E_MOD_HAS_DOCS` | 有实例的模块不能删；改成 archived |
| `E_EXT_TARGET` | `extends` 必须是已存在的核心模块 id；不能改 root/类型 id |
| `E_EXT_REMOVE` `E_EXT_RENAME` `E_EXT_RETYPE` | 不要动核心字段；只加新字段，用新名字 |
| `E_EXT_REQUIRED` | 新字段不能必填，或必填但给 default（并通过影响分析） |
| `E_EXT_SECTION` | 不要改核心固定章节；只加新章节 |
| `E_EXT_TEMPLATE_CORE` | 覆盖模板时保留核心类型全部固定章节标题 |
| `E_EXT_RULE` | 扩展层规则只能带 `warn: true` |
| `E_EXT_PERM_LOOSEN` | 只能收紧 zone 和 agent-edit |
| `E_MOD_TYPE_INACTIVE` | 模块还是 draft；等用户启用后再建实例 |
| `E_MOD_ARCHIVED` | 模块已归档；请用户重新启用，或换用其它模块 |
| `E_MOD_OUT_OF_ROOT` | 把文档放到模块 root 下，或改 type |
| `E_MOD_FOREIGN_TYPE` | root 下只放本模块的类型 |
| `E_MOD_FIELD_REQUIRED` | 补上必填字段 |
| `E_MOD_FIELD_VALUE` | 值要符合类型、枚举、范围；用 `doc_schema(type)` 查合法值 |
| `E_MOD_FIELD_UNKNOWN` | 字段名拼错？用 `doc_schema(type)` 看有哪些字段 |
| `E_MOD_RULE` | 看 `params.rule` 和 `fix`，按规则改值 |
| `E_MOD_FLOW` | 状态只能按定义的流转走；看 `expected` 列出的下一个状态 |
| `E_MOD_IMMUTABLE` | 这个字段创建后不能改；要改请提建议给用户 |
| `E_MOD_SECTION_AGENT` | 该章节你只能追加，或只写进 `> [!agent]` 草稿 |
| `E_MOD_LINK_BROKEN` | 链接目标不存在或类型不对；先 `doc_search` 找到正确路径 |
| `E_MOD_UNIQUE` | 同类型里已有相同的值；改值或改去编辑已有文档 |
| `E_STALE_REGISTRY` | 模块定义刚被改过；重新读 `doc_schema(type)` 再提交 |
~~~~

### B.3 `system/guide/doc-types.md`

~~~~markdown
---
type: system
created: 2026-11-20
---
# 文档类型参考

每篇文档开头有 frontmatter，其中 `type` 决定它属于哪个类型、遵守哪些规则。想知道某个类型要写什么，**先调 `doc_schema(类型id)`**，它返回字段表、规则、路径模式和一个正确样例。本篇是语法与取值的完整参考。

## 规则
1. frontmatter 必须有 `type` 和 `created`，`created` 是 `YYYY-MM-DD`。
2. 字段名与类型名是英文标识，不要翻译；显示名只写在标签里。
3. 空值等于没写；必填字段不能为空。
4. 链接值要加引号：`"[[路径或标题]]"`；列表写成 `[甲, 乙]`。
5. 未知字段名对 Agent 是错误；拿不准先 `doc_schema`。
6. 不要把秘密写进文档，只写「在哪个密码库条目」。

## 核心类型一览（不能改，可加可选字段）
| 类型 id | 用途 | 固定章节（中 / 英） |
|---|---|---|
| `project` | 项目主页 | 目标 / Goal、下一步 / Next steps、待办 / Open tasks、近期日志 / Recent log |
| `project-log` | 项目日志 | 日志 / Log |
| `project-decisions` | 项目决策 | 决策 / Decisions |
| `daily` | 日记 | 今日重点 / Focus、记录 / Notes |
| `person` | 人物 | 基本信息 / Basics、最近互动 / Recent contact |
| `tasks` | 待办清单 | 待办 / Tasks |
| `calendar` | 月度日程 | 见 `todos-events.md` |
| `system` | 系统文档 | 规则 / Rules |
| `workbench` | 首页工作台 | 见 `home-workbench.md` |
| `note` | 通用笔记 | 无 |

预设类型（可被用户改定义）：`paper`（一句话摘要 / One-line summary、笔记 / Notes）、`area`。

## 字段类型
| type | 写法 | 可用选项 |
|---|---|---|
| `string` | `author: 刘慈欣` | `max`（默认 200，单行） |
| `number` | `rating: 4` | `min` `max` `int` |
| `bool` | `active: true` | — |
| `date` | `started: 2026-11-18` | `default: today` |
| `enum` | `status: reading` | `values`（必填，`a|b|c`） |
| `link` | `routine: "[[fitness/routines/ppl]]"` | `to`（目标类型 id，或 `*`） |
| `list` | `tags: [科幻, 经典]` | `of: string|number|link`；`of: link` 可加 `to`；最多 30 项 |

通用选项：`default` `zh` `en` `hint`（给你看的一句话填写说明，加引号）`immutable`（创建后不可改）`unique`（同类型内唯一）。必填在类型后加 `!`。

字段行写法：
```text
- <字段名>: <类型>[!] {选项, 选项}
- rating: number {min: 1, max: 5, int, zh: 评分, en: Rating}
- status: enum! {values: want|reading|done|dropped, default: want}
```
字段名：小写字母开头，只含小写字母、数字、下划线，最长 32。**保留字**：`type created updated source title path by id module version core zone`。

## 章节
```text
- 笔记 | Notes {required, agent: append}
- 我的看法 | My take {required, agent: readonly}
```
`required`：缺了就拒。`agent`：`free` 自由改（默认）、`append` 只能追加、`readonly` 只能写进 `> [!agent]` 草稿。标题中英任一都算匹配。

## 规则（只有这几种）
```text
- r_order: date-order started <= finished
- r_future: not-after-today finished
- r_done: required-when finished when status=done
- r_nofin: forbidden-when finished when status=want
- r_flow: flow status: want>reading, reading>done
- r_fixed: immutable date, author
- r_uniq: unique isbn
- r_soft: required-when rating when status=done {warn: true, fix: "读完后补评分"}
```
`warn: true` 只警告；`fix` 是出错时给你的修复提示。`flow` 只管**更新**，新建不限。

## 路径与模板
路径模式：以模块 `root/` 开头，最多 4 段；占位符 `{slug}`（标题规整后）、`{date}`（有 `date` 字段取它，否则取创建日）、`{year}` `{month}`、`{field.名}`（必须是必填的 string/enum/date/number 字段）。重名自动加 `-2`。

模板：`### template.zh` / `### template.en` 下每行以 `>` 开头。首行 `# {{title}}`。可用占位符 `{{title}}` `{{date}}` `{{year}}` `{{month}}` `{{field.名}}` `{{query:视图名}}`（实例化时展开为该视图的查询块）。不能有围栏代码块，不能有 `<!-- agent:` `<!-- todo:` `<!-- event:`。frontmatter 不写在模板里，系统按字段自动生成。必填章节的标题两份模板里都要有。

## 保留字
- 模块 id / root：inbox journal calendar projects research areas people life outputs archive system my-notes notes todos ledger guide modules knowledge
- 类型 id：project project-log project-decisions daily person paper note tasks area system workbench calendar module module-ext folder book travel wish recipe checklist output
- 首页组件 id：schedule todos inbox agents projects recent_docs capture calendar week_stats pinned running；`m:` 开头归模块

## 图标白名单
`book-open` `book` `briefcase` `calendar-days` `clipboard-list` `dumbbell` `heart` `heart-pulse` `home` `inbox` `list-checks` `scroll-text` `scale` `sparkles` `user-round` `users` `wallet` `receipt` `plane` `utensils` `film` `music` `camera` `graduation-cap` `flask-conical` `code` `lightbulb` `target` `trophy` `shopping-cart` `car` `pill` `baby` `paw-print` `leaf` `coffee` `gamepad-2` `file-text` `folder`
（落地时以代码里的 `MODULE_ICONS` 为准；不在表里报 `E_MOD_ICON`。）

## 权限
- `zone: open` 普通；`zone: personal` 个人（你只能追加或提建议）。模块不能用 `system` / `sealed`。
- `agent-create: false`：你新建文档会变成建议卡，等用户批准。
- `agent-edit`：`free` > `append` > `readonly`，章节上的 `agent:` 只能更严。

## 限额
启用的模块 ≤ 30；每模块类型 ≤ 8；每类型字段 ≤ 40、规则 ≤ 30；枚举值 ≤ 50；视图 ≤ 20；卡片 ≤ 6；定义文档 ≤ 32 KB；模板 ≤ 8 KB。
~~~~

### B.4 `queries.md`（要点；落地前补全文）

必须覆盖：① 动词 `tasks`（现有：`project= due=today|week|overdue done=false|true|any by=agent`）与 `docs`；② `docs` 过滤 token（`type=` 必填、`字段op值`、`in=` `q=`、日期宏 `today -6d +3d`、`a|b`）；③ `sort= limit= cols= view= group= date=`；④ `use=<模块>.<视图>`；⑤ 四种 `view` 的要求与渲染；⑥ 在文档里写查询块的方法（` ```query ` 围栏）与「错误会在块内显示，不会让页面崩」；⑦ 5 个复制即用的例子（本周训练、在读的书、逾期台账……）；⑧ 与 `E_QUERY_VERB` / `E_MOD_VIEW_*` 的对应。

### B.5 `home-workbench.md`（要点）

把现有 `platform/docs/home-workbench.md` 复制为指南，新增一节「模块卡片」：`- m:<模块id>.<card id> {limit: N}`，`limit` 1–20；模块非 active 时该行被跳过并给警告；Agent 改首页布局只改 `## main`/`## side` 列表，不动说明文字。（该文件正被他人改动，落地时以当时版本为准。）

### B.6 `todos-events.md`（要点）

由 `lib/mdTodos.ts`、`lib/mdEvents.ts`、`lib/mdCore.ts` 的当前语法生成：待办行格式、`@due()` `@prio()` `@project()`、`<!-- todo:… -->` / `<!-- event:… -->` 机器注释（由平台生成，Agent 不得编造或修改 id）、日程行与 `calendar` 月文档格式、相关错误码（`E_TODO_*` `E_EVENT_*`）。**该部分其他 Agent 正在改，本规格不复述语法，避免写出过期内容。**
