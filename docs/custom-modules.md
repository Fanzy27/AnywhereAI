# 自定义目录与文档结构（轻量模块）设计规格 v0.2

状态：设计稿，只写规格，未改任何源码。取代 v0.1（重型「定义文档 + 归档 + 生命周期」方案，已作废）。
依据：平台方案 v1.3 §4（文档系统）、§5（内置功能与写入校验）、§11；`docs/home-workbench.md`；`docs/todo-sessions.md` §12；
前端 `web/src/{lib/workbenchDoc.ts,lib/workbench.ts,lib/guides.ts,lib/mdIndex.ts,pages/docs/*,data/mock.ts,skills/customize-docs.md}`。

> 一句话：**模块 = 一个目录**。默认就是一个普通 Markdown 文件夹，没有注册表、没有 schema、没有定义文档。
> 想要结构，才在目录里放可选的 `AGENTS.md`（给 Agent 的常驻说明）和 `_module.md`（轻量字段声明）。
> 想让目录出现在左侧导航，才在 `system/nav` 里挂一行。想让它出现在首页，才在 `system/home` 里加一张 `query` 卡片或 `![[…]]` 嵌入。
> 每一步都是**可选、独立**的；文档**不归档**，要结束一件事就改状态字段（`status`），文档留在原处。

---

## 0. 最终决策（均已定，下文逐条落地）

| # | 决策 | 落在哪一节 |
|---|---|---|
| 1 | 模块 = 目录；默认纯 Markdown 文件夹，无注册表/schema/定义文档 | §1 |
| 2 | 用户可建新顶级目录，但**默认不在导航**；只有 `system/nav` 列出它才挂载（label/icon/order）。一般由 Agent 编辑 | §2 |
| 3 | 库是真实文件：Finder/终端里建的目录与文件必须出现在平台（扫描器/watcher/索引重建/无 id 文件/冲突）；未挂载目录在「全部文件」视图可见 | §3 |
| 4 | 用户目录里的日期**不**投影到日历；只有真正的事件行才进 | §3.6 |
| 5 | 可选 `AGENTS.md`（常驻说明，根→目录链自动读，没读写入被拒 `E_GUIDE_UNREAD`）与可选 `_module.md`（轻量字段声明）；**只有三类动作要批准**：带校验规则的 `_module.md`、`system/nav` 挂载、`system/home` 接线；普通建目录与写文档不需要；核心内置目录锁定（Agent 只能加可选字段） | §1.3、§4、§8 |
| 6 | 层级：`x.md` 可拥有同级目录 `x/`（父文档即着陆页）；深度、排序、着陆页、导航树、面包屑、移动/改名后链接存活、与 `DocNode.children` 的映射 | §5 |
| 7 | 时间序列模块按日期分片（`分片`）：`journal/YYYY/MM/YYYY-MM-DD`；周/月复盘、台账按年；树自动按年/月分组、最新展开；Agent 在正确分片建今天的日记；从平铺 `journal/2026-11-18` 迁移 | §6 |
| 8 | 「Agent 修改规范」：改文档系统的逐步规则 + 可直接种入的根 `AGENTS.md` 补充、`docs-structure` skill 提纲、与 `customize-docs` 的衔接 | §7 |
| 9 | 两个示例（读书、健身）、文件级改动清单、错误码表、分阶段实施、未决问题、未验证清单 | §9–§14 |

**不引入的概念**：归档（目录或状态）、模块生命周期（draft/active/archived）、模块注册表、模块版本与迁移、扩展叠加层 `.ext.md`、类型全局唯一约束、`m:` 首页组件。v0.1 中保留的只有：**错误码风格**（`E_*` + `{code, line, params, expected, fix}`）与**校验器链**（全局体检 → 核心类型 → 目录声明 → 权限，§4.5）。

---

## 1. 模块 = 目录

### 1.1 默认形态

一个目录 `books/`，里面是任意 `.md` 文件和子目录，没有别的：

```
books/
  dune.md
  three-body.md
```

- 文件不需要 frontmatter 就能被看见（§3.4）；**经平台写入**的文档带最小 frontmatter：`type: note`、`created: YYYY-MM-DD`（`doc_create` 自动补）。
- 目录名：推荐 `^[a-z0-9][a-z0-9_-]*$`；真实文件系统里用户可能建「读书」这样的中文目录，**也接受**。不允许 `\ : * ? " < > |`、首尾空格；`.` 开头视为隐藏、不入库；`_` 开头保留（`_module.md` 是唯一系统文件）。Agent 新建一律用小写英文目录名，显示名由 `system/nav` 的 label 提供。
- 文件名：`.md`；Agent 新建用 `kebab-case` 或 `YYYY-MM-DD-标题`；人手建的中文名照常接受。

### 1.2 四个可选层（逐层叠加、互相独立）

| 层 | 在哪 | 作用 | 需要批准？ |
|---|---|---|---|
| 说明 | `<dir>/AGENTS.md`（`type: guide`） | 给 Agent 的常驻说明；根→目录链随 `doc_read` 附带；没读写入被拒 | 否（普通文档） |
| 结构 | `<dir>/_module.md` | 轻量字段声明；可选校验规则 | 仅当含**校验规则**时 |
| 导航 | `system/nav` 的一行 | 把顶级目录挂进左侧导航 | **是** |
| 首页 | `system/home` 的 `query` 卡片 / `![[…]]` | 在首页显示该目录内容 | **是**（现状即如此） |

没有 `AGENTS.md` / `_module.md` 的目录完全合法，不产生任何警告。

### 1.3 核心内置目录（锁定）

`inbox`、`journal`、`calendar`、`projects`、`people`、`system`（以及后续台账 `ledger`，待定）是代码里有解析/提醒/校验逻辑的目录（对应现有 `KNOWN_TYPES` / `REQUIRED_KEYS` / `FIXED_SECTIONS` 覆盖的类型：`daily`、`project`、`project-log`、`project-decisions`、`person`、`tasks`、`calendar`、`system`、`workbench`…）。规则：

- 永远在导航里：不能从 `system/nav` 删（`E_NAV_CORE_REMOVED`）、不能改 path（`E_NAV_CORE_PATH`）；label / icon / order 可以改。
- 文档类型、必填 frontmatter、固定章节、枚举取值**只读**。
- 可以在这些目录放一份 `_module.md`（`extends: core`），只做一件事：**追加可选字段**。可选字段不带 `!`、`values`、`min`、`max`、规则，所以不需批准；带任何校验 → `E_MODULE_CORE_LOCKED`。
- 其它预设目录（`research`、`areas`、`life`、`outputs`、`my-notes`…）**不锁定**，只是结构包带来的普通目录，用户可随意改（结构包升级策略见 §13）。
- `system/` 遵循 v1.3 §4.2：Agent 只读，改动须用户明确要求并确认。

### 1.4 `type` 的宽容化（对现有代码的唯一必要改动）

`pages/docs/validate.ts` 现对**所有**文档做 `KNOWN_TYPES` / `REQUIRED_KEYS` 检查（`E_FM_TYPE`、`E_FM_REQUIRED`、`E_FM_MISSING`）。要让「普通文件夹」成立：

| 位置 | 无 frontmatter | `type` 不在 `KNOWN_TYPES` | 缺 `created` |
|---|---|---|---|
| 核心目录 | 人/外部：警告 `W_FM_MISSING`（进「待修正」）；Agent：`E_FM_MISSING` | 人：警告；Agent：`E_FM_TYPE`（沿用） | 同左，`E_FM_REQUIRED` |
| 其它目录 | 人/外部：**接受**（视为 `note`）；Agent 经 `doc_create` 自动补，`doc_write` 直写无 frontmatter → `E_FM_MISSING` | 接受，按 `note` 外观显示（目录有 `_module.md` 的 `doc_type` 则以它为准） | 接受（用文件创建时间） |

其余全局体检（待办行、`@due`、日期、围栏、来源标记、`todo`/`event` 机器注释）对所有文档恒运行。

---

## 2. 新建顶级目录与导航挂载 `system/nav`

### 2.1 新目录默认不在导航

用户（或 Agent）建 `books/`：

1. 文件入库，索引收录；搜索、反链、`doc_query`、`[[链接]]` 立即可用。
2. 左侧导航**不变**。
3. 「全部文件」视图（§3.5）能看到它，带「挂到导航…」按钮（生成一条 `system/nav` 改动，走批准）。

理由：避免 Agent 随手建目录污染导航；避免外部工具（同步盘、`.git`、脚本产物）建的目录自动冒出来。

### 2.2 `system/nav` 文档格式

风格与 `system/home` 相同：frontmatter + 二级标题 + 列表行 + `{k: v}` 设置。路径 `system/nav`，`type: nav`，`zone: system`。

```markdown
---
type: nav
created: 2026-11-20
---
# 导航

> 核心目录始终存在，下面只调整显示；新目录必须在这里列出才会出现在导航里。

## core
- inbox {order: 10}
- journal {order: 20}
- calendar {order: 30}
- projects {order: 40}
- people {order: 60}

## mounted
- books {label: 读书, label_en: Books, icon: book-open, order: 120, area: knowledge}
- fitness {label: 健身, label_en: Fitness, icon: dumbbell, order: 130, area: life}
```

