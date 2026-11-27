import { defaultNavText } from '../lib/navDoc'
import { F3, md, type PackDef } from './types'
import { journalSeed, memorySeed, projectSeed } from './shared'

const jr = journalSeed()
const mem = memorySeed()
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
  '- 论文笔记 `type: paper`，建议带一句 `summary`，**必须**包含 `## 一句话摘要` 与 `## 笔记`（核心洞见/方法与证据/局限），推荐加 `## 元数据` 与 `## 与我相关`（用 `[[projects/...]]` 连到自己的课题）；文件名用 `作者年份关键词`。',
  '- 不要编造引用、页码或数据；不确定就写「待核实」并问用户。',
  '- 在读清单 `research/reading-list` 只增删条目，不改 `## 在读` / `## 待读` 章节标题（首页嵌入依赖此标题）。')
const researchGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# research/AGENTS.md · Literature rules', '',
  '> Read the root `AGENTS.md` first. Paper notes (`research/papers/`) and the reading list live here.', '',
  '- A paper note is `type: paper` with an optional one-line `summary`, **required** `## One-line summary` and `## Notes` (insights / method & evidence / limitations), and recommended `## Metadata` and `## Relevance to my work` (linking `[[projects/...]]`); name it `authorYearKeyword`.',
  '- Never invent citations, page numbers or numbers; if unsure write “to verify” and ask the user.',
  '- In `research/reading-list` only add or remove entries; keep the `## Reading` / `## Queue` headings (home embed depends on them).')
const readingZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 当前在读与待读论文清单，首页直接嵌入「在读」小节。', '---', '# 阅读清单', '',
  '## 在读', '- 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。', '',
  '## 待读', '- 之后要读的放这里。', '',
  '## 已读归档', '- 读完并整理成 `research/papers/` 笔记后移到这里并留双链。')
const readingEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Active and queued reading list; the Reading section is embedded on Home.', '---', '# Reading list', '',
  '## Reading', '- List the papers you are reading now, one per line, optionally linked to a project (e.g. `[[projects/first-paper]]`).', '',
  '## Queue', '- Papers for later go here.', '',
  '## Done', '- Move finished papers here with a wikilink to their `research/papers/` note.')
const expGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# experiments/AGENTS.md · 实验记录规则', '',
  '> 先读根 `AGENTS.md`。每个实验一篇或一小节记录，按时间倒序追加，不覆盖旧结果。', '',
  '- 结论前置：先写 **结论（成功/失败与启发）**，再写目的、设置（模型 / 数据 / 随机种子 / 命令）与原始输出，便于两周后 3 秒复盘。',
  '- 数字只抄原始输出，不要凭印象改写；跑不通也要记下失败原因。',
  '- 新实验在 `experiments/log` 顶部的 `## 记录` 下追加一个 `### YYYY-MM-DD · 实验名` 小节。')
const expGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# experiments/AGENTS.md · Experiment log rules', '',
  '> Read the root `AGENTS.md` first. One record per experiment, newest first; never overwrite old results.', '',
  '- Lead with the takeaway: state **Takeaway (pass/fail & insight)** before goal, setup (model / data / seed / command), and raw output.',
  '- Copy numbers from the raw output; never rewrite them from memory. Record failed runs and why.',
  '- Add a new experiment as a `### YYYY-MM-DD · Name` section under `## Entries` in `experiments/log`.')
const logZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 实验结论与原始结果流水账（结论前置，只追加不覆盖）。', '---', '# 实验日志', '',
  '## 记录',
  '### 2026-11-18 · 模板示例',
  '- **结论**：写清本次实验验证了什么假设、下一步怎么改。',
  '- **设置**：模型 / 数据 / 随机种子 / 命令。',
  '- **原始结果**：直接粘贴关键指标或失败报错。')
const logEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Append-only experiment log with takeaways up front and raw outputs preserved.', '---', '# Experiment log', '',
  '## Entries',
  '### 2026-11-18 · Template example',
  '- **Takeaway**: What hypothesis was tested and what to change next.',
  '- **Setup**: Model / dataset / seed / command.',
  '- **Raw output**: Paste exact metrics or failure trace.')

export const researcher: PackDef = {
  id: 'researcher',
  name: { zh: '研究者', en: 'Researcher' },
  description: { zh: '论文、实验、阅读清单；首页突出本周截止与在读。', en: 'Papers, experiments, a reading list; home highlights deadlines and reading.' },
  persona: { zh: '写论文、做实验、追文献的人：研究生、博士后、研究员。', en: 'People who write papers, run experiments and follow the literature.' },
  // `system/nav`: this pack mounts its starter directories in the navigation (a directory not listed there stays out of it)
  nav: { zh: defaultNavText('zh', [{ dir: 'research', label: '研究', label_en: 'Research', icon: 'flask-conical', order: 110, area: 'knowledge' }, { dir: 'experiments', label: '实验', label_en: 'Experiments', icon: 'flask-conical', order: 120, area: 'knowledge' }]), en: defaultNavText('en', [{ dir: 'research', label: '研究', label_en: 'Research', icon: 'flask-conical', order: 110, area: 'knowledge' }, { dir: 'experiments', label: '实验', label_en: 'Experiments', icon: 'flask-conical', order: 120, area: 'knowledge' }]) },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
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
    ...mem.docs,
    'research/AGENTS.md': { zh: researchGuideZh, en: researchGuideEn },
    'research/reading-list': { zh: readingZh, en: readingEn },
    'experiments/AGENTS.md': { zh: expGuideZh, en: expGuideEn },
    'experiments/log': { zh: logZh, en: logEn },
    ...jr.docs,
    ...pj.docs,
  },
}
