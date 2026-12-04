# 启动包（Starter packs）

> 状态：前端已实现（`web/src/presets/`、`web/src/lib/presets.ts`）；Agent 工具 `pack_list` / `pack_diff` / `pack_reset` 的契约在本文，中枢侧按此实现。校验：`node scripts/check-presets.mjs`。

## 1. 它是什么

一个启动包 = **首页布局 + 文档体系配置 + 起步目录骨架**。首次使用时按用户是谁选一个包写入；之后用户把首页或指南改乱，可以从包里恢复。

| id | 名称 | 给谁 | 首页重点 | 起步目录 |
|---|---|---|---|---|
| `general` | 通用 / 极简 | 想先用起来的人（默认） | 日程、待办、项目推进、最近文档、需要你 | `knowledge/` `life/` `journal/`（分片） |
| `researcher` | 研究者 | 写论文、做实验 | 日程、待办、项目推进、在读清单、需要你 | `knowledge/` `life/` `journal/` `projects/first-paper`（所有者 + 子文档） |
| `developer` | 开发者 | 写代码、让 Agent 跑任务 | 日程、待办、项目推进、常用命令、最近文档、需要你 | `knowledge/` `life/` `journal/` `projects/first-service`（所有者 + 子文档） |
| `student` | 学生 | 上课、交作业 | 日程（3 天）、作业与待办、项目推进、课表、最近文档、需要你 | `courses/` `life/` `journal/` |

所有 4 套启动包默认自带「生活」类目（`life/`）：含目录规则 `life/AGENTS.md`、总览 `life/overview`（`type: area`）、健康与作息 `life/health`（`type: area`, `zone: personal`）与日常与计划 `life/routines`（`type: note`），并在 `system/nav` 的 `## mounted` 挂载 `- life {label: 生活, label_en: Life, icon: heart, order: 70, area: life}`。

每个包的每段文字都有 zh / en 两份。偏好 `aa.settings.v1` 里的 `pack` 记录当前包 id，`packApplied` 记录「包已写入过一次」（首次引导时写入，之后切换走 设置 → 首页）。旧值 `minimal` 读取时归并为 `general`。

## 2. 备份存哪里（重要）

- **包本身就是备份，是唯一的事实来源**。它随应用打包，是只读常量（`PACKS` 被 `Object.freeze`），**不在用户可写的文档库里**，也不在 `system/` 下留副本。
- 不做「初始化时的用户状态快照」。想回到某个包的状态 = 把包里的文档重新写进文档库。
- 用户改过的东西保留在文档库里（可经文档页「修订」找回）；恢复是新的一次写入，同样产生修订，可撤销。

## 3. 包的格式（`src/presets/<id>.ts`）

纯声明数据，没有行为。类型见 `presets/types.ts`：

| 字段 | 含义 |
|---|---|
| `id` | `PackId`，目录名与文件名一致 |
| `name` `description` `persona` | `{zh, en}`：名称 / 选择器里的一句话 / 适合谁 |
| `home` | `{zh, en}`：`system/home` 的全文（`type: workbench`，必须通过首页校验器，组件 id 只用 `WIDGET_SPECS` 里的） |
| `guides?` | 可选，`{ 'AGENTS.md' \| 'system/AGENTS.md' \| 'calendar/AGENTS.md': {zh, en} }`。缺省用 `pages/docs/guides.ts` 生成的共用指南（它由代码生成并受 `check-guides` 约束）；只有真的需要不同规则时才覆盖 |
| `tree` | 起步骨架的树节点（平铺）：`{path, type, title:{zh,en}, zone?}`；文件夹 `type: 'folder'` |
| `docs` | 起步文档正文 `{路径: {zh, en}}`，含该包自己目录的 `AGENTS.md`（`type: guide`）。`tree` 里每个非文件夹节点都要有正文 |
| `nav?` | 导航配置文档（`system/nav`）的占位；应用目前没有这篇文档，所有包都不设 |

