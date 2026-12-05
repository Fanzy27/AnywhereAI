import { defaultNavText } from '../navDoc.ts'
import { F3, md, type PackDef } from './types.ts'
import { LIFE_NAV_ENTRY, journalSeed, lifeSeed, memorySeed } from './shared.ts'

const jr = journalSeed()
const lf = lifeSeed()
const mem = memorySeed()

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: default', 'cards: bordered', 'greeting: true', '---', '',
  '# 首页工作台', '',
  '> 通用包：聚焦今日日程、待办、项目推进与最近文档，其余随用随加。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 今日日程', '', F3 + 'widget', 'schedule', F3, '',
  '### 待办', '', F3 + 'widget', 'todos {limit: 5}', F3, '',
  '### 项目推进', '', F3 + 'widget', 'projects {limit: 3}', F3, '',
  '### 最近文档', '', F3 + 'widget', 'recent_docs {limit: 3}', F3, '',
  '## side', '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: default', 'cards: bordered', 'greeting: true', '---', '',
  '# Home workbench', '',
  '> General pack: focus on today’s schedule, to-dos, active projects, and recent docs; add the rest when you need them. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### Today’s schedule', '', F3 + 'widget', 'schedule', F3, '',
  '### To-dos', '', F3 + 'widget', 'todos {limit: 5}', F3, '',
  '### Projects', '', F3 + 'widget', 'projects {limit: 3}', F3, '',
  '### Recent docs', '', F3 + 'widget', 'recent_docs {limit: 3}', F3, '',
  '## side', '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
)

const knowledgeGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# knowledge/AGENTS.md · 知识库规则', '',
  '> 先读根 `AGENTS.md`。这里放跨项目复用的通用笔记（`knowledge/notes/`）、参考资料（`knowledge/references/`）与长期思考。', '',
  '- 一篇笔记一个主题，文件名用短标题；frontmatter 必须带 `type: note`（或 `paper`）、`created`，建议带一句 `summary`。',
  '- 采用倒金字塔结构：`## 核心结论`（1–3 句）→ `## 展开` → `## 关联`（显式双链 `[[...]]`），方便日后 5 秒回忆要点。',
  '- 想让笔记出现在首页，另外在 `system/home` 加一张嵌入卡片（需用户同意）。')
const knowledgeGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# knowledge/AGENTS.md · Knowledge rules', '',
  '> Read the root `AGENTS.md` first. Cross-project notes (`knowledge/notes/`), references (`knowledge/references/`), and durable ideas live here.', '',
  '- One topic per note; short titles; frontmatter requires `type: note` (or `paper`) and `created`, with an optional one-line `summary`.',
  '- Use an inverted-pyramid structure: `## Key takeaway` (1–3 sentences) → `## Details` → `## Links` (`[[...]]`), so the essence is clear in 5 seconds.',
  '- To show a note on the home page add an embed card to `system/home` separately (ask the user first).')
const welcomeZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 通用包入门指南：知识库、项目、日记与个人记忆地图的分工。', '---', '# 从这里开始', '',
  '## 核心结论',
  '这是通用包带来的第一篇笔记，可以随意修改或删除：把想法按主题放进对应目录，Agent 会通过 [[memory|记忆与文档地图]] 持续记住你的上下文。', '',
  '## 展开',
  '- 零散想法放 `inbox/`（待办详情自动归入 `inbox/task-details/`），跨项目笔记放 `knowledge/notes/` 与 `knowledge/references/`。',
  '- 需要多步推进的事放进 `projects/<项目>/`（含 `index` 主文档、`docs/`、`tasks/`、`log`、`decisions`），按日流水放进 `journal/`。',
  '- 长期背景、称呼偏好和文档库全景统一放在 [[memory|memory.md]]。', '',
  '## 关联',
  '- [[memory|记忆与文档地图]]',
  '- [[journal/2026/11/2026-11-18|今日日记]]')
const welcomeEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Quick orientation for the General pack: knowledge, projects, journal, and memory atlas.', '---', '# Start here', '',
  '## Key takeaway',
  'The first note from the General pack (edit or delete freely): keep topics in simple folders and let [[memory|Memory & vault atlas]] give your agent durable context.', '',
  '## Details',
  '- Drop loose ideas into `inbox/` (todo detail docs go in `inbox/task-details/`) and reusable notes into `knowledge/notes/` or `knowledge/references/`.',
  '- Multi-step work lives in `projects/<project>/` (`index`, `docs/`, `tasks/`, `log`, `decisions`); daily notes live in `journal/`.',
  '- Stable profile, preferences, and the live vault map live in [[memory|memory.md]].', '',
  '## Links',
  '- [[memory|Memory & vault atlas]]',
  '- [[journal/2026/11/2026-11-18|Today’s journal]]')

export const general: PackDef = {
  id: 'general',
  name: { zh: '通用 / 极简', en: 'General / minimal' },
  description: { zh: '收件箱、项目、知识库、生活、日记与记忆地图；首页精简聚焦今日日程与待办。', en: 'Inbox, projects, knowledge, life, journal and memory atlas; calm home focused on schedule and to-dos.' },
  persona: { zh: '不确定怎么分类、想先用起来再说的人。目录少，随用随建。', en: 'For anyone who wants to start now and organise later. Few folders, add more as needed.' },
  nav: {
    zh: defaultNavText('zh', [{ dir: 'knowledge', label: '知识库', label_en: 'Knowledge', icon: 'book-open', order: 50, area: 'knowledge' }, LIFE_NAV_ENTRY]),
    en: defaultNavText('en', [{ dir: 'knowledge', label: '知识库', label_en: 'Knowledge', icon: 'book-open', order: 50, area: 'knowledge' }, LIFE_NAV_ENTRY]),
  },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
    { path: 'knowledge', type: 'folder', title: { zh: '知识库', en: 'Knowledge' } },
    { path: 'knowledge/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'knowledge/start', type: 'note', title: { zh: '从这里开始', en: 'Start here' } },
    { path: 'knowledge/notes', type: 'folder', title: { zh: '笔记', en: 'Notes' } },
    { path: 'knowledge/references', type: 'folder', title: { zh: '参考资料', en: 'References' } },
    { path: 'projects', type: 'folder', title: { zh: '项目', en: 'Projects' } },
    ...lf.tree,
    ...jr.tree,
  ],
  docs: { ...mem.docs, 'knowledge/AGENTS.md': { zh: knowledgeGuideZh, en: knowledgeGuideEn }, 'knowledge/start': { zh: welcomeZh, en: welcomeEn }, ...lf.docs, ...jr.docs },
}
