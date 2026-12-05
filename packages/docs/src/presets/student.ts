import { defaultNavText } from '../navDoc.ts'
import { F3, md, type PackDef } from './types.ts'
import { LIFE_NAV_ENTRY, journalSeed, lifeSeed, memorySeed } from './shared.ts'

const jr = journalSeed()
const lf = lifeSeed()
const mem = memorySeed()

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: relaxed', 'accent: warm', 'cards: bordered', 'greeting: true', '---', '',
  '# 首页工作台', '',
  '> 学生包：聚焦今日课程、作业待办、项目推进与课表。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 今天的课和日程', '', F3 + 'widget', 'schedule {days: 3}', F3, '',
  '### 作业与待办', '', F3 + 'widget', 'todos {limit: 5}', F3, '',
  '### 项目推进', '', F3 + 'widget', 'projects {limit: 3}', F3, '',
  '### 课表', '', '![[courses/timetable#课表]]', '',
  '### 最近文档', '', F3 + 'widget', 'recent_docs {limit: 3}', F3, '',
  '## side', '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: relaxed', 'accent: warm', 'cards: bordered', 'greeting: true', '---', '',
  '# Home workbench', '',
  '> Student pack: focus on today’s classes, assignments, active projects, and timetable. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### Classes and events', '', F3 + 'widget', 'schedule {days: 3}', F3, '',
  '### Assignments and to-dos', '', F3 + 'widget', 'todos {limit: 5}', F3, '',
  '### Projects', '', F3 + 'widget', 'projects {limit: 3}', F3, '',
  '### Timetable', '', '![[courses/timetable#Timetable]]', '',
  '### Recent docs', '', F3 + 'widget', 'recent_docs {limit: 3}', F3, '',
  '## side', '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
)

const courseGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# courses/AGENTS.md · 课程规则', '',
  '> 先读根 `AGENTS.md`。每门课的笔记放在 `courses/notes/` 下（建议带 `summary` 与 `## 核心结论 / ## 易错点与总结 / ## 关联`），作业总表放在 `courses/assignments`，作业详情文档放在 `courses/tasks/`。', '',
  '- 作业截止日一定要用 `@due` 标记写成真实日期（括号内 YYYY-MM-DD）；不确定就问用户，不要猜。',
  '- 课表保留 `## 课表` 标题（首页嵌入依赖它），只改用户明确说了的课；不要删旧学期的内容。',
  '- 帮忙写作业时只做讲解、检查和整理，不替用户代写要提交的内容。')
const courseGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# courses/AGENTS.md · Course rules', '',
  '> Read the root `AGENTS.md` first. Put per-course notes under `courses/notes/` (prefer `summary` + `## Key takeaway / ## Pitfalls & review / ## Links`), track assignments in `courses/assignments`, and put detailed assignment specs in `courses/tasks/`.', '',
  '- Write every assignment deadline in an `@due` tag as a real date (YYYY-MM-DD in the parentheses); ask when unsure, never guess.',
  '- Keep the `## Timetable` heading (home embed depends on it); change only the classes the user named; never delete earlier terms.',
  '- When helping with homework explain, check and organise; do not write the work the user must hand in.')
const ttZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 本学期周课表，首页直接嵌入「课表」小节。', '---', '# 课表', '',
  '## 课表', '> 按 `- 周一 08:00 课程名 @ 教室` 的格式添加本学期课程，一行一节课。')
const ttEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Weekly class schedule; the Timetable section is embedded on Home.', '---', '# Timetable', '',
  '## Timetable', '> Add classes one per line using the format `- Mon 08:00 Course name @ room`.')
const asZh = md('---', 'type: tasks', 'created: 2026-11-18', 'summary: 课程作业与考试复习待办清单。', '---', '# 作业', '',
  '## 待办', '> 在这里按 `- [ ] 内容` 添加真实作业，截止日用 `@due(YYYY-MM-DD)` 标记。', '',
  '## 等待与搁置', '> 尚未发布题目或后续学期的作业与考试提醒可放在这里。')
const asEn = md('---', 'type: tasks', 'created: 2026-11-18', 'summary: Course assignments and exam prep checklist.', '---', '# Assignments', '',
  '## Tasks', '> Add real assignments here as `- [ ] text`, with the deadline in `@due(YYYY-MM-DD)`.', '',
  '## Waiting / upcoming', '> Keep upcoming exams or unreleased assignments here.')

export const student: PackDef = {
  id: 'student',
  name: { zh: '学生', en: 'Student' },
  description: { zh: '课表、作业、笔记；首页突出本周截止。', en: 'Timetable, assignments, notes; home highlights this week’s deadlines.' },
  persona: { zh: '在校学生：上课、交作业、准备考试。', en: 'Students in school: classes, homework, exams.' },
  nav: {
    zh: defaultNavText('zh', [LIFE_NAV_ENTRY, { dir: 'courses', label: '课程', label_en: 'Courses', icon: 'graduation-cap', order: 110, area: 'knowledge' }]),
    en: defaultNavText('en', [LIFE_NAV_ENTRY, { dir: 'courses', label: '课程', label_en: 'Courses', icon: 'graduation-cap', order: 110, area: 'knowledge' }]),
  },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
    { path: 'courses', type: 'folder', title: { zh: '课程', en: 'Courses' } },
    { path: 'courses/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'courses/timetable', type: 'note', title: { zh: '课表', en: 'Timetable' } },
    { path: 'courses/assignments', type: 'tasks', title: { zh: '作业', en: 'Assignments' } },
    { path: 'courses/notes', type: 'folder', title: { zh: '课程笔记', en: 'Course Notes' } },
    { path: 'courses/tasks', type: 'folder', title: { zh: '作业详情', en: 'Assignment Details' } },
    { path: 'projects', type: 'folder', title: { zh: '项目', en: 'Projects' } },
    ...lf.tree,
    ...jr.tree,
  ],
  docs: {
    ...mem.docs,
    'courses/AGENTS.md': { zh: courseGuideZh, en: courseGuideEn },
    'courses/timetable': { zh: ttZh, en: ttEn }, 'courses/assignments': { zh: asZh, en: asEn },
    ...lf.docs,
    ...jr.docs,
  },
}