约定：包新增的每个顶层目录都要有 `AGENTS.md`（说明该目录的写作规则，开头让 Agent 先读根 `AGENTS.md`）；起步文档不放真实待办行（`- [ ] …`），免得污染首页待办；`@due` 只在行内代码之外写真实日期。

### 3.0 层级与分片（custom-modules.md §5、§6）

包里的骨架遵守两条结构规则，由 `src/presets/shared.ts` 的两个函数生成，`check-presets.mjs` 断言：

- **日记分片**：每个包都带一篇今天的日记，路径 `journal/YYYY/MM/YYYY-MM-DD`（`journalSeed()` 用 `lib/shard.ts` 的 `journalPathOf`，不手拼；种子日期是应用的演示「今天」`NOW`）。`tree` 里含 `journal`、`journal/YYYY`、`journal/YYYY/MM` 三级文件夹节点。**不会**出现平铺的 `journal/2026-11-18`。导航树另按年/月自动分组（`lib/docTree.ts`），分组节点是虚拟节点，不来自包。
- **项目所有者**：带项目的包（`researcher`、`developer`）用 `projectSeed()` 生成 `projects/<id>.md`（`type: project`）加 `projects/<id>/log`、`projects/<id>/decisions`。所有者 `x.md` 拥有同名目录 `x/`，树里子文档嵌在 `x` 下面；**所有者关系只由路径推导**，包里 `tree` 仍是平铺节点，由 `shapeTree` 嵌套。
- **每个顶层目录的 AGENTS.md**：`journal/AGENTS.md`、`projects/AGENTS.md` 是三份之外的常驻指南（`GUIDE_PATHS`，所有包共用，描述分片/命名/所有者规则），包只为**自己新增**的目录写 `AGENTS.md`（`notes/`、`research/` …）。

### 3.1 包拥有哪些路径

`system/home`、三份常驻指南（根 / `system` / `calendar` 的 `AGENTS.md`）、`docs` 里的起步文档（含目录 `AGENTS.md`）、`nav`（若有）。**只有这些路径会被恢复读写，其余一律是用户的。**

### 3.2 怎么新增一个包

1. 复制一个现有包文件，改 `id`（先在 `types.ts` 的 `PackId` 加上）；写 `name` / `description` / `persona`、`home`、`tree`、`docs`。
2. 在 `presets/index.ts` 的 `PACKS` 里登记。
3. `node scripts/check-presets.mjs`：校验首页（无错误、组件存在、内嵌的 `![[文档#小节]]` 指向包内真实存在的小节）、所有文档通过文档校验器、`tree` 与 `docs` 一致、每个新目录有 `AGENTS.md`、各包首页互不相同。再跑 `npx tsc -p . --noEmit`。
4. 新增了首页组件 / 指南规则时，同步 `system/AGENTS.md`（`check-guides`）。

## 4. 恢复操作（`lib/presets.ts`，纯函数）

```ts
diffAgainstPack(packId, docs, lang)          // → [{path, kind, status: 'same'|'missing'|'modified'}]
resetPlan(packId, scope, docs, lang, opts?)  // → {writes, unchanged, keptStarter}；不写任何东西
applyResetPlan(plan, overrides, putDocumentBody) // → undo | null：一次手势，一个撤销
```

`docs` 是**有效正文**（种子 + 用户覆盖：`{...BODIES[lang], ...documentBodies}`）；`overrides` 只是用户覆盖（`documentBodies`），用来在撤销时恢复到「没有覆盖」。

### 4.1 scope

| scope | 范围 |
|---|---|
| `home` | 只有 `system/home` |
| `guides` | 包里所有 `AGENTS.md`（常驻指南 + 包自己目录的） |
| `missing` | 仅无损补齐当前包缺失的模板目录/文档（如新增的 `life/`），并仅向已有 `system/nav` 追加缺失的 `## mounted` 条目；不覆盖已有首页、指南或用户文档 |
| `all-pack-docs` | 首页 + 指南 + 起步文档（+ `system/nav`） |

### 4.2 能动什么、不能动什么