`validateNav`（纯函数，仿 `validateWorkbench`）：

| 项 | 约束 | 错误码 |
|---|---|---|
| frontmatter | `type: nav`、`created` 必填 | `E_FM_*`、`E_NAV_TYPE` |
| 小节 | 只有 `## core` 与 `## mounted`，各至多一次 | `E_NAV_SECTION_UNKNOWN` |
| 行格式 | `- <顶级目录名> [{设置}]`，单段路径；子目录自动出现在父目录下，不可单独挂载 | `E_NAV_ITEM_FORMAT` |
| 目录存在 | `mounted` 里的目录必须存在且至少含一份文档或子目录 | `E_NAV_DIR_MISSING` |
| 不重复 | 一个目录只出现一次 | `E_NAV_DUP` |
| 核心 | `## core` 必须列全 §1.3 的核心目录；核心目录不得放进 `mounted` | `E_NAV_CORE_REMOVED`、`E_NAV_CORE_PATH` |
| 设置 | `label`（mounted 必填，≤ 20 字）、`label_en`（缺则用 `label`）、`icon`（白名单，缺省 `folder`）、`order`（整数 0–999，缺省 100）、`area`（`projects|knowledge|life|journal|inbox`，缺省 `knowledge`） | `E_NAV_SETTING_KEY`、`E_NAV_SETTING_VALUE` |
| 图标 | 白名单与 `parts.tsx` 的静态 import 同步 | `E_NAV_ICON` |
| 保留名 | 不得挂载 `system`、`.`/`_` 开头目录 | `E_NAV_RESERVED` |
| 上限 | `mounted` ≤ 30 行，整篇 ≤ 8000 字 | `E_NAV_LIMIT` |

示例错误（形状同 `home-workbench.md`：`expected`/`fix` 是英文，文档页按 `docs.err.<CODE>.{msg,expect,fix}` 本地化）：

```json
{ "code": "E_NAV_DIR_MISSING", "line": 14, "params": { "dir": "boks" },
  "expected": "a top-level directory that exists in the vault",
  "fix": "create `boks/` with at least one document, or correct the name (did you mean `books`?)" }
```

- **谁写**：一般是 Agent（经 `/docs-structure`）。`system/` 区 Agent 只读，所以**每次改 `system/nav` 都要用户确认**（「导航改动」卡，显示 diff）；人直接在文档页改沿用现有 `sysAsk` 确认。
- **代码**：`lib/nav.ts`（新，纯函数）：`parseNav` / `serializeNav` / `validateNav` / `defaultNavText(lang)` / `navEntries(tree, navDoc)`。无法理解的行在写回时原样保留（同 `serializeWorkbench`）。
- **损坏/缺失**：回退 `defaultNavText`（只有核心目录），文档页顶部提示「导航文档有错误」。
- 未挂载目录**不是错误**。已挂载目录被删光 → 该行灰显并给 `E_NAV_DIR_MISSING`（不影响其它行生效）。

### 2.3 排序与区

- 顶级顺序：核心与已挂载合并，按 `order` 升序，同值按显示名 `localeCompare`。核心默认 `order` 10–90。
- 显示名：`label`（zh）/ `label_en`（en），回落目录名。
- `DocumentHub` 的 5 区（`documentArea()`）不变；挂载目录用 `area` 归区。

---

## 3. 库是真实文件：扫描、监视、索引

> v1.3 §4.1 写的是「存储在中枢，Doc 有 ULID doc_id」。本节把它落成**中枢上的一个真实目录树**（vault root），数据库只是派生索引；这样 Finder/终端/Obsidian/Git 里的改动也算数。每日导出的只读 Git 镜像（v1.3 §4.3）是另一回事，仍是单向备份。

### 3.1 事实来源

- vault root 下 `*.md` 是文档本体；其它文件按附件（内容哈希，v1.3 Attachment）。
- 索引（todos/events/links/全文/树/id 映射）可从文件**完全重建**。
- 平台写入 = 原子写文件（临时文件 + rename）+ 写修订记录。修订表与 `doc_id` 映射存在 vault 外的 `.aa/`（SQLite），**不写进用户目录**。
- 默认忽略：`.aa/`、`.git/`、`.obsidian/`、`node_modules/`、`.` 开头的文件与目录、`*.tmp`、`~$*`、`.DS_Store`；`.aa/ignore` 可追加 glob。

### 3.2 扫描器与 watcher

| 时机 | 做什么 |
|---|---|
| 启动 | **全量扫描**：遍历，与索引比对 `(path, size, mtime, 内容哈希)`；只对变化文件重解析；缺失的标记删除 |
| 运行中 | watcher（macOS FSEvents / Linux inotify；具体库待选）收集事件，**去抖 300 ms 并按路径合并** |
| 兜底 | 每 5 分钟一次轻量对账（只 stat）；watcher 丢事件、网络盘、容器卷时纠偏 |
| 手动 | 设置 → 数据 →「重新扫描」。重建索引 = 清空派生表后全量扫描，`doc_id` 映射保留 |

| 事件 | 处理 |
|---|---|
| 新建文件/目录 | 入库、分配 `doc_id`（§3.4）、解析 frontmatter/待办/事件/链接、更新索引、推送 `docs.changed` |
| 内容变化 | 新修订 `by: external`；哈希相同（只改 mtime）忽略 |
| 删除 | 标记 `deleted`，修订历史可恢复（这是「被删」，不是归档）；反链显示断链 |
| 重命名/移动 | §3.3 |
| 写入中的半成品 | 文件 1 秒无变化后才入库 |

### 3.3 外部移动/改名的识别

文件系统常给 `delete + create`。识别顺序：

1. watcher 给了 rename 配对事件 → 直接认。
2. 500 ms 窗口内「删除的」与「新建的」**内容哈希相同**（或 fileId/inode 相同）→ 认定移动，沿用 `doc_id`，写 `redirect(oldPath → doc_id)`。
3. 整个目录改名：对其下每个文件按 2 匹配，多数匹配则整体认定为移动。
4. 认不出来（改名同时改了内容）→ 当作「删除 + 新建」，新 `doc_id`；旧链接显示断链，提示「可能是改名，要合并吗？」，人确认后把旧 id 映射到新文档。

链接处理见 §5.5。

### 3.4 没有 id / 没有 frontmatter 的文件

- **不改用户文件**。`doc_id` 先存在索引库，键为 `(path, 内容哈希, fileId)`（匹配逻辑同 §3.3）。
- 第一次**经平台写入**时才把 `id: <ULID>` 固化进 frontmatter（无 frontmatter 就补 `type: note`、`created`、`id`）——与 `todo-sessions.md` §12.1「手写待办行第一次被 patch 才固化 id」同一思路。是否接受这一点见 §13。
- 索引里的 `type`：有 frontmatter 取之；否则核心目录按位置推断（`journal/`→`daily`、`calendar/`→`calendar`…，推断不了为 `note`），其它目录为 `note`。
- 标题：frontmatter `title` → 首个 `# ` 标题 → 文件名。
- 无 frontmatter 的文件在普通目录里合法，**不进**「待修正」；只有核心目录里才进（给人一个批量修的入口，沿用导入器「导入待修正」的概念）。
- 复制产生两个相同 `id`：mtime 较晚者分配新 `id` 并经平台写回；警告 `W_ID_DUP`。

### 3.5 「全部文件」视图

文档页新增入口「全部文件」（与「最近」「搜索」并列）：

- 展示 vault 的**真实目录树**，不看 nav、不看 `type`：目录、`.md`、附件、被忽略项（灰显）。
- 核心/已挂载目录有小圆点；**未挂载的顶级目录**标「未在导航」+「挂到导航…」按钮。
- 点任一 `.md` 在文档页打开（按 `note` 外观渲染）。
- 顶部状态：「上次扫描 2 分钟前 · 1,248 个文件 · 3 个待修正 · 0 个冲突」。
- 数据来源是索引的 `path` 集合，**不引入新存储**（§5.7）。

### 3.6 日期与日历

- 用户目录里的文档，不论文件名或 frontmatter 有没有日期（`started: 2026-11-18`、`2026-11-18-腿部力量.md`），**一律不投影到日历**。
- 进日历的只有：`calendar/YYYY-MM` 里的日程行，以及任意文档里**带 `<!-- event:… -->` 机器注释的日程行**（`todo-sessions.md` §12.2，`lib/mdEvents.ts` 现有行为，不变）。
- `buildIndex(docs, bodyOf)` 对所有 `.md`（含用户目录）照常解析待办与事件行，不因目录是否挂载而变。想让某次训练进日历，就按事件语法写一行（Agent 用 `event_create`）。

### 3.7 冲突

