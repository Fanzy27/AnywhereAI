---
id: docs-structure
label_zh: 调整文档结构
label_en: Restructure docs
when_zh: 要新建目录、嵌套子文档、移动或改名文档、按日期分片、挂到导航时
when_en: Use to create a directory, nest sub-documents, move or rename documents, shard by date, or mount a directory in navigation
guides: AGENTS.md
tools: doc_read, doc_write, doc_validate, doc_create, doc_move, doc_search
---
<!-- lang:zh -->
# 技能：docs-structure（调整文档结构）

## 什么时候用
- 新建一个目录（读书、健身…），或给某篇文档加所有者子目录（`x.md` + `x/`）。
- 移动或改名文档；按日期分片（`journal/YYYY/MM/…`，或 `_module.md` 里的 `shard`）。
- 把新目录挂到左侧导航（`system/nav`）。
- 不用它：只改首页布局或把目录接到首页 → `/customize-docs`；只写内容 → 直接 `doc_create`。

## 步骤
1. 读规则链：根 `AGENTS.md`（含「改文档系统的规则」）与目标目录链上每级 `AGENTS.md`。没读完不要写。
2. 盘点现状：`doc_search` 看目录是否已存在、有无同类目录；`doc_read system/nav` 看是否已挂载。
3. 分类：新目录 / 嵌套（所有者目录）/ 分片 / 移动或改名 / 挂导航。放哪见根 `AGENTS.md` 的「放哪」表。
4. 计划：两三句话告诉用户要建、移、改哪些路径，是否会触发批准（`system/nav`、校验规则的 `_module.md` 要确认）。
5. 执行：建文档用 `doc_create`（日记与分片文档不手拼路径）；移动或改名只用 `doc_move`，所有者 `x.md` 与 `x/` 一起搬；绝不「新建 + 删除」，绝不删文档。
6. 按需做可选步骤：`<dir>/AGENTS.md`、`<dir>/_module.md`；用户要求时才改 `system/nav`（挂载）；接首页交给 `/customize-docs`。
7. 校验：对每个改动的文档 `doc_validate`，按 `fix` 一次改对；同一变更集连拒 3 次就停手并告诉用户。
8. 汇报：改了哪些路径、前后差异、怎么撤销（文档页「修订」一键撤销变更集；移动 = 反向 `doc_move`）。

## 分支手册
- 新目录：`doc_create` 第一篇文档 → 可选 `AGENTS.md`（≤ 60 行）→ 可选 `_module.md`。不会自动出现在导航和首页。
- 嵌套：给 `x.md` 建 `x/`，细化文档放进去；最多两层所有者。
- 分片：核心 `journal/` 由代码强制；用户目录在 `_module.md` 写 `shard: YYYY` 或 `YYYY/MM`，文件名以日期开头。
- 移动或改名：`doc_move`；若涉及 `system/nav` 里已挂载的目录，同一变更集一并确认。
- 挂导航：在 `system/nav` 的 `## mounted` 加 `- 目录名 {label: …, label_en: …, icon: …, order: …, area: …}`，需用户确认；格式见 `system/AGENTS.md`。

## 错误码速查
- `E_GUIDE_UNREAD`：先 `doc_read` 报错里列出的 AGENTS.md。
- `E_NAV_DIR_MISSING`：先建目录并放一篇文档，或改正名字。
- `E_NAV_DUP` / `E_NAV_ITEM_FORMAT`：一个目录一行，只写顶级目录名。
- `E_SHARD_PATH`：日期与路径不符；改用 `doc_create` 生成路径。
- `E_DOC_EXISTS`：已存在，改为追加。
- `E_MOVE_OWNER_SPLIT`：`x.md` 与 `x/` 要一起搬。

## 检查清单
- 已读完根 AGENTS.md 与目录链上所有 AGENTS.md。
- 没有用「新建 + 删除」搬文档，没有删除文档。
- 分片路径由工具生成，没有手拼。
- 新目录没有被自动挂进导航或首页；挂载是用户要求后单独做的一步。
- 对 `system/*` 的改动都经过用户确认。
- `doc_validate` 全部通过。
- 汇报里包含差异与撤销方法。

<!-- lang:en -->
# Skill: docs-structure (restructure docs)

## When to use
- Creating a directory (books, fitness…), or giving a document an owner directory (`x.md` + `x/`).
- Moving or renaming documents; sharding by date (`journal/YYYY/MM/…`, or `shard` in `_module.md`).
- Mounting a new directory in the left navigation (`system/nav`).
- Not for: only changing the home layout or wiring a directory into home → `/customize-docs`; only writing content → just `doc_create`.

## Steps
1. Read the guide chain: root `AGENTS.md` (incl. “Rules for changing the document system”) and every `AGENTS.md` on the target path. Do not write before that.
2. Survey: `doc_search` for an existing or similar directory; `doc_read system/nav` to see whether it is mounted.
3. Classify: new directory / nesting (owner directory) / sharding / move or rename / mount in navigation. Where things go: the “Where things go” table in root `AGENTS.md`.
4. Plan: two or three sentences on which paths you will create, move or edit, and whether approval is triggered (`system/nav` and a `_module.md` with validating rules need confirmation).
5. Execute: `doc_create` for documents (never hand-build journal or sharded paths); move or rename only with `doc_move`, owner `x.md` and `x/` together; never “create + delete”, never delete documents.
6. Optional steps as needed: `<dir>/AGENTS.md`, `<dir>/_module.md`; edit `system/nav` (mount) only when the user asks; wiring into home goes to `/customize-docs`.
7. Validate: `doc_validate` every changed document and apply the `fix` in one go; stop and tell the user after 3 rejections on the same change set.
8. Report: which paths changed, before / after, how to undo (“Revisions” undoes the change set in one click; a move = a reverse `doc_move`).

## Playbook
- New directory: `doc_create` the first document → optional `AGENTS.md` (≤ 60 lines) → optional `_module.md`. It does not appear in navigation or home by itself.
- Nesting: create `x/` for `x.md` and put the detail documents in it; at most two owner levels.
- Sharding: core `journal/` is enforced by code; a user directory declares `shard: YYYY` or `YYYY/MM` in `_module.md` and starts file names with the date.
- Move or rename: `doc_move`; if it touches a directory already mounted in `system/nav`, confirm that in the same change set.
- Mount in navigation: add `- dir {label: …, label_en: …, icon: …, order: …, area: …}` under `## mounted` in `system/nav` with the user’s confirmation; format in `system/AGENTS.md`.

## Error quick reference
- `E_GUIDE_UNREAD`: `doc_read` the AGENTS.md files named in the error first.
- `E_NAV_DIR_MISSING`: create the directory with a document first, or fix the name.
- `E_NAV_DUP` / `E_NAV_ITEM_FORMAT`: one line per directory, top-level name only.
- `E_SHARD_PATH`: date does not match the path; let `doc_create` build the path.
- `E_DOC_EXISTS`: it exists, append instead.
- `E_MOVE_OWNER_SPLIT`: move `x.md` and `x/` together.

## Checklist
- Read the root AGENTS.md and every AGENTS.md on the directory chain.
- Did not move documents by “create + delete”; deleted nothing.
- Sharded paths were produced by the tool, not hand-built.
- A new directory was not mounted in navigation or home automatically; mounting is a separate step done on request.
- Every change under `system/*` was confirmed by the user.
- `doc_validate` passes everywhere.
- The report contains the diff and how to undo.
