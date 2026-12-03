# AnywhereAI 设备公共技能目录（Shared Markdown Skills）

本目录存放面向所有 Agent（总管 Anywhere、设备内置 DSH Agent、Claude Code、Codex、OpenCode、Cursor 等）的**纯 Markdown 技能文件**，不打包进应用代码。

## 每台设备的公共位置

AnywhereAI 在每台设备启动时自动维护统一的公共技能目录：

- **默认路径**：`~/.anywhereai/skills/`（即 `$AA_HOME/skills/`）
- **环境变量覆盖**：`AA_SKILLS_DIR`
- **服务器默认路径**：`/var/lib/anywhereai-chief/skills/`（随 `$AA_HOME`）

## 目录结构

每个技能只需一个普通 Markdown 文件，支持两种布局：

```text
~/.anywhereai/skills/
├── custom-source/
│   └── SKILL.md          # 推荐：目录 + SKILL.md（兼容所有主流 Agent 规范）
├── scheduled-wake/
│   └── SKILL.md
└── my-team-sop.md        # 也支持直接放单个 .md 文件
```

文件顶部使用标准 YAML frontmatter 声明名称与触发场景即可被自动发现：

```markdown
---
name: my-team-sop
description: 一句话说明这个技能解决什么问题
whenToUse: 什么时候应该按需读取这个技能
---
# 技能正文（标准 Markdown）
```

## 设计原则

1. **纯 Markdown，不进代码打包**：应用启动时只把缺失的默认技能文件非破坏性地复制到 `~/.anywhereai/skills/`；你或 Agent 在本机修改、覆盖或新增的任何 `.md` 技能都会被完整保留，不会被覆盖。
2. **动态发现，按需加载**：运行时扫描 `~/.anywhereai/skills/` 的 frontmatter 生成精简索引，不把全文塞进系统提示词，也不写死在 JS/TS 代码里。
3. **跨 Agent 通用**：同一份 Markdown 技能可供总管 Anywhere、本机 DSH Agent 以及你在该设备上配对的 Claude Code / Codex / 其他 CLI Agent 共同读取使用。
