---
id: restore-pack
label_zh: 从启动包恢复首页与指南
label_en: Restore home & guides from the starter pack
when_zh: 首页或 AGENTS.md 被改乱、想回到启动包的默认，或想换一个启动包时
when_en: Use when the home page or AGENTS.md files got messed up, to go back to the starter pack defaults, or to switch packs
guides: AGENTS.md, system/AGENTS.md
tools: pack, read
---
<!-- lang:zh -->
# 技能：restore-pack（从启动包恢复）

启动包是随应用发布的只读备份（首页 + 指南 + 起步目录）。恢复只会重写「包自己的文档」，**不会删除、也不会碰用户自己建的文档**。

## 什么时候用
- 首页坏了、布局乱了，想回到包的默认首页（范围 `home`）。
- 根 / `system/` / `calendar/` 的 `AGENTS.md` 被改坏（范围 `guides`）。
- 想整体回到包的状态，或换一个包（范围 `all-pack-docs`）。

## 步骤
1. 读规则链：用原生 `read` 完整读根 `AGENTS.md` 与 `system/AGENTS.md`。改 `system/` 下的文档属于需要确认的改动。
2. 看现状：调用 `pack(action="list")` 看有哪些包和当前包；调用 `pack(action="diff")` 看当前包的哪些文档「缺失 / 被改过」。把结果简短告诉用户。
3. 选范围：用户只说「首页坏了」就用 `home`；只说指南用 `guides`；不确定先问。不要默认用 `all-pack-docs`。
4. 预演：调用 `pack(action="reset", scope=...)` 不带 `confirm` 只返回计划（要写的路径、新增 / 删除行数、哪些会覆盖已有内容）。把差异讲给用户，被改过的文档要逐个说明。
5. 等用户确认后再调用 `pack(action="reset", scope=..., confirm=true)`。起步文档（`kind: starter`）被用户改过时默认保留，只有用户明确要求才加 `overwrite_starter: true`。
6. 核对并汇报：写入会自动通过平台校验；汇报改了哪几篇、前后差异，以及怎么撤销（整次恢复是一个修订，设置 → 首页 里的提示条可撤销；也可在文档页「修订」恢复上一版）。

## 检查清单
- 先 `pack(action="diff")`，再预演，再确认，最后才写。
- 范围是用户要的最小范围，没有顺手用 `all-pack-docs`。
- 只写了包自己的路径；没有删除任何文档，没有碰用户文档。
- 被改过的文档在确认前已展示差异。
- 平台自动校验全部通过。
- 汇报里包含差异与撤销方法。

<!-- lang:en -->
# Skill: restore-pack (restore from the starter pack)

A starter pack is a read-only backup shipped with the app (home page + guides + starter folders). Restoring rewrites only the pack’s own documents: it **never deletes anything and never touches documents the user created**.

## When to use
- The home page is broken or messy and should go back to the pack default (scope `home`).
- The root / `system/` / `calendar/` `AGENTS.md` got damaged (scope `guides`).
- Go back to the pack as a whole, or switch pack (scope `all-pack-docs`).

## Steps
1. Read the guide chain: use native `read` to read root `AGENTS.md` and `system/AGENTS.md` completely. Changing documents under `system/` needs the user’s OK.
2. Look first: call `pack(action="list")` for the packs and the current one; call `pack(action="diff")` for which documents of the current pack are missing or modified. Tell the user briefly.
3. Pick the scope: “home is broken” means `home`; “guides” means `guides`; ask if unsure. Do not default to `all-pack-docs`.
4. Dry run: call `pack(action="reset", scope=...)` without `confirm` to return the plan only (paths to write, lines added / removed, which would overwrite existing content). Explain the diff, each modified document by name.
5. After the user confirms call `pack(action="reset", scope=..., confirm=true)`. Starter documents (`kind: starter`) the user changed are kept by default; add `overwrite_starter: true` only when the user explicitly asks.
6. Verify and report: writes are validated automatically by the platform; report which changed, before / after, and how to undo (the whole restore is one revision: the toast in Settings → Home undoes it; or restore the previous revision in the Docs page).

## Checklist
- `pack(action="diff")`, then dry run, then confirmation, then write — in that order.
- The scope is the smallest the user asked for; `all-pack-docs` was not used out of convenience.
- Only pack-owned paths were written; nothing was deleted; no user document was touched.
- Modified documents were shown as a diff before confirmation.
- Automatic validation passes everywhere.
- The report contains the diff and how to undo.
