---
id: customize-docs
label_zh: 定制文档与首页
label_en: Customize docs & home
when_zh: 要改首页布局、或把某个目录接到首页（query 卡片、嵌入）时
when_en: Use to change the home page layout or wire a directory into the home page (query card, embed)
guides: AGENTS.md, system/AGENTS.md
tools: doc_read, doc_write, doc_validate
---
<!-- lang:zh -->
# 技能：customize-docs（定制文档与首页）

## 什么时候用
- 改首页：增删卡片、调整组件设置、换样式（目标文档 `system/home`）。
- 不用它：新建目录、嵌套、分片、移动改名、挂导航 → `/docs-structure`。
- 把某个目录接到首页：在 `system/home` 里加一张 `query` 卡片或 `![[文档#小节]]` 嵌入（可选的、单独的一步）。

## 步骤
1. 读规则链：先读根 `AGENTS.md`，再读目标文档所在每一级目录的 `AGENTS.md`（改首页就是 `AGENTS.md` + `system/AGENTS.md`）。没读完不要写。
2. 计划：用两三句话告诉用户你打算改什么、涉及哪些文档；改 `system/` 下的文档或有破坏性改动时，先等用户确认。
3. 编辑文档：用 `doc_read` 读最新内容，再用 `doc_write` 只改必要的部分；保留看不懂的内容。新目录只建文件夹和文档，不要顺手改首页。
4. 校验：对每个改过的文档调用 `doc_validate`；有错误就照 `fix` 改了再校验，直到没有错误。
5. 汇报：说清改了哪些文档、前后差异，以及怎么撤销（文档页「修订」恢复上一版；首页可在 设置 → 首页 恢复默认）。

## 检查清单
- 已读完根 AGENTS.md 与目标目录链上的所有 AGENTS.md。
- 只用 `system/AGENTS.md` 列出的组件 id 和设置；没有自造组件。
- 首页文档里没有 HTML、没有脚本；卡片数与长度在上限内。
- 新目录没有被自动接入首页；接入是用户要求后单独做的一步。
- 新目录也没有被自动挂进导航（那是 `/docs-structure` 的 `system/nav` 步骤）。
- `doc_validate` 全部通过。
- 汇报里包含差异与撤销方法。

<!-- lang:en -->
# Skill: customize-docs (customize docs & home)

## When to use
- Changing the home page: add or remove cards, tune widget settings, switch the style (target document `system/home`).
- Not for: creating directories, nesting, sharding, moving / renaming, mounting in navigation → `/docs-structure`.
- Wiring a directory into the home page: add a `query` card or a `![[doc#Section]]` embed to `system/home` (an optional, separate step).

## Steps
1. Read the guide chain: root `AGENTS.md`, then the `AGENTS.md` of every directory on the target document’s path (for the home page: `AGENTS.md` + `system/AGENTS.md`). Do not write before you have read them all.
2. Plan: tell the user in two or three sentences what you will change and which documents are involved; for documents under `system/` or destructive changes wait for their OK first.
3. Edit the documents: `doc_read` the latest text, then `doc_write` only what must change; keep what you do not understand. Directory structure belongs to `/docs-structure`; do not create directories or mount navigation along the way.
4. Validate: run `doc_validate` on every changed document; if it reports errors apply the `fix` and validate again until clean.
5. Report: which documents changed, before / after, and how to undo (restore the previous revision in the Docs page; for home use Settings → Home → Restore default).

## Checklist
- Read the root AGENTS.md and every AGENTS.md on the target directory chain.
- Used only the widget ids and settings listed in `system/AGENTS.md`; invented no widgets.
- No HTML or scripts in the home document; card count and lengths within limits.
- A new directory was not wired into home automatically; wiring is a separate step done on request.
- A new directory was not mounted into navigation automatically either (that is the `system/nav` step of `/docs-structure`).
- `doc_validate` passes everywhere.
- The report contains the diff and how to undo.
