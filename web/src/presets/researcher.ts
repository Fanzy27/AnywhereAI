import { defaultNavText } from '../lib/navDoc'
import { F3, md, type PackDef } from './types'
import { journalSeed, projectSeed } from './shared'

const jr = journalSeed()
const pj = projectSeed('first-paper', { zh: '我的第一篇论文', en: 'My first paper' }, { zh: '写清这篇论文要回答的问题和截止日期。', en: 'State the question this paper answers and its deadline.' })

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: cool', 'cards: bordered', 'greeting: true', '---', '',
  '# 首页工作台', '',
  '> 研究者包：日程、论文与实验待办、在读清单。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 今日日程', '', F3 + 'widget', 'schedule {days: 2}', F3, '',
  '### 待办', '', F3 + 'widget', 'todos {limit: 8}', F3, '',
  '### 本周截止', '', F3 + 'query', 'tasks due=week', F3, '',
  '### 在读', '', '![[research/reading-list#在读]]', '',
  '### 项目推进', '', F3 + 'widget', 'projects {limit: 5}', F3, '',
  '## side', '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
  '### Agent 状态', '', F3 + 'widget', 'agents', F3, '',
  '### 日历', '', F3 + 'widget', 'calendar', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: cool', 'cards: bordered', 'greeting: true', '---', '',
  '# Home workbench', '',
  '> Researcher pack: schedule, paper and experiment to-dos, the reading list. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### Today’s schedule', '', F3 + 'widget', 'schedule {days: 2}', F3, '',
  '### To-dos', '', F3 + 'widget', 'todos {limit: 8}', F3, '',
  '### Due this week', '', F3 + 'query', 'tasks due=week', F3, '',
  '### Reading', '', '![[research/reading-list#Reading]]', '',
  '### Projects', '', F3 + 'widget', 'projects {limit: 5}', F3, '',
  '## side', '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
  '### Agents', '', F3 + 'widget', 'agents', F3, '',
  '### Calendar', '', F3 + 'widget', 'calendar', F3, '',
)

const researchGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# research/AGENTS.md · 文献规则', '',
  '> 先读根 `AGENTS.md`。这里放论文笔记（`research/papers/`）和在读清单。', '',
  '- 论文笔记 `type: paper`，必须有「一句话摘要」和「笔记」两个章节；文件名用 `作者年份关键词`。',
  '- 不要编造引用、页码或数据；不确定就写「待核实」并问用户。',
  '- 在读清单 `research/reading-list` 只增删条目，不改章节标题。')
const researchGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# research/AGENTS.md · Literature rules', '',
  '> Read the root `AGENTS.md` first. Paper notes (`research/papers/`) and the reading list live here.', '',
  '- A paper note is `type: paper` with the sections “One-line summary” and “Notes”; name it `authorYearKeyword`.',
  '- Never invent citations, page numbers or numbers; if unsure write “to verify” and ask the user.',
  '- In `research/reading-list` only add or remove entries; keep the section headings.')
const readingZh = md('---', 'type: note', 'created: 2026-11-18', '---', '# 阅读清单', '', '## 在读', '- 在这里列出正在读的论文，一行一篇。', '', '## 待读', '- 之后要读的放这里。')
const readingEn = md('---', 'type: note', 'created: 2026-11-18', '---', '# Reading list', '', '## Reading', '- List the papers you are reading now, one per line.', '', '## Queue', '- Papers for later go here.')
const expGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# experiments/AGENTS.md · 实验记录规则', '',
  '> 先读根 `AGENTS.md`。每个实验一篇记录，按时间追加，不覆盖旧结果。', '',
  '- 记录里写清：目的、设置（模型 / 数据 / 随机种子 / 命令）、结果、结论。',
  '- 数字只抄原始输出，不要凭印象改写；跑不通也要记下失败原因。',
  '- 新实验在 `experiments/log` 末尾追加一个 `###` 小节。')
const expGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# experiments/AGENTS.md · Experiment log rules', '',
  '> Read the root `AGENTS.md` first. One record per experiment, appended in time order; never overwrite old results.', '',
  '- State the goal, the setup (model / data / seed / command), the result and the conclusion.',
  '- Copy numbers from the raw output; never rewrite them from memory. Record failed runs and why.',
  '- Add a new experiment as a `###` section at the end of `experiments/log`.')
const logZh = md('---', 'type: note', 'created: 2026-11-18', '---', '# 实验日志', '', '## 记录', '- 还没有实验。按 `experiments/AGENTS.md` 的格式在这里追加。')
const logEn = md('---', 'type: note', 'created: 2026-11-18', '---', '# Experiment log', '', '## Entries', '- No experiments yet. Append them here following `experiments/AGENTS.md`.')

export const researcher: PackDef = {
  id: 'researcher',
  name: { zh: '研究者', en: 'Researcher' },
  description: { zh: '论文、实验、阅读清单；首页突出本周截止与在读。', en: 'Papers, experiments, a reading list; home highlights deadlines and reading.' },
  persona: { zh: '写论文、做实验、追文献的人：研究生、博士后、研究员。', en: 'People who write papers, run experiments and follow the literature.' },
  // `system/nav`: this pack mounts its starter directories in the navigation (a directory not listed there stays out of it)
  nav: { zh: defaultNavText('zh', [{ dir: 'research', label: '研究', label_en: 'Research', icon: 'flask-conical', order: 110, area: 'knowledge' }, { dir: 'experiments', label: '实验', label_en: 'Experiments', icon: 'flask-conical', order: 120, area: 'knowledge' }]), en: defaultNavText('en', [{ dir: 'research', label: '研究', label_en: 'Research', icon: 'flask-conical', order: 110, area: 'knowledge' }, { dir: 'experiments', label: '实验', label_en: 'Experiments', icon: 'flask-conical', order: 120, area: 'knowledge' }]) },
  home: { zh: homeZh, en: homeEn },
  tree: [
    { path: 'research', type: 'folder', title: { zh: '研究', en: 'Research' } },
    { path: 'research/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'research/reading-list', type: 'note', title: { zh: '阅读清单', en: 'Reading list' } },
    { path: 'experiments', type: 'folder', title: { zh: '实验', en: 'Experiments' } },
    { path: 'experiments/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'experiments/log', type: 'note', title: { zh: '实验日志', en: 'Experiment log' } },
    ...jr.tree,
    ...pj.tree,
  ],
  docs: {
    'research/AGENTS.md': { zh: researchGuideZh, en: researchGuideEn },
    'research/reading-list': { zh: readingZh, en: readingEn },
    'experiments/AGENTS.md': { zh: expGuideZh, en: expGuideEn },
    'experiments/log': { zh: logZh, en: logEn },
    ...jr.docs,
    ...pj.docs,
  },
}
