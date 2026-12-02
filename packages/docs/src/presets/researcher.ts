import { defaultNavText } from '../navDoc.ts'
import { F3, md, type PackDef } from './types.ts'
import { LIFE_NAV_ENTRY, journalSeed, lifeSeed, memorySeed, projectSeed } from './shared.ts'

const jr = journalSeed()
const lf = lifeSeed()
const mem = memorySeed()
const pj = projectSeed('first-paper', { zh: '我的第一篇论文', en: 'My first paper' }, { zh: '写清这篇论文要回答的问题和截止日期。', en: 'State the question this paper answers and its deadline.' })

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: cool', 'cards: bordered', 'greeting: true', '---', '',
  '# 首页工作台', '',
  '> 研究者包：日程、课题与论文待办、在读清单。课题与实验归入 `projects/`（支持子项目），他人文献归入 `knowledge/papers/`。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 今日日程', '', F3 + 'widget', 'schedule {days: 2}', F3, '',
  '### 待办', '', F3 + 'widget', 'todos {limit: 8}', F3, '',
  '### 本周截止', '', F3 + 'query', 'tasks due=week', F3, '',
  '### 在读', '', '![[knowledge/reading-list#在读]]', '',
  '### 项目推进', '', F3 + 'widget', 'projects {limit: 5}', F3, '',
  '## side', '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
  '### Agent 状态', '', F3 + 'widget', 'agents', F3, '',
  '### 本周沉淀与信源', '', F3 + 'widget', 'weekly_digest', F3, '',
  '### 日历', '', F3 + 'widget', 'calendar', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: normal', 'accent: cool', 'cards: bordered', 'greeting: true', '---', '',
  '# Home workbench', '',
  '> Researcher pack: schedule, paper and experiment to-dos, the reading list. Active research projects & experiments live in `projects/`; external literature lives in `knowledge/papers/`. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### Today’s schedule', '', F3 + 'widget', 'schedule {days: 2}', F3, '',
  '### To-dos', '', F3 + 'widget', 'todos {limit: 8}', F3, '',
  '### Due this week', '', F3 + 'query', 'tasks due=week', F3, '',
  '### Reading', '', '![[knowledge/reading-list#Reading]]', '',
  '### Projects', '', F3 + 'widget', 'projects {limit: 5}', F3, '',
  '## side', '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
  '### Agents', '', F3 + 'widget', 'agents', F3, '',
  '### Weekly digest', '', F3 + 'widget', 'weekly_digest', F3, '',
  '### Calendar', '', F3 + 'widget', 'calendar', F3, '',
)

const knowledgeGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# knowledge/AGENTS.md · 知识与文献规则', '',
  '> 先读根 `AGENTS.md`。这里放跨课题复用的外部知识：他人论文卡片（`knowledge/papers/`）、阅读清单和领域笔记。自己推进的科研课题与课题实验请放 `projects/`（支持子项目嵌套）。', '',
  '- 论文笔记 `type: paper`，放 `knowledge/papers/`，建议带一句 `summary`，**必须**包含 `## 一句话摘要` 与 `## 笔记`（核心洞见/方法与证据/局限），推荐加 `## 元数据` 与 `## 与我相关`（用 `[[projects/...]]` 关联一个或多个自己的课题）；文件名用 `作者年份关键词`。',
  '- 不要编造引用、页码或数据；不确定就写「待核实」并问用户。',
  '- 在读清单 `knowledge/reading-list` 只增删条目，不改 `## 在读` / `## 待读` 章节标题（首页嵌入依赖此标题）。')
const knowledgeGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# knowledge/AGENTS.md · Knowledge & literature rules', '',
  '> Read the root `AGENTS.md` first. Cross-project knowledge lives here: external paper notes (`knowledge/papers/`), the reading list, and domain notes. Your own active research topics and experiments belong in `projects/` (with optional nested sub-projects).', '',
  '- A paper note is `type: paper` under `knowledge/papers/` with an optional one-line `summary`, **required** `## One-line summary` and `## Notes` (insights / method & evidence / limitations), and recommended `## Metadata` and `## Relevance to my work` (linking `[[projects/...]]`); name it `authorYearKeyword`.',
  '- Never invent citations, page numbers or numbers; if unsure write “to verify” and ask the user.',
  '- In `knowledge/reading-list` only add or remove entries; keep the `## Reading` / `## Queue` headings (home embed depends on them).')
const readingZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 当前在读与待读论文清单，首页直接嵌入「在读」小节。', '---', '# 阅读清单', '',
  '## 在读', '> 在这里列出正在读的论文，一行一篇，可附与哪个课题相关（如 `[[projects/first-paper]]`）。', '',
  '## 待读', '> 之后要读的论文放这里。', '',
  '## 已读归档', '> 读完并整理成 `knowledge/papers/` 笔记后移到这里并留双链。')
const readingEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Active and queued reading list; the Reading section is embedded on Home.', '---', '# Reading list', '',
  '## Reading', '> List the papers you are reading now, one per line, optionally linked to a project (e.g. `[[projects/first-paper]]`).', '',
  '## Queue', '> Papers for later go here.', '',
  '## Done', '> Move finished papers here with a wikilink to their `knowledge/papers/` note.')

export const researcher: PackDef = {
  id: 'researcher',
  name: { zh: '研究者', en: 'Researcher' },
  description: { zh: '课题与实验归项目，外部文献归知识库；首页突出本周截止、在读与顶层项目。', en: 'Research topics & experiments in Projects, external papers in Knowledge; home highlights deadlines, reading and top-level projects.' },
  persona: { zh: '写论文、做实验、追文献的人：研究生、博士后、研究员。', en: 'People who write papers, run experiments and follow the literature.' },
  nav: {
    zh: defaultNavText('zh', [{ dir: 'knowledge', label: '知识库', label_en: 'Knowledge', icon: 'book-open', order: 50, area: 'knowledge' }, LIFE_NAV_ENTRY]),
    en: defaultNavText('en', [{ dir: 'knowledge', label: '知识库', label_en: 'Knowledge', icon: 'book-open', order: 50, area: 'knowledge' }, LIFE_NAV_ENTRY]),
  },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
    { path: 'knowledge', type: 'folder', title: { zh: '知识库', en: 'Knowledge' } },
    { path: 'knowledge/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'knowledge/reading-list', type: 'note', title: { zh: '阅读清单', en: 'Reading list' } },
    ...lf.tree,
    ...jr.tree,
    ...pj.tree,
  ],
  docs: {
    ...mem.docs,
    'knowledge/AGENTS.md': { zh: knowledgeGuideZh, en: knowledgeGuideEn },
    'knowledge/reading-list': { zh: readingZh, en: readingEn },
    ...lf.docs,
    ...jr.docs,
    ...pj.docs,
  },
}
