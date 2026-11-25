import { defaultNavText } from '../lib/navDoc'
import { F3, md, type PackDef } from './types'
import { journalSeed } from './shared'

const jr = journalSeed()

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
  '> 先读根 `AGENTS.md`。这里放不属于任何项目的零散笔记。', '',
  '- 一篇笔记一个主题，文件名用短标题。', '- 每篇带 `type: note` 与 `created`。', '- 想让笔记出现在首页，另外在 `system/home` 加一张嵌入卡片（需用户同意）。')
const notesGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# notes/AGENTS.md · Notes rules', '',
  '> Read the root `AGENTS.md` first. Loose notes that belong to no project live here.', '',
  '- One topic per note; short titles.', '- Every note has `type: note` and `created`.', '- To show a note on the home page add an embed card to `system/home` separately (ask the user first).')
const welcomeZh = md('---', 'type: note', 'created: 2026-11-18', '---', '# 从这里开始', '',
  '这是通用包带来的第一篇笔记，可以随意改或删。', '', '- 零散想法先丢进收件箱，之后再整理。', '- 项目放进 `projects/`，日记放进 `journal/`。')
const welcomeEn = md('---', 'type: note', 'created: 2026-11-18', '---', '# Start here', '',
  'The first note from the General pack. Edit or delete it freely.', '', '- Drop loose ideas into the inbox and sort them later.', '- Projects go in `projects/`, daily notes in `journal/`.')

export const general: PackDef = {
  id: 'general',
  name: { zh: '通用 / 极简', en: 'General / minimal' },
  description: { zh: '收件箱、项目、日记、笔记；首页只有五张卡片。', en: 'Inbox, projects, journal, notes; five cards on home.' },
  persona: { zh: '不确定怎么分类、想先用起来再说的人。目录少，随用随建。', en: 'For anyone who wants to start now and organise later. Few folders, add more as needed.' },
  // `system/nav`: this pack mounts its starter directories in the navigation (a directory not listed there stays out of it)
  nav: { zh: defaultNavText('zh', [{ dir: 'notes', label: '笔记', label_en: 'Notes', icon: 'notebook', order: 110, area: 'knowledge' }]), en: defaultNavText('en', [{ dir: 'notes', label: '笔记', label_en: 'Notes', icon: 'notebook', order: 110, area: 'knowledge' }]) },
  home: { zh: homeZh, en: homeEn },
  tree: [
    { path: 'notes', type: 'folder', title: { zh: '笔记', en: 'Notes' } },
    { path: 'notes/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'notes/start', type: 'note', title: { zh: '从这里开始', en: 'Start here' } },
    ...jr.tree,
  ],
  docs: { 'notes/AGENTS.md': { zh: notesGuideZh, en: notesGuideEn }, 'notes/start': { zh: welcomeZh, en: welcomeEn }, ...jr.docs },
}