- 只写包拥有的路径中**缺失**或**与包不同**的；已一致的不写。
- **永远不删除任何文档**；用户自己建的文档不读、不写。
- 缺失的文档一律补回。被改过的首页 / 指南 / nav 会被包里的版本覆盖——所以必须先展示差异并确认（`needsConfirm(plan)`）。
- 被改过的**起步文档**（用户常把真内容写在这里）默认**保留不动**，列在 `keptStarter`；只有显式 `overwriteStarter: true` 才覆盖。
- 恢复不动 todo / event 机器注释：起步文档里没有这些行。
- 撤销：`applyResetPlan` 记下每个写入路径原来的覆盖值，一次撤销全部还原；新建的文档撤销后回到「无覆盖」（目录树节点会留着，正文回到种子或为空）。

## 5. Agent 工具契约

三个工具是上面纯函数的薄封装，由中枢提供；入参 / 返回如下（JSON）。

### `pack_list()`

```json
[{ "id": "researcher", "name": "研究者", "description": "…", "persona": "…", "current": true, "docs": 9 }]
```

### `pack_diff({ pack?: PackId })`

`pack` 缺省 = 当前包。返回 `diffAgainstPack` 的结果；`status` 为 `same` / `missing` / `modified`。只读。

### `pack_reset({ scope, pack?, overwriteStarter?, confirm? })`

- `scope`：`home` | `guides` | `missing` | `all-pack-docs`（必填；没有默认值，Agent 不要默认选 `all-pack-docs`；老库补齐新增类目如 `life/` 请优先用 `missing`）。
- `pack`：缺省 = 当前包；给了别的包 = 切换（只在 `all-pack-docs` 下允许，并同时更新偏好 `pack`）。
- **不带 `confirm`（或 `false`）= 预演**：只返回计划 `{writes:[{path, kind, status, added, removed}], unchanged, keptStarter, needsConfirm}`，不写。
- `confirm: true` = 执行：按计划写入，成功返回 `{written: [...], undoId}`；整次是**一个变更集**，对应一个撤销。
- 错误：`E_PACK_UNKNOWN`（包不存在）、`E_PACK_SCOPE`（scope 非法 / 换包但不是 `all-pack-docs`）、`E_GUIDE_UNREAD`（没读过 `AGENTS.md` 与 `system/AGENTS.md` 就写 `system/` 下的文档）。写入后各文档仍须 `doc_validate` 通过（包数据已由 `check-presets` 保证）。

### 安全规则（Agent 必须遵守）

1. 先 `pack_diff`，再预演，再确认，最后才写；
2. 有 `modified` 的文档，逐个把差异讲给用户，**得到明确同意后**才 `confirm: true`；
3. 用最小 scope；不要因为方便用 `all-pack-docs`；
4. 不带 `overwriteStarter`，除非用户明确要求覆盖他改过的起步文档；
5. 报告：改了哪几篇、前后差异、怎么撤销。

对应的内置 skill：`/restore-pack`（`src/skills/restore-pack.md`，在聊天输入框的 `/` 菜单里）。根 `AGENTS.md` 有一行指向它。

## 6. 界面

- **首次引导第 1 步**：选包（四张卡片，含适合谁、会新增的目录）；完成时写入。**跳过 = 通用**。引导只在尚未写入过包（`packApplied` 为假）时出现选择器。
- **设置 → 首页**：显示当前包；「切换启动包」（先预览写入清单与行数变化，确认后生效，撤销提示条一键还原）；「恢复默认」（首页）；「恢复指南为包默认」；「让 Agent 从备份恢复」（打开总管对话，预填 `/restore-pack …`）。
- 起步文档写入后，文档页需要它们的树节点：`ensurePackNodes`（由 store 在 `withCalendarNodes` 里调用）按需补目录和节点。

## 7. 没做 / 已知限制

- 没有「用户状态快照」，也没有 `system/backup/`；有需要再加，加了也不能取代包作为事实来源。
- 中枢侧的 `pack_*` 工具实现不在前端；前端只提供同一份纯函数。
- 切换包不会删除旧包的起步目录（只补缺失的）。
- 导航配置文档不存在时 `nav` 字段不生效。