| 情形 | 处理 |
|---|---|
| 平台有未落盘修订，磁盘文件同时被外部改动 | 以 `base_rev` 为基三方合并（v1.3 §4.3 段落级）；不重叠自动合并；真冲突**磁盘版本为准**，平台版本存为冲突修订并生成冲突卡 |
| 外部与 Agent 同时写同一文件 | 落盘前比较磁盘哈希；不一致 → `E_STALE_BASE`，Agent 重新 `doc_read` 再写 |
| 大小写冲突（macOS 不区分的 `Books/` vs `books/`） | 索引按小写键比较；后到者标「大小写冲突」不入库，提示人处理 |
| 无扩展名文件 `x` 与目录 `x/` 同名 | `W_NAME_CLASH`（`x.md` 与 `x/` 是合法的所有者关系，§5） |
| 外部写入不合规（格式坏、待办行坏） | 文件已在磁盘，不能拒绝；入库为「待修正」并列出错误；能解析的待办/事件照常建索引；Agent 之后写该文档才强制校验 |
| 外部删除/改坏 `AGENTS.md` / `_module.md` / `system/nav` / `system/home` | 回退默认（无规则链、无声明、默认导航、默认首页），文档页顶部提示；修订历史可恢复 |
| 同步盘产生 `xxx (conflicted copy).md` | 当普通文档入库，`W_CONFLICT_COPY` 提示，不自动合并 |

---

## 4. 目录说明与字段声明

### 4.1 目录 `AGENTS.md`（常驻说明）

沿用现有机制（`lib/guides.ts`），只补充与新目录相关的约定。

- 位置：任意目录的 `AGENTS.md`，`type: guide`，建议 ≤ 60 行。
- **读取链**：`requiredGuides(docPath)` = 根 `AGENTS.md` → 沿路径逐级目录的 `AGENTS.md`，最近的在最后。现有实现已按目录逐级，`books/AGENTS.md`、`projects/paper-a/AGENTS.md` 不需要改代码。
- **强制**：`doc_read(path)` 附带链上所有指南并记 `GuideReceipt{path,hash,at}`；Agent `doc_write` 时链上有未读（或读后又改过，hash 不符）→ `E_GUIDE_UNREAD`（`params:{paths, doc}`，`fix:'read <paths> first'`）。人工与同步写入不受影响。
- **建新目录时**：写 `books/dune.md` 的链是 `[AGENTS.md]`（加上 `books/AGENTS.md`，若已存在）。所以 Agent 建新目录前必须已读根 `AGENTS.md`——这是它读到 §7「Agent 修改规范」的保证。
- **外部 CLI Agent 自动读取（未验证）**：
  - 我的记忆：Claude Code 从 cwd 向上加载 `CLAUDE.md`，并在读取子目录文件时按需加载该子目录的 `CLAUDE.md`（它读的是 `CLAUDE.md` 而不是 `AGENTS.md`，需用 `@AGENTS.md` 引用或软链）；Codex 按「git 根 → cwd」合并 `AGENTS.md`，对 cwd 之下子目录是否按需加载不确定。**两者都没有在参考仓库里验证。**
  - 参考仓库：`data/research/oar/experiments/sharing/*` 只记录了「项目 `AGENTS.md` 被读到」，并明确写「出现在历史里只说明文件被读过，不能说明哪条指令生效」；`DS-Bot` 只有项目级 `AGENTS.md` 维护流程（用户批准后才写入）；`deepseek-harness` 未找到相关结论。**没有找到嵌套 `AGENTS.md` 自动加载的证据。**
  - 结论：中枢 `doc_read`/`doc_write` 的链式附带与 `E_GUIDE_UNREAD` 是**平台自己的保证**，不依赖外部 CLI；外部 CLI 当「尽力」。是否在 vault 根放一份内容为 `@AGENTS.md` 的 `CLAUDE.md` 见 §13。
- **谁能改**：根与 `system/AGENTS.md` 在 system 区（Agent 只读需确认）；用户目录下的 `AGENTS.md` Agent 可写，**不需批准**。

### 4.2 `_module.md`（可选，轻量字段声明）

只有**想要结构**时才放。语法 = frontmatter + 固定二级标题 + 列表行（与 `workbenchDoc.ts` 同风格，**无围栏代码块**）。

```markdown
---
type: module
created: 2026-11-20
doc_type: book          # 本目录文档的默认 type（缺省 note）
shard: none             # none | YYYY | YYYY/MM（§6；缺省 none）
order: 100              # 可选：目录在树里的排序
---
# 读书

## fields
- author: string {zh: 作者, hint: "只写作者名"}
- status: string {default: want, zh: 状态, hint: "want|reading|done"}
- rating: number {zh: 评分, hint: "1-5"}
- started: date {zh: 开始}
- tags: list {of: string, zh: 标签}
```

**字段行**：`- <key>: <type> [{选项}]`。`key` 为 `^[a-z][a-z0-9_]{0,31}$`；`type` ∈ `string | number | bool | date | enum | link | list`。选项：`default`、`zh`/`en`（显示名）、`hint`（≤ 120 字，给 Agent 的填写说明）、`values`（enum）、`min`/`max`/`int`（number）、`of`（list）、`to`（link 目标目录）、`!`（必填，写在类型后）、`unique`、`immutable`。保留键：`type created updated id title path by order source`。

**两档效力**（决定是否需要批准）：

| 档 | 判定 | 行为 | 需批准 |
|---|---|---|---|
| **提示档** | 没有 `!`、`values`、`min`、`max`、`int`、`unique`、`immutable`，也没有 `## rules` | 字段只是说明与默认值；类型不符给**警告** `W_FIELD_VALUE`，未声明的键给 `W_FIELD_UNKNOWN`，不拒绝 | **否** |
| **校验档** | 出现上述任一项 | 对 Agent 写入与经平台的人工保存按声明校验，不合规**拒绝**（`E_FIELD_REQUIRED`/`E_FIELD_VALUE`/`E_RULE`）；已在磁盘上的外部文件只警告（§3.7） | **是**（`needs_review` 卡） |

- 规则 `## rules`（校验档）：`- <rule-id>: <kind> <args> [{warn: true, fix: "…"}]`，闭集 `date-order`、`not-after-today`、`required-when`、`forbidden-when`、`flow`、`unique`（语法同 v0.1，不引入表达式）。例：`- r_done: required-when rating when status=done`。
- 适用范围：本目录的文档及后代目录（后代有自己的 `_module.md` 时最近者生效）；`AGENTS.md`、`_module.md` 本身与 `type` 不等于 `doc_type` 的文档不受约束。
- 核心目录里的 `_module.md`：`extends: core`，只允许提示档；校验档 → `E_MODULE_CORE_LOCKED`。
- `_module.md` 本身是文档，写它走普通 `doc_write`（`validateModuleDef` 纯函数）；校验档由 L5 拦成 `needs_review`。
- 限额：字段 ≤ 30、规则 ≤ 20、枚举值 ≤ 30、文件 ≤ 8 KB（`E_MODULE_LIMIT`）。

### 4.3 查询：目录即数据源

