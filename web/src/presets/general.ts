import { defaultNavText } from '../lib/navDoc'
import { F3, md, type PackDef } from './types'
import { journalSeed, memorySeed } from './shared'

const jr = journalSeed()
const mem = memorySeed()

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: default', 'cards: bordered', 'greeting: true', '---', '',
  '# 首页工作台', '',
  '> 通用包：只放最常用的几张卡片，其余随用随加。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 今日日程', '', F3 + 'widget', 'schedule', F3, '',
  '### 待办', '', F3 + 'widget', 'todos {limit: 7}', F3, '',
  '### 最近文档', '', F3 + 'widget', 'recent_docs {limit: 4}', F3, '',
  '## side', '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
  '### 快速记录', '', F3 + 'widget', 'capture', F3, '',
  '### 日历', '', F3 + 'widget', 'calendar', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: default', 'cards: bordered', 'greeting: true', '---', '',
  '# Home workbench', '',
  '> General pack: only the few cards most people use; add the rest when you need them. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### Today’s schedule', '', F3 + 'widget', 'schedule', F3, '',
  '### To-dos', '', F3 + 'widget', 'todos {limit: 7}', F3, '',
  '### Recent docs', '', F3 + 'widget', 'recent_docs {limit: 4}', F3, '',
  '## side', '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
  '### Quick capture', '', F3 + 'widget', 'capture', F3, '',
  '### Calendar', '', F3 + 'widget', 'calendar', F3, '',
)

const notesGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# notes/AGENTS.md · 笔记规则', '',
  '> 先读根 `AGENTS.md`。这里放不属于任何项目的零散笔记与思考。', '',
  '- 一篇笔记一个主题，文件名用短标题；frontmatter 必须带 `type: note`、`created`，建议带一句 `summary`。',
  '- 采用倒金字塔结构：`## 核心结论`（1–3 句）→ `## 展开` → `## 关联`（显式双链 `[[...]]`），方便日后 5 秒回忆要点。',
  '- 想让笔记出现在首页，另外在 `system/home` 加一张嵌入卡片（需用户同意）。')
const notesGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# notes/AGENTS.md · Notes rules', '',
  '> Read the root `AGENTS.md` first. Loose notes and ideas that belong to no project live here.', '',
  '- One topic per note; short titles; frontmatter requires `type: note` and `created`, with an optional one-line `summary`.',
  '- Use an inverted-pyramid structure: `## Key takeaway` (1–3 sentences) → `## Details` → `## Links` (`[[...]]`), so the essence is clear in 5 seconds.',
  '- To show a note on the home page add an embed card to `system/home` separately (ask the user first).')
const welcomeZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 通用包入门指南：零散想法、项目、日记与个人记忆地图的分工。', '---', '# 从这里开始', '',
  '## 核心结论',
  '这是通用包带来的第一篇笔记，可以随意修改或删除：把想法按主题放进对应目录，Agent 会通过 [[memory|记忆与文档地图]] 持续记住你的上下文。', '',
  '## 展开',
  '- 零散想法先丢进收件箱或 `notes/`，不必急着分类。',
  '- 需要多步推进的事放进 `projects/`，按日流水放进 `journal/`。',
  '- 长期背景、称呼偏好和文档库全景统一放在 [[memory|memory.md]]。', '',
  '## 关联',
  '- [[memory|记忆与文档地图]]',
  '- [[journal/2026/11/2026-11-18|今日日记]]')
const welcomeEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Quick orientation for the General pack: notes, projects, journal, and memory atlas.', '---', '# Start here', '',
  '## Key takeaway',
  'The first note from the General pack (edit or delete freely): keep topics in simple folders and let [[memory|Memory & vault atlas]] give your agent durable context.', '',
  '## Details',
  '- Drop loose ideas into the inbox or `notes/` without over-organizing.',
  '- Multi-step work goes in `projects/`; daily notes go in `journal/`.',
  '- Stable profile, preferences, and the live vault map live in [[memory|memory.md]].', '',
  '## Links',
  '- [[memory|Memory & vault atlas]]',
  '- [[journal/2026/11/2026-11-18|Today’s journal]]')

export const general: PackDef = {
  id: 'general',
  name: { zh: '通用 / 极简', en: 'General / minimal' },
  description: { zh: '收件箱、项目、日记、笔记与记忆地图；首页只有五张卡片。', en: 'Inbox, projects, journal, notes and memory atlas; five cards on home.' },
  persona: { zh: '不确定怎么分类、想先用起来再说的人。目录少，随用随建。', en: 'For anyone who wants to start now and organise later. Few folders, add more as needed.' },
  // `system/nav`: this pack mounts its starter directories in the navigation (a directory not listed there stays out of it)
  nav: { zh: defaultNavText('zh', [{ dir: 'notes', label: '笔记', label_en: 'Notes', icon: 'notebook', order: 110, area: 'knowledge' }]), en: defaultNavText('en', [{ dir: 'notes', label: '笔记', label_en: 'Notes', icon: 'notebook', order: 110, area: 'knowledge' }]) },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
    { path: 'notes', type: 'folder', title: { zh: '笔记', en: 'Notes' } },
    { path: 'notes/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'notes/start', type: 'note', title: { zh: '从这里开始', en: 'Start here' } },
    ...jr.tree,
  ],
  docs: { ...mem.docs, 'notes/AGENTS.md': { zh: notesGuideZh, en: notesGuideEn }, 'notes/start': { zh: welcomeZh, en: welcomeEn }, ...jr.docs },
}