不新增视图/卡片概念。首页与任何文档里的 ` ```query ` 块是现有机制；需要把动词表从 `tasks` 扩展一个只读的 `docs`（P3）：

```
docs in=books status=reading sort=-updated limit=8 cols=title,author
```

- `in=<目录>` 取该目录子树；过滤 `<字段><op><值>`，op ∈ `= != >= <= > < ~=`；`sort`、`limit`（≤ 50）、`cols`；字段值读 frontmatter，类型按 `_module.md`（没有就当字符串）。无 `_module.md` 时可用 `title`、`created`、`updated`、`path` 与 frontmatter 里实际存在的键。
- 这是 §9 里「接入首页」的数据通路；若 P3 未完成，退路是 `![[books/index#在读]]` 嵌入一节（现有机制）。

### 4.4 三个文件各管一件事

目录 `AGENTS.md`（给 Agent）、`_module.md`（字段声明）、所有者 `x.md` 或 `x/index.md`（着陆页，给人读）互不替代，且都可不存在。

### 4.5 校验器链（保留自 v0.1，简化）

按序执行，任何错误整笔拒绝（外部写入除外，§3.7），错误按 `(链序, 行号)` 排序：

| 序 | 校验器 | 适用 | 可被目录声明绕过 |
|---|---|---|---|
| G | **全局体检**：frontmatter（§1.4 宽容规则）、`type`/`created`、日期真实、待办行/`@due`、来源标记、围栏闭合、机器注释 | 所有文档 | 否 |
| C | **核心类型**：`workbench`→`validateWorkbench`、`nav`→`validateNav`、`daily` 固定章节、`project` 的 `next_action`、`FIXED_SECTIONS` | 核心目录与 `system/` | 否 |
| M | **目录声明**：`_module.md` 的字段/规则（提示档只出警告） | 有 `_module.md` 的目录 | 仅限本目录 |
| P | **权限/策略**：zone、Agent 范围、`E_GUIDE_UNREAD`、需批准的动作（§8）、改动行数/频率 | 所有写入 | 否 |

有效权限 = 核心 ∩ 目录声明 ∩ Agent 注册表范围（v1.3 §9）；目录声明只能收紧。

---

## 5. 层级：`x.md` 拥有 `x/`

### 5.1 所有者规则

- `dir/x.md` 与同级目录 `dir/x/` 同名（不含 `.md`）时，`x.md` 是 `x/` 的**所有者/着陆页**：树里 `x` 是一个**文档节点**，`x/` 下内容是它的子节点；点击打开 `x.md`，展开箭头看子节点。
- 现有 demo 已是这种形状：`projects/paper-a`（`type: project`）的 `children` 是 `projects/paper-a/log`、`projects/paper-a/decisions`。
- 没有同名文档的目录 `y/` 是**虚拟文件夹节点**（`DocNode.type === 'folder'`）。
- 着陆页优先级：**所有者 `x.md` > `x/index.md` > 自动生成的目录列表**。`x.md` 与 `x/index.md` 并存 → `x.md` 生效，`index.md` 当普通子文档，并给 `W_TREE_LANDING_DUP`。
- 所有者关系**只由路径推导，不用 frontmatter**（真实文件系统里没有可维护的父子字段）。项目的语义 `parent`（v1.3 §4.4 项目层级）是另一回事，保留不变。

### 5.2 深度与数量

| 项 | 上限 | 超出 |
|---|---|---|
| 路径段数（含文件名） | 8 | Agent 写入 `E_TREE_DEPTH`；外部文件入库但警告，树里折叠为「…更深层」 |
| 所有者嵌套（`a.md`→`a/b.md`→`a/b/c.md`…） | 4 层 | `E_TREE_OWNER_DEPTH` |
| 单目录直接子项 | 500 | 警告 `W_TREE_WIDE`，树里分页（每页 100）；分片目录不计（§6） |
| 路径总长 | 200 字符 | `E_TREE_PATH_LEN` |

### 5.3 排序

同一层内：① frontmatter `order`（整数升序，有 `order` 的在前）；② 名称自然序（`localeCompare(…, undefined, {numeric: true})`）；③ 分片目录例外：按名称**降序**（最新在前）。虚拟文件夹没有 frontmatter，顺序取其着陆页的 `order`，或其 `_module.md` 的 `order`，缺省 100。`AGENTS.md`、`_module.md` 在树里**不作为子项显示**，而是目录行右侧的小图标「说明」「结构」（现 mock 里 `calendar/AGENTS.md`、`system/AGENTS.md` 是显式节点，落地时改成图标）。

### 5.4 导航树与面包屑

- 导航树 = 以核心与已挂载目录为根的森林，逐级展开：目录 → 所有者/文件夹 → 子文档。
- 展开状态沿用 `pages/docs/index.tsx` 的 `open: Set<string>`（现默认 `projects journal people`）；打开某文档自动展开祖先链。
- 面包屑：`库 › 读书 › 沙丘 › 笔记`，每段解析为**着陆页**（所有者或 `index.md`）或虚拟文件夹（点击显示自动列表页）。标题取：着陆页标题 → nav label（顶级）→ 目录名。
- 未挂载目录下的文档：面包屑从「全部文件」开始。

### 5.5 移动与改名：链接如何存活

| 链接形态 | 例 | 解析 |
|---|---|---|
| 文本双链 | `[[books/dune]]`、`[[books/dune\|沙丘]]`、`![[books/dune#笔记]]` | 经 `path → doc_id` 映射解析，显示用当前标题 |
| 相对 Markdown 链接 | `[x](../people/alex.md)` | 同上，按 vault 根路径解析 |
| 机器引用 | `links` 机器 key、`@project(…)`、`system/home` 的嵌入与 `in=`、`system/nav` 的目录名 | 沿用索引 |

**经平台移动/改名**（`doc_move(from, to)`，界面拖拽/重命名/Agent 工具）是一个**变更集**，原子地：

1. 移动文件（所有者 `x.md` **同时移动 `x/`**；只移其一 → `E_MOVE_OWNER_SPLIT`）；
2. 用反链索引**改写所有文本链接**（含嵌入、`system/home`、`system/nav`）；
3. 写 `redirect(oldPath → doc_id)`（保留期见 §13），旧路径继续解析；
4. 整体可撤销。

约束：核心目录下的文档只能在同类型合法位置内移动（`E_MOVE_CORE_LOCKED`，如不能把 `daily` 搬出 `journal/`、不能改 `journal/YYYY/MM/` 的日期）；目标已存在 `E_MOVE_EXISTS`；目标在自身子树内 `E_MOVE_CYCLE`；目标同样受 §5.2 深度限制。改名目录若在 `system/nav` 里，同一变更集改那一行（这一笔因触及 system 区需要确认）。**Agent 禁止「新建 + 删除」手动搬文档**：删除本就不允许，且会丢 `doc_id`；检测到同变更集一删一近似新建 → `E_MOVE_MANUAL`。

**外部移动**（Finder/终端）：平台不代改其它文件，但 §3.3 保住 `doc_id`、`redirect` 让旧链接继续解析；文档页对被重定向的链接提示「已移动到 …，要修正链接吗？」，一键批量改写（经变更集）；识别不出的当作「删除 + 新建」。

### 5.6 现有 `DocNode.children` 模型的映射

`data/types.ts` 的 `DocNode { id, title, path, type, zone, children?, updatedAt?, by? }` 已能表示所有者关系：`type !== 'folder'` 且有 `children` = 所有者文档；`type === 'folder'` = 虚拟文件夹。新增纯函数 `lib/docTree.ts: buildTree(files, nav) → DocNode[]`（与 `mdIndex.docOrder` 的 `flat()` 并列）：

| 输入（文件集） | `DocNode` |
|---|---|
| `a/b.md`，无 `a/b/` | 叶子文档节点 |
| `a/b.md` + `a/b/*` | 文档节点，`children` = `a/b/` 内容 |
| `a/c/*`，无 `a/c.md` | `{type:'folder', path:'a/c'}` + children |
| `a/c/index.md`，无 `a/c.md` | 文件夹节点，新增可选 `landing: 'a/c/index'` |
| 分片目录（§6） | 文件夹节点下插入**虚拟分组节点**（年/月），新增可选 `virtual: true`；`path` 取 `journal/2026`、`journal/2026/11`，与真实目录一致 |
| `AGENTS.md` / `_module.md` | 不进 `children`；挂在目录节点的可选 `guide?` / `module?` |

要点：`path` 仍是 vault 相对路径且唯一；`id` 对真实文件是 `doc_id`，对虚拟节点是 `v:` + 路径；`zone` 取路径规则（`system/`→`system`，其它默认 `open`，`personal` 由结构包的 zone 表声明）。`docOrder(tree, bodyPaths)` 已把「树里没有的正文路径」排在后面，所以**新文件在树构建完成前也不会丢**（对外部新建文件的安全网）。`mock.ts` 里静态 `docs: DocNode[]` 保留为 demo 种子，落地后由 `buildTree` 取代。

---

## 6. 时间序列模块：分片（`分片`）

### 6.1 结构约定

| 模块 | 路径 | 说明 |
|---|---|---|
| 日记（核心） | `journal/YYYY/MM/YYYY-MM-DD.md` | 一天一篇，`type: daily` |
| 周复盘 | `journal/YYYY/YYYY-Www.md` | ISO 周，如 `2026-W47`；周属于**周四所在的年**；`type: review-week` |
| 月复盘 | `journal/YYYY/YYYY-MM.md` | 与 `MM/` 目录同级；`type: review-month`。也允许放进月目录，不推荐（避免两处） |
| 台账（核心，待定） | `ledger/YYYY/<name>.md` | 按**年**分片 |
| 用户时间序列目录 | 如 `fitness/YYYY/MM/<date>-<name>.md` | `_module.md` 写 `shard: YYYY/MM`（或 `YYYY`） |

周复盘放年目录而不是月目录：周会跨月，放月里有「属于哪个月」的歧义。

### 6.2 校验

- **日期以路径为准**：`journal/2026/11/2026-11-18.md` 的文件名日期必须与 `YYYY/MM` 一致（`E_SHARD_PATH`）；`daily` 的 `created` 可以不等于文件日期（允许补记）。
- 核心 `journal/` 分片由代码强制：Agent 写入拒绝 `E_SHARD_PATH`；人/外部只警告 `W_SHARD_PATH` 并列入「待修正」。
- 用户目录的 `shard:` 只给**警告**（`W_SHARD_PATH`），不拒绝；Agent 的遵守靠目录 `AGENTS.md` 与 `doc_create`。
- `W` 周号 01–53 且该年确有该周。

### 6.3 导航树的自动分组

对分片目录（核心 `journal`、`ledger`，或有 `shard:` 的目录），树按路径里的 `YYYY`、`MM` **自动分组**，无需额外配置：

```
日记
 ▾ 2026
    ▾ 11月                       ← 最新年 + 最新月默认展开
        2026-11-18  周三
        2026-11-17  周二
      2026-11 月复盘
      2026-W47 周复盘
    ▸ 10月
 ▸ 2025
```

- 排序：年、月降序；年节点下先月份组，再周/月复盘文件（降序）。
- 默认展开：**最新的年 + 该年最新的月**；打开某文档时展开其祖先。
- 分组节点是虚拟节点（§5.6），点击打开该分组的自动列表，**不创建文件**。展示名 `2026`、`11月 / Nov` 跟随语言。
- 所有者规则同样适用（`journal/2026/11.md` 存在则是 11 月着陆页；不强制、不推荐，与 `YYYY-MM.md` 并存给 `W_TREE_LANDING_DUP`）。

### 6.4 Agent 在正确分片里建今天的日记

写进根 `AGENTS.md`（§7.2）与 `journal/AGENTS.md`：

1. 取**用户时区**的今天 `YYYY-MM-DD`。
2. 路径 = `journal/<YYYY>/<MM>/<today>.md`；目录是路径的副产品，`doc_create` 自动建，**不需批准**。
3. 先 `doc_read`/`doc_query` 看是否已存在：存在就**追加**，不新建（`E_DOC_EXISTS`）。
4. 一律 `doc_create(type:'daily', date:'today')`，它按模板生成固定章节「今日重点 / 记录」（现有 `FIXED_SECTIONS.daily`）并展开路径；**不要手拼路径**。
5. 周/月复盘：`doc_create(type:'review-week'|'review-month', date:<该周/月任一天>)`；仅在用户要求或到点（周日/月末）时建。
6. 前后端共用纯函数 `lib/shard.ts`：`journalPathOf(date)`、`weekPathOf(date)`、`monthPathOf(date)`、`shardOf(dir, date)`、`isoWeek(date)`、`parseShardPath(path)`。
7. 凌晨几点算「今天」是产品选择，见 §13。

### 6.5 从平铺 `journal/2026-11-18` 迁移

已核实的触点（grep + 部分读取；其他 Agent 在改，落地前重新 grep）：

| 触点 | 位置 | 改动 |
|---|---|---|
| demo 树节点 | `data/mock.ts:139-140`（`journal/2026-11-18`、`journal/2026-11-17`） | 路径改 `journal/2026/11/…`；落地 `buildTree` 后静态节点删除 |
| demo 正文键与链接 | `pages/docs/data.ts`：`BODIES` 键（约 62/76/186/200 行，中英各一）、`[[journal/2026-11-17\|昨天的日记]]`（约 29/153 行）、修订表 `case 'journal/2026-11-18'`（约 282 行） | 改新路径 |
| 种子常量 | `data/seedMd.ts:12` `JOURNAL_TODAY_PATH` | 改为 `journalPathOf('2026-11-18')`，不再写字面量 |
| 文档区归类 | `features/DocumentHub.tsx:17`（`path.startsWith('journal/') \|\| type==='daily'`） | 前缀判断仍成立，无需改 |
| 指南文案 | `pages/docs/guides.ts:41/82`「`journal/` 日记，一天一篇」 | 改为「按年/月分片：`journal/YYYY/MM/YYYY-MM-DD`」 |
| 自检脚本 | `scripts/md-roundtrip.mjs:32,150` | 前缀断言不变；`parseEvents('journal/2026-11-18', …)` 的字面量改新路径 |
| 默认展开集 | `pages/docs/index.tsx:52` | 由「最新年/月展开」逻辑代替硬编码 |
| 结构包 | `presets/general.ts`（含 `journal` 字样，未逐行读） | 种子路径与说明改新结构 |

**真实库迁移**（一次性，一个变更集，可撤销；新版本首次启动提示「整理日记目录」，用户确认后执行）：

1. 扫描 `journal/` 下形如 `YYYY-MM-DD.md`（日期真实）的平铺文件。
2. 对每个 `doc_move('journal/2026-11-18', 'journal/2026/11/2026-11-18')`（保 `doc_id`、改写全部链接、写 `redirect`，§5.5）。
3. 不匹配的文件不动，列在报告里让用户决定。
4. 先 dry-run：文件数、将改写的链接数与前 20 条；有目标冲突则整笔不执行。
5. 过渡期（30 天）仍接受平铺日记并 `W_SHARD_PATH`，之后对 Agent 强制 `E_SHARD_PATH`。
6. **旧链接**：文本已被改写；外部残留的 `[[journal/2026-11-17]]` 靠 `redirect` 兜底。
7. **速记（quick capture）去向**：现在速记写到 `inbox/tasks`（`lib/store.tsx` 的 `INBOX_TASKS`、`addCapture`），**不写日记**，迁移不受影响。若以后改为追加到今日日记，路径必须走 `journalPathOf(today)`，不得再拼 `journal/${date}`。
8. **日记查找**：凡按日期找日记的地方（目前仅 demo 的 `JOURNAL_TODAY_PATH` 与 `DocumentHub` 前缀判断）统一走 `lib/shard.ts`，禁止字符串拼接。

---

## 7. Agent 修改规范（改文档系统的规则）

### 7.1 步骤（建目录 / 移动 / 嵌套 / 挂导航 / 接首页）

1. **读规则链**：`doc_read` 根 `AGENTS.md` 与目标目录链上每级 `AGENTS.md`（`doc_read` 自动附带）。没读完写入被 `E_GUIDE_UNREAD` 拒绝。
2. **看现状**：`doc_search` / 全部文件列表确认目录是否已存在、有无同类目录（别同时建 `book/` 与 `books/`）；`doc_read system/nav` 看是否已挂载。
3. **决定放哪**（下表）。
4. **命名**：目录小写英文 kebab/snake；文件 `kebab-case` 或 `YYYY-MM-DD-标题`；显示名放 `title` 与 nav label，不放文件名。
5. **写**：`doc_create`（首选：按模板、补 frontmatter、展开路径）；改字段 `doc_fields_set`；改正文 `doc_patch`；分片文档**绝不**手拼路径。
6. **移动/改名**：只用 `doc_move`；所有者 `x.md` 与 `x/` 一起搬；绝不用「新建 + 删除」。
7. **校验**：每个改动文档 `doc_validate`；按 `fix` 一次改对；同一变更集连拒 3 次就停手并告诉用户。
8. **需批准的动作**只有三类（§8）：提 `needs_review` 卡，不绕开。
9. **汇报**：改了什么、前后差异、怎么撤销（一个变更集一键撤销）。

| 要做的事 | 放哪 |
|---|---|
| 一次性笔记/想法 | 最合适的已有目录；拿不准 → `inbox/` |
| 属于某项目 | `projects/<项目>/…`（所有者 + 子文档） |
| 一类持续积累的新东西 | 新顶级目录（小写英文）+ 目录 `AGENTS.md` |
| 某文档的细化 | 给它建所有者目录：`x.md` + `x/…` |
| 按时间持续产生 | 分片目录，`_module.md` 写 `shard` |
| 个人敏感（健康/财务） | `personal` 分区目录（由结构包 zone 表声明，Agent 不自己改 zone），Agent 只能追加 |

### 7.2 可直接种入根 `AGENTS.md` 的补充（中文）

追加在「总则」之后（原有内容不动）：

~~~~markdown
## 改文档系统的规则

目录就是模块。默认一个目录就是一个普通 Markdown 文件夹，不需要注册、schema 或定义文档。

### 铁律
1. 先读：根 `AGENTS.md` + 目标目录链上所有 `AGENTS.md`，读完才能写。
2. 不删除文档。要结束一件事就改 `status` 字段，文档留在原处，没有「归档」。
3. 不要用「新建 + 删除」搬文档。移动/改名只用 `doc_move`，它会同时改写所有链接。
4. 所有者文档 `x.md` 与目录 `x/` 一起移动；不要只搬其中一个。
5. 日记与复盘用 `doc_create(type:'daily'|'review-week'|'review-month')`，不要手拼路径。路径形如
   `journal/YYYY/MM/YYYY-MM-DD`；周复盘 `journal/YYYY/YYYY-Www`。先查今天的日记是否已存在，存在就追加。
6. 新建顶级目录**不会**出现在导航里，也不会出现在首页。接入导航是单独一步（改 `system/nav`），
   接入首页是另一步（改 `system/home`）；这两步都要用户确认，且只在用户要求时才做。
7. 用户目录里的日期不会进日历。只有真正的日程行（`calendar/` 里，或带 `<!-- event:… -->` 的行）才进。
8. 核心目录（inbox/journal/calendar/projects/people/system）的类型、必填字段、固定章节不可改；
   只能在该目录放 `_module.md` 追加**可选**字段（不带 `!`、`values`、`min`、`max`、规则）。

### 建一个新目录（读书、健身…）
1. `doc_create` 第一篇文档到 `<dir>/…`（目录自动出现；无需批准）。
2. 可选：写 `<dir>/AGENTS.md`（≤ 60 行：放什么、文件名约定、frontmatter 字段、禁忌）。
3. 可选：写 `<dir>/_module.md` 声明字段。只有字段说明与默认值 → 无需批准；含 `!`/`values`/`min`/`max`/规则 → 需要批准。
4. 用户要求时：在 `system/nav` 的 `## mounted` 加一行（需批准）。
5. 用户要求时：在 `system/home` 加一张 `query` 卡片或 `![[…]]` 嵌入（需批准）。
6. `doc_validate` 每个改动的文档；汇报差异与撤销方法。

### 哪些动作要用户批准
| 动作 | 批准 |
|---|---|
| 建目录、写/改/移动普通文档、写 `<dir>/AGENTS.md`、提示档 `_module.md` | 不需要 |
| 带校验规则的 `_module.md` | 需要 |
| 改 `system/nav`（挂载/改名/排序） | 需要 |
| 改 `system/home`（接首页） | 需要 |
| 改核心目录结构、改 `system/` 下其它文档 | 需要明确要求并确认 |
| 删除文档 | 不允许 |
~~~~

### 7.3 `docs-structure` skill 提纲

新增内置 skill（`web/src/skills/docs-structure.md`，格式同 `customize-docs.md`：frontmatter + `<!-- lang:zh/en -->` 分段）：

```
id: docs-structure
label_zh: 调整文档结构      label_en: Restructure docs
when_zh: 要新建目录、嵌套子文档、移动/改名文档、按日期分片、挂导航时
guides: AGENTS.md
tools: doc_read, doc_write, doc_validate, doc_create, doc_move, doc_search
```

正文提纲：

1. **什么时候用 / 不用**：只改首页布局 → `customize-docs`；只写内容 → 直接 `doc_create`。
2. **步骤**：读规则链 → 盘点现状（`doc_search`、`system/nav`）→ 分类（新目录 / 嵌套 / 分片 / 移动）→ 计划（两三句话，说明是否触发批准）→ 执行（`doc_create`/`doc_move`）→ 可选 `_module.md`、`system/nav`、`system/home` → 校验 → 汇报与撤销。
3. **决策表**：§7.1 的「放哪」。
4. **分支手册**：新目录；加所有者子目录；分片目录；移动/改名（必须 `doc_move`）；挂导航；接首页（`query` 卡片/嵌入，示例同 §9）。
5. **错误码速查**：§11 精简版，含 `fix`。
6. **检查清单**：已读链；没用「新建+删除」搬文档；没删文档；分片路径由工具生成；新目录没被自动挂导航/首页；`system/*` 改动经确认；`doc_validate` 全过；汇报含 diff 与撤销。

`lib/skills.ts` 注册；聊天 `/` 菜单列出；`mockAgentRun.ts` 识别 `/docs-structure` 前缀（同 `/customize-docs`：先读规则链并给计划，不真写）。

### 7.4 与 `customize-docs` 的衔接

- 现状 `customize-docs` 含首页布局、「加目录或模块」、「接首页」三类。**瘦身**：「加目录或模块」整段交给 `docs-structure`；保留首页布局与「接首页」。`guides`（`AGENTS.md, system/AGENTS.md`）不变。
- 衔接点：`docs-structure` 建完目录后用户要求接首页 → 引导改用 `/customize-docs`（或在同一 skill 内完成，二选一见 §13）。
- `customize-docs` 检查清单第 4 条（「新目录没有被自动接入首页」）保留，新增「新目录也没有被自动挂进导航」。
- `check-guides.mjs` 新增断言：根指南含「`system/nav`」「分片」「E_GUIDE_UNREAD」「批准」小节；`system/AGENTS.md` 含 `system/nav` 完整格式与错误码（由 `lib/nav.ts` 常量生成，类似现由 `WIDGET_SPECS` 生成组件表）。

### 7.5 确认矩阵

| 动作 | 人 | Agent | 备注 |
|---|---|---|---|
| 建目录/建文档/改文档（open 区） | 直接 | 直接（经校验） | 受 zone 约束 |
| 写 `<dir>/AGENTS.md` | 直接 | 直接 | 普通文档 |
| 写 `_module.md`（提示档） | 直接 | 直接 | |
| 写 `_module.md`（校验档） | 保存前确认（影响分析） | `needs_review` 卡 | 影响分析 = 现有文档违反新规则的数量与前 20 条 |
| 改 `system/nav` | `sysAsk` 确认 | `needs_review` 卡 | 卡显示 diff |
| 改 `system/home` | `sysAsk` 确认（现状） | `needs_review` 卡 | |
| 核心目录的类型/必填/固定章节 | 不可改（代码） | 不可改 | `E_MODULE_CORE_LOCKED` |
| 移动/改名文档 | 直接（变更集） | 直接（`doc_move`） | 牵涉 `system/nav` 则同变更集确认 |
| 删除文档 | 直接（可撤销，不是归档） | **不允许** | |
| personal 分区写入 | 直接 | 只能追加/提建议 | v1.3 §4.2 |

### 7.6 撤销

- 所有结构改动（建目录、移动、`system/nav`、`system/home`）都是**一个变更集**：文档页「修订」一键撤销；撤销前检查其后是否有人改过同一处，有则拒绝并提示手工处理（v1.3 §4.1）。
- 撤销「建目录」= 回退该变更集创建的文件（标删，修订可恢复），目录为空即消失。撤销移动 = 反向 `doc_move`（链接改写一并回退，redirect 保留）。
- 首页另有 设置 → 首页 → 恢复默认；导航同样提供 设置 → 导航 → 恢复默认（`defaultNavText`，只含核心目录）。

---

## 8. 需要批准的三类动作：实现方式

只有这三类走 L5 `needs_review`（复用提案卡 `kind=proposal` 与 `ConfirmDialog`）：

| 动作 | 触发判定（纯函数） | 卡片内容 |
|---|---|---|
| 校验档 `_module.md` | `validateModuleDef(md).enforced === true` | 新旧 diff + 影响分析（既有文档违规数） |
| `system/nav` | 路径 = `system/nav` | 挂载/改名/排序 diff；被挂目录文档数 |
| `system/home` | 路径 = `system/home`（现状） | 布局 diff |

- 批准绑定**内容哈希**（v1.3 §7.4）：批准后文本再变需重新批准；批准后以「人」作者提交同一变更集。
- 人手写保存：`startEdit` 对 system 区已有确认；校验档 `_module.md` 保存前弹影响分析确认。
- 其它一切不弹卡，避免确认疲劳。

---

## 9. 两个完整示例

### 9.1 读书（`books/`）：说明 + 提示档结构 + 嵌套

```
books/
  AGENTS.md
  _module.md
  dune.md             所有者
  dune/
    notes.md
```

`books/AGENTS.md`（Agent 建，无需批准）：

~~~~markdown
---
type: guide
created: 2026-11-20
---
# 读书（books/）

放在读、想读、读完的书与读书笔记。一本书一篇文档。

## 约定
- 文件名：`kebab-case` 英文（`dune.md`）；标题写中文书名（`# 沙丘`）。
- frontmatter：`type: book`、`created`、`author`、`status`（`want|reading|done`）；可选 `rating`（1–5）、`started`、`tags`。
- 章节：`## 笔记`（可追加）与 `## 我的看法`（只写用户的观点；Agent 的草稿放进 `> [!agent]`）。
- 笔记很长时给这本书建所有者目录：`dune.md` + `dune/notes.md`、`dune/quotes.md`。
- 状态只改 `status`，不移走文档，不删除。
- 这里的日期（`started` 等）**不会**出现在日历；想进日历请另写一行带 `<!-- event:… -->` 的日程。
~~~~

`books/_module.md`（提示档：无 `!`/`values`/`min`/`max`/规则，**无需批准**）：

~~~~markdown
---
type: module
created: 2026-11-20
doc_type: book
---
# 读书

## fields
- author: string {zh: 作者, hint: "只写作者名"}
- status: string {default: want, zh: 状态, hint: "want|reading|done"}
- rating: number {zh: 评分, hint: "1-5"}
- started: date {zh: 开始}
- tags: list {of: string, zh: 标签}
~~~~

> 想强制取值（`status` 只能 `want|reading|done`、读完必须有 `rating`）：把 `status` 改成 `enum {values: want|reading|done, default: want}` 并加 `## rules` 一行 `- r_done: required-when rating when status=done`——这就变成**校验档**，Agent 写入会出批准卡。

`books/dune.md`：

~~~~markdown
---
type: book
created: 2026-11-20
author: 弗兰克·赫伯特
status: reading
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

**（可选）挂导航**，`system/nav` 的 `## mounted` 加一行（需批准）：

```
- books {label: 读书, label_en: Books, icon: book-open, order: 120, area: knowledge}
```

**（可选）首页卡片**，`system/home` 的 `## main` 加一张卡（需批准；需要 P3 的 `docs` 动词，否则改用嵌入）：

~~~~markdown
### 在读

（query 围栏）docs in=books status=reading sort=-updated limit=5 cols=title,author
~~~~

### 9.2 健身（`fitness/`）：分片 + 所有者

```
fitness/
  AGENTS.md
  _module.md                     shard: YYYY/MM（提示档）
  routines.md                    所有者：训练计划
  routines/
    ppl.md
  2026/
    11/
      2026-11-19-leg-day.md
```

`fitness/AGENTS.md`：

~~~~markdown
---
type: guide
created: 2026-11-20
---
# 健身（fitness/）

每次训练一篇文档，放在 `fitness/YYYY/MM/YYYY-MM-DD-<名称>.md`（按年/月分片）；训练计划放在 `routines/`。

## 约定
- 新建训练一律用 `doc_create(type:'workout', date:<日期>)`，它会展开分片路径；不要手拼。
- frontmatter：`type: workout`、`created`、`date`、`kind`（strength|cardio|mobility|sport）、`duration_min`、可选 `rpe`（1–10）。
- 章节：`## 内容`、`## 备注`（Agent 只追加）。
- 本目录若设为 personal 分区，Agent 只能追加或提建议。
- 这些日期不会进日历；想让某次训练出现在日历，另写一行带 `<!-- event:… -->` 的日程。
- `routines.md` 拥有 `routines/`：新增计划放 `routines/<name>.md`，并在 `routines.md` 里列一行 `[[fitness/routines/ppl]]`。
~~~~

`fitness/_module.md`：

~~~~markdown
---
type: module
created: 2026-11-20
doc_type: workout
shard: YYYY/MM
---
# 健身

## fields
- date: date {zh: 日期, default: today}
- kind: string {hint: "strength|cardio|mobility|sport"}
- duration_min: number {zh: 时长(分钟)}
- rpe: number {zh: 主观强度, hint: "1 很轻松，10 力竭"}
~~~~

`fitness/2026/11/2026-11-19-leg-day.md`：

~~~~markdown
---
type: workout
created: 2026-11-19
date: 2026-11-19
kind: strength
duration_min: 55
rpe: 8
---
# 腿部力量

## 内容
- 深蹲 5×5 @ 80kg
- 罗马尼亚硬拉 4×8 @ 60kg

## 备注
下蹲最后一组速度掉得明显，下周减 2.5kg 重做。
~~~~

**导航树**（挂载后）：`健身` → `2026` → `11月` → 当月训练；`routines`（所有者，children=`ppl`）在年份分组之后（分片目录内非分组项排在分组后，见 §6.3）。

**（可选）挂导航**（需批准）：`- fitness {label: 健身, label_en: Fitness, icon: dumbbell, order: 130, area: life}`

**（可选）首页卡片**（需批准）：

~~~~markdown
### 近 7 天力量训练

（query 围栏）docs in=fitness kind=strength date>=-6d sort=-date cols=title,date,duration_min limit=7
~~~~

---

## 10. 文件级改动清单

> 其他 Agent 正在改 store / widgets / 首页文档 / todos-events；落地前先 grep 当前形态。

| 文件 | 改动 |
|---|---|
| `lib/nav.ts`（新） | `parseNav/serializeNav/validateNav/defaultNavText/navEntries`；`E_NAV_*`；图标白名单 |
| `lib/docTree.ts`（新） | `buildTree(files, nav) → DocNode[]`；所有者/文件夹/分片分组；排序 |
| `lib/shard.ts`（新） | `journalPathOf` `weekPathOf` `monthPathOf` `shardOf` `isoWeek` `parseShardPath` |
| `lib/moduleDef.ts`（新） | `parseModuleDef/validateModuleDef`；`enforced` 判定；`E_MODULE_*` `E_FIELD_*` |
| `lib/vault.ts`（新，后端对照实现） | 扫描、对账、移动识别、`doc_id` 映射、redirect（后端语言待定；前端放纯函数规格测试） |
| `data/types.ts` | `DocNode` 加可选 `landing? virtual? guide? module?` |
| `pages/docs/validate.ts` | §1.4 宽容化；接入 `validateNav`/`validateModuleDef`/分片路径；`IssueCode` 增码 |
| `pages/docs/index.tsx` | 树由 `buildTree` 派生；新建菜单按目录；「全部文件」视图；面包屑；展开逻辑 |
| `pages/docs/parts.tsx` | `Tree` 支持虚拟节点、说明/结构图标、分页 |
| `features/DocumentHub.tsx` | `documentArea` 读 nav 的 `area` |
| `lib/mdIndex.ts` | `docOrder` 复用 `docTree`；`buildIndex` 不变 |
| `lib/guides.ts` | 无需改（链已逐级）；`isGuidePath` 加 `_module.md` 仅用于树隐藏 |
| `lib/skills.ts`、`skills/docs-structure.md`（新）、`skills/customize-docs.md` | §7.3/7.4 |
| `pages/docs/guides.ts`、`data/mock.ts`、`data/seedMd.ts`、`pages/docs/data.ts`、`presets/general.ts` | §6.5 |
| `scripts/` | 新增 `docs-tree.mjs`、`nav-doc.mjs`、`module-def.mjs`、`shard.mjs`（照 `workbench-doc.mjs`）；扩 `check-guides.mjs` |
| `i18n/{zh,en}/docs.ts` | 新码的 `docs.err.<CODE>.{msg,expect,fix}`；「全部文件」「导航」文案；`check:i18n` 通过 |

---

## 11. 错误码表

形状统一 `{ code, line, params, expected, fix }`。层：G 全局 / C 核心 / M 目录声明 / P 权限；`W_` 为警告。

| 码 | 层 | 含义 / 典型 fix |
|---|---|---|
| `E_GUIDE_UNREAD` | P | 链上有未读指南（沿用）：先 `doc_read` |
| `E_NAV_TYPE` | C | `system/nav` 的 `type` 不是 `nav` |
| `E_NAV_SECTION_UNKNOWN` | C | `## core`/`## mounted` 之外的二级标题 |
| `E_NAV_ITEM_FORMAT` | C | 行不是 `- 目录名 [{…}]`，或写了多段路径 |
| `E_NAV_DIR_MISSING` | C | 挂载的目录不存在/为空 |
| `E_NAV_DUP` | C | 目录重复挂载 |
| `E_NAV_CORE_REMOVED` / `E_NAV_CORE_PATH` | C | 核心目录缺失或被放进 `mounted` / 试图改核心路径 |
| `E_NAV_SETTING_KEY` / `E_NAV_SETTING_VALUE` | C | 设置键未知 / 值非法（`area`、`order`、`label`） |
| `E_NAV_ICON` / `E_NAV_RESERVED` / `E_NAV_LIMIT` | C | 图标不在白名单 / 保留名或隐藏目录 / 超限 |
| `E_MODULE_FM` | M | `_module.md` frontmatter 缺 `type: module`/`created` 或有未知键 |
| `E_MODULE_SECTION_UNKNOWN` / `E_MODULE_LINE_FORMAT` | M | `## fields`/`## rules` 之外的标题 / 字段、规则行解析失败 |
| `E_FIELD_RESERVED` / `E_FIELD_DUP` / `E_FIELD_TYPE` / `E_FIELD_OPT` | M | 字段名保留 / 重复 / 类型不存在 / 选项非法 |
| `E_MODULE_RULE_REF` / `E_MODULE_LIMIT` | M | 规则引用不存在的字段 / 超限 |
| `E_MODULE_CORE_LOCKED` | M/P | 核心目录的 `_module.md` 试图加校验、改类型、删字段 |
| `E_FIELD_REQUIRED` / `E_FIELD_VALUE` / `E_RULE` | M | 校验档：必填缺失 / 值不符 / 规则触发 |
| `W_FIELD_VALUE` / `W_FIELD_UNKNOWN` | M | 提示档：类型不符 / 未声明的键 |
| `E_SHARD_PATH` / `W_SHARD_PATH` | C/M | 分片路径与日期不符（核心错误、用户目录警告） |
| `E_TREE_DEPTH` / `E_TREE_OWNER_DEPTH` / `E_TREE_PATH_LEN` | G | 路径过深 / 所有者嵌套过深 / 路径过长 |
| `W_TREE_LANDING_DUP` / `W_TREE_WIDE` | G | `x.md` 与 `x/index.md` 并存 / 单目录过宽 |
| `E_MOVE_OWNER_SPLIT` | P | 只移动 `x.md` 或 `x/` |
| `E_MOVE_CORE_LOCKED` / `E_MOVE_EXISTS` / `E_MOVE_CYCLE` | P | 搬出核心位置 / 目标已存在 / 目标在自身子树 |
| `E_MOVE_MANUAL` | P | 用新建 + 删除代替 `doc_move` |
| `E_DOC_EXISTS` | G | 新建路径已存在（分片日记等）：改为追加 |
| `E_STALE_BASE` | P | `base_rev` 与磁盘不一致：重新 `doc_read` |
| `E_FM_MISSING` / `E_FM_REQUIRED` / `E_FM_TYPE` | G | 沿用；§1.4 起对非核心目录的人/外部写入降为警告 |
| `W_FM_MISSING` / `W_ID_DUP` / `W_NAME_CLASH` / `W_CONFLICT_COPY` | G | 核心目录缺 frontmatter / 重复 id / 同名文件与目录 / 同步冲突副本 |

沿用的现有码：`E_FM_UNCLOSED`、`E_DATE_FORMAT`、`E_TASK_FORMAT`、`E_SECTION_MISSING`、`E_MARK_FORMAT`、`E_QUERY_VERB`、`E_FENCE_UNCLOSED`、`E_WB_*`、`E_TODO_*`、`E_EVENT_*`。

---

## 12. 分阶段实施（文件级任务 + 验收）

### P0 · 宽容化与分片助手（无 UI 变化）
- `validate.ts` §1.4；`lib/shard.ts` + `scripts/shard.mjs`。
- **验收**：① demo 全部文档 `validate()` 结果与改前逐条一致（核心目录行为不变）；② 在 `books/x.md` 写无 frontmatter 文本：人→接受，Agent→`E_FM_MISSING`；③ `isoWeek` 对 2026-01-01、2026-12-31、2027-01-03 等边界与已知值一致；④ `tsc -b`、`check:i18n` 通过。

### P1 · 树、所有者、面包屑、全部文件
- `lib/docTree.ts`、`DocNode` 扩字段、`index.tsx`/`parts.tsx` 改造、「全部文件」视图（先用 `documentBodies` 键集作文件集）。
- **验收**：① 路径集合 `{projects/paper-a, projects/paper-a/log, projects/paper-a/decisions}` 产出与现 `mock.ts` 相同的 `children`；② `a/c/x.md` 无 `a/c.md` → 虚拟文件夹；③ `x.md`+`x/index.md` → 所有者优先并警告；④ 排序：`order` → 自然序；⑤ 面包屑逐级可点；⑥ 只存在于 `documentBodies` 的新路径在「全部文件」可见、导航不变。

### P2 · `system/nav`
- `lib/nav.ts`、`validate.ts` 接入、种子 `system/nav` 与 `defaultNavText`、`DocumentHub` 的 `area`、设置 → 导航（只读预览 + 恢复默认 + 「让 Agent 定制」预填 `/docs-structure`）。
- **验收**：① 未列入的新目录不进导航，列入后出现并按 `order`；② 每个 `E_NAV_*` 有反例并命中；③ 删核心目录行 → `E_NAV_CORE_REMOVED`；④ 非法 `nav` → 回退默认并提示，不白屏；⑤ Agent 写 `system/nav` → `needs_review`，批准生效，撤销可还原；⑥ `node scripts/nav-doc.mjs` 全绿。

### P3 · `_module.md` 与 `docs` 查询
- `lib/moduleDef.ts`、`validate.ts` 的 M 层、`doc_schema(dir)`、`QueryBlock` 增 `docs` 动词（`E_QUERY_VERB` 动词表扩展）、新建菜单按 `doc_type`。
- **验收**：① §9.1/§9.2 的 `_module.md` 判定为提示档，加 `values`/`## rules` 后判定为校验档；② 校验档 Agent 写入 → `needs_review`，人工保存 → 影响分析确认；③ 核心目录 `_module.md` 加 `!` → `E_MODULE_CORE_LOCKED`；④ `docs in=books status=reading` 实时列出，改 `status` 即时变化；⑤ 外部（`source=sync`）不合规写入 → 入库为「待修正」而非拒绝。

### P4 · 分片落地与迁移
- `journal/YYYY/MM/…` 全套（§6.5 触点）、`doc_create(type:'daily')` 展开路径、树自动分组、迁移工具（dry-run + 变更集）。
- **验收**：① 迁移后 `[[journal/2026-11-17]]` 仍可点（redirect）且文本已被改写；② `md-roundtrip.mjs`、`check-guides.mjs`、`workbench-doc.mjs` 仍全绿；③ 树里最新年/月默认展开其余折叠；④ 2026-11-20 请求「建今天日记」→ `journal/2026/11/2026-11-20`，已存在则 `E_DOC_EXISTS` 并改追加；⑤ Agent 把日记写到错误月份 → `E_SHARD_PATH`，人/外部 → 警告 + 待修正；⑥ 周复盘 `2026-W47` 落在 `journal/2026/`。

### P5 · 移动/改名与外部文件
- `doc_move`（改写链接、redirect、所有者同行）、`lib/vault.ts` 扫描/watcher/识别/冲突（后端）、`E_MOVE_*`。
- **验收**：① 移动 `projects/paper-a.md` 连同 `paper-a/`，全库链接与 `system/home` 嵌入被改写，撤销全还原；② 只移 `x.md` → `E_MOVE_OWNER_SPLIT`；③ Finder 里改名一个文件（内容不变）→ `doc_id` 不变、旧链接仍解析；改名同时改内容 → 新 id + 合并提示；④ Finder 新建 `books2/a.md` 与无 frontmatter 的 `README.md` → 2 秒内出现在「全部文件」，不进导航；⑤ 外部与平台同时改同一文件 → 磁盘为准 + 冲突卡；⑥ 重建索引后 `doc_id`、反链、待办/事件与重建前一致。

### P6 · 指南与 skill
- 根 `AGENTS.md` 补充（§7.2）、`system/AGENTS.md` 补 `system/nav`、`journal/AGENTS.md`、`docs-structure` skill、`customize-docs` 瘦身、`check-guides.mjs` 扩展、`mockAgentRun` 识别前缀。
- **验收**：① `check-guides.mjs` 全绿；② mock Agent 按 §7.1 演练「建 books → 写文档 → 挂导航（出卡）→ 接首页（出卡）」；③ 未读链写入 `E_GUIDE_UNREAD`；④ Agent 删文档被拒；⑤ 中英指南内容一致。

---

## 13. 真正未决的问题

1. **嵌套 `AGENTS.md` 的外部 CLI 行为**（§4.1）：是否在 vault 根放内容为 `@AGENTS.md` 的 `CLAUDE.md` 兼容 Claude Code，取决于验证结果。
2. **日记「一天」的边界**：用户时区自然日，还是凌晨 N 点前算前一天？默认自然日，是否做成设置项？
3. **`doc_id` 固化时机**：本规格选「首次经平台写入才把 `id:` 写进 frontmatter」；若你希望**永不改用户文件**，则只能靠索引库映射，外部「改名同时改内容」会丢 id。需拍板。
4. **`docs-structure` 与 `customize-docs` 的边界**：「接首页」留在 `customize-docs`（跳转）还是在 `docs-structure` 内一并完成？
5. **结构包升级**与用户改过的预设目录文件的合并策略（三方合并 / 旁路 `.new` / 只提示）。
6. **多中枢/同步盘共用同一 vault**：本规格只处理单中枢单写者。
7. **`redirect` 保留期**（暂定 180 天）与「`doc_id` 永久可解析」之间的取舍。
8. **台账 `ledger`** 的类型、字段与到期提醒（只定了按年分片）；周/月复盘的固定章节。
9. 导航是否允许自定义分组标题/分隔线（目前只有平铺 `order`）。

> 已决、不再问：模块是否目录、新目录默认是否上导航、日期是否进日历、哪些动作要批准、`x.md` 拥有 `x/`、分片结构、不做归档。

---

## 14. 明确未验证清单

- **没有运行任何代码**：`tsc`、`check:i18n`、`md-roundtrip.mjs`、`check-guides.mjs`、`workbench-doc.mjs` 均未跑；示例文档只做手工语法检查，§12 的验收用例才是真正验证。
- **外部 CLI 自动加载嵌套 `AGENTS.md`/`CLAUDE.md`**：未验证。参考仓库 `oar`、`DS-Bot` 里只看到项目级 `AGENTS.md` 的观察与维护流程；`deepseek-harness` 没找到相关内容；`Agents-Anywhere` 没细读。关于 Claude Code / Codex 的行为描述来自记忆，**不能当作已确认事实**。
- **v1.3 方案书**：本次读了 §4 主要内容与 §5 的开头（5.1），§5.3–5.5、§11 没有重读，仅引用其标题与 v0.1 稿里的转述。
- **后端**：`backend/`、`collectors/` 未读；扫描器、watcher、`doc_move`、`doc_id` 映射、redirect、`E_STALE_BASE` 是否已有实现不知道，本规格视为**待建**。「vault 是真实目录、数据库是派生索引」是我对 v1.3 存储模型的**解释/调整**，需与方案作者确认。
- **前端**：`lib/store.tsx` 全文、`widgets/index.tsx`、`ProposalCard`、`mockAgentRun.ts`、`lib/skills.ts`、`presets/general.ts` 细节、`DocumentHub` 全文未读；§6.5 的行号来自 grep/片段，其他 Agent 在改，落地前重新 grep。`validate.ts` 对全体文档做 `KNOWN_TYPES`/`REQUIRED_KEYS` 检查是由 grep 与片段推断，§1.4 可能触及我没看到的调用点。
- `docs` 查询动词、「全部文件」视图、虚拟分组节点是新增设计，未与现有 `QueryBlock`/`Tree` 的实际实现对照；`lucide-react` 图标白名单未核对。
- ISO 周与跨年分片边界只按定义推理，没有测试。
- 性能与数字（watcher 去抖 300 ms、5 分钟对账、redirect 180 天、各限额、深度 8/所有者 4 层）都是**占位建议**，没有数据支持。
