// Demo document bodies (zh + en) and revision history for the docs page. Fictional.
// Conventions used by the renderer / validator:
//   - YAML-ish frontmatter with `type` and `created` (YYYY-MM-DD)
//   - tasks:  - [ ] text  /  - [x] text   (optional @due(YYYY-MM-DD))
//   - agent writes carry a trailing marker:  <!-- agent:名字@35m -->   (m = minutes, h = hours, d = days)
//   - ```query fences:  tasks project=… due=today|week|overdue done=false|true|any by=agent
import type { Lang } from '../data/types'
import { seedMarkdown } from '../data/seedMd'
import { defaultWorkbenchText, defaultMobileWorkbenchText } from '../lib/workbenchDoc'
import { defaultNavText } from '../lib/navDoc'
import { GUIDES } from '../../../packages/docs/src/guideSeeds.ts'

const doc = (...lines: string[]) => lines.join('\n')
const Q = '```'

const zh: Record<string, string> = {
  'system/home': defaultWorkbenchText('zh'),
  'system/home.mobile': defaultMobileWorkbenchText('zh'),
  'system/nav': defaultNavText('zh'),
  'projects/paper-a': doc(
    '---', 'type: project', 'created: 2026-10-02', 'status: active', '---',
    '# 论文项目A', '',
    '## 目标',
    '12 月 5 日前完成审稿回复并提交修改稿，重点补齐审稿人 2 要求的**交叉实验**。', '',
    '## 下一步',
    '- 先跑通小规模交叉实验，再决定是否做全量。 <!-- agent:总管@3h -->',
    '- 周四 14:00 和 [[people/alex|张三]] 对齐审稿回复提纲。',
    '- 读 [[research/papers/smith2025trajectory]]，看能否当基线方案。', '',
    '## 待办', Q + 'query', 'tasks project=论文项目A', Q, '',
    '## 近期日志',
    '- [[projects/paper-a/log]]：评测环境已配好（今天）',
    '- [[journal/2026/11/2026-11-17|昨天的日记]]',
    '- [[projects/paper-a/decisions]]：为什么先做小规模',
    '- 相关工作笔记：[[projects/paper-a/related-work]]',
  ),
  'projects/paper-a/log': doc(
    '---', 'type: project-log', 'created: 2026-10-02', '---',
    '# 论文项目A - 日志', '',
    '## 日志',
    '### 2026-11-18',
    '- 评测环境已经配好，路径记在 [[projects/eval-infra]]。 <!-- agent:提取员@35m -->',
    '- 张三约周四下午两点对审稿回复，已排进日历（待确认）。 <!-- agent:提取员@50m -->', '',
    '### 2026-11-17',
    '- 收到三位审稿人的意见，审稿人 2 要求补交叉实验。',
    '- 决定先做小规模版本，见 [[projects/paper-a/decisions]]。',
  ),
  'projects/paper-a/decisions': doc(
    '---', 'type: project-decisions', 'created: 2026-10-02', '---',
    '# 论文项目A - 决策', '',
    '## 决策',
    '1. **2026-11-17**：交叉实验先做小规模版本（约 40 分钟 GPU），结果好再全量。',
    '2. **2026-11-03**：投稿审稿回复时不新增数据集，只补实验。',
    '', '> [!info] 为什么',
    '> 全量实验要占用 GPU 一整晚，而审稿人更在意「有没有做」，不是规模。',
  ),
  'projects/eval-infra': doc(
    '---', 'type: project', 'created: 2026-09-12', 'status: active', '---',
    '# 评测基础设施', '',
    '## 目标', '让所有项目共用一套稳定的评测环境，一条命令跑完。', '',
    '## 下一步',
    '- 把环境路径和启动方法写进文档。', '',
    '## 待办', Q + 'query', 'tasks project=评测基础设施', Q, '',
    '## 近期日志', '- 评测环境已经配好（见 [[projects/paper-a/log]]）。',
  ),
  'journal/2026/11/2026-11-18': doc(
    '---', 'type: daily', 'created: 2026-11-18', '---',
    '# 2026-11-18 周三', '',
    '## 今日重点',
    '- [x] 09:30 组会',
    '- [ ] 补交叉实验（小规模） @due(2026-11-18)',
    '- [ ] 整理评测环境路径 <!-- agent:提取员@6m -->', '',
    '## 记录',
    '张三问周四下午两点对一下审稿回复，已排进日历（待确认）。 <!-- agent:提取员@50m -->',
    '评测环境已经配好，路径见 [[projects/eval-infra]]。 <!-- agent:提取员@35m -->', '',
    '> [!info] 提示',
    '> 「今日重点」和「记录」是固定章节，Agent 会按它们写入，请不要删除。', '',
    '今天的待办在 [[projects/paper-a]] 里实时汇总。',
  ),
  'journal/2026/11/2026-11-17': doc(
    '---', 'type: daily', 'created: 2026-11-17', '---',
    '# 2026-11-17 周二', '',
    '## 今日重点',
    '- [x] 读完三位审稿人的意见',
    '- [x] 和导师确认先做小规模交叉实验', '',
    '## 记录',
    '审稿人 2 的两个问题最棘手，需要补实验。决定见 [[projects/paper-a/decisions]]。',
    '晚上整理了一版回复提纲，明天继续。',
  ),
  'people/alex': doc(
    '---', 'type: person', 'created: 2026-06-12', '---',
    '# 张三', '',
    '## 基本信息',
    '- 角色：论文项目A 共同作者，博士三年级',
    '- 常用渠道：微信',
    '- 时区：UTC+8', '',
    '## 最近互动',
    '- 2026-11-18：问周四下午两点是否对审稿回复，已排进日历 <!-- agent:提取员@52m -->',
    '- 2026-11-10：一起讨论了交叉实验的设计', '',
    '## 相关', '- [[projects/paper-a]]',
  ),
  'research/papers/smith2025trajectory': doc(
    '---', 'type: paper', 'created: 2026-09-20', '---',
    '# @smith2025trajectory', '',
    '## 一句话摘要', '用任务族相似度筛选训练轨迹，小数据下比随机采样提升约 6%。', '',
    '## 笔记',
    '- 方法：先把轨迹按任务族聚类，再按与目标任务的相似度加权采样。',
    '- 局限：相似度依赖预训练嵌入，对新任务族不稳。',
    '- 可借鉴：它的消融设计和我们的交叉实验很像。', '',
    '> [!agent] 草稿',
    '> 和我们的关系：他们的相似度筛选可以直接作为交叉实验的一个基线方案。**待你确认**后我再写进 [[projects/paper-a]]。 <!-- agent:研究助理@2d -->', '',
    '| 数据集 | 随机采样 | 相似度筛选 |', '|---|---|---|', '| A | 61.2 | 66.9 |', '| B | 54.0 | 58.3 |', '',
    '## 相关', '- [[projects/paper-a]]',
  ),
  'areas/health': doc(
    '---', 'type: area', 'created: 2026-03-01', '---',
    '# 健康', '',
    '## 概况', '- 年度体检：还没预约', '- 牙医：周五 10:00 复诊（待确认）', '',
    '## 记录', '- 2026-10-20：开始每周三次健身',
  ),
  'inbox/tasks': doc(
    '---', 'type: tasks', 'created: 2026-10-15', '---',
    '# 杂事待办', '',
    '## 待办',
    '- [ ] 预约体检 @due(2026-11-23)',
    '- [ ] 续订域名 @due(2026-11-27) <!-- agent:提取员@20m -->',
    '- [x] 读完两篇待读论文',
  ),
  'system/rules': doc(
    '---', 'type: system', 'created: 2026-08-01', '---',
    '# Agent 写作规则', '',
    '## 规则',
    '1. Agent 只能写入自己被授权的分区，写入前必须通过校验器。',
    '2. 每次写入都要带来源标记，例如 `<!-- agent:提取员@35m -->`。',
    '3. 日期一律使用 YYYY-MM-DD。',
    '4. 固定章节标题不能删除或改名。',
    '5. 待办必须写成 `- [ ] 内容` 或 `- [x] 内容`。', '',
    '## 例外',
    '系统分区的文档，Agent 修改前需要你明确确认；你本人可以直接修改。',
  ),
}

const en: Record<string, string> = {
  'system/home': defaultWorkbenchText('en'),
  'system/home.mobile': defaultMobileWorkbenchText('en'),
  'system/nav': defaultNavText('en'),
  'projects/paper-a': doc(
    '---', 'type: project', 'created: 2026-10-02', 'status: active', '---',
    '# Paper-A', '',
    '## Goal',
    'Finish the rebuttal and submit the revision by Dec 5 — mainly the **cross experiment** reviewer 2 asked for.', '',
    '## Next steps',
    '- Get the small-scale cross experiment running first, then decide on the full run. <!-- agent:Chief@3h -->',
    '- Thursday 14:00: align the rebuttal outline with [[people/alex|Alex]].',
    '- Read [[research/papers/smith2025trajectory]] and see if it works as a baseline.', '',
    '## Open tasks', Q + 'query', 'tasks project=Paper-A', Q, '',
    '## Recent log',
    '- [[projects/paper-a/log]]: eval environment is ready (today)',
    '- [[journal/2026/11/2026-11-17|Yesterday’s journal]]',
    '- [[projects/paper-a/decisions]]: why we start small',
    '- Related-work notes: [[projects/paper-a/related-work]]',
  ),
  'projects/paper-a/log': doc(
    '---', 'type: project-log', 'created: 2026-10-02', '---',
    '# Paper-A – Log', '',
    '## Log',
    '### 2026-11-18',
    '- Eval environment is ready; paths are in [[projects/eval-infra]]. <!-- agent:Extractor@35m -->',
    '- Alex proposed Thursday 2pm for the rebuttal — added to the calendar (to confirm). <!-- agent:Extractor@50m -->', '',
    '### 2026-11-17',
    '- Got all three reviews; reviewer 2 wants a cross experiment.',
    '- Decided to start with a small-scale run, see [[projects/paper-a/decisions]].',
  ),
  'projects/paper-a/decisions': doc(
    '---', 'type: project-decisions', 'created: 2026-10-02', '---',
    '# Paper-A – Decisions', '',
    '## Decisions',
    '1. **2026-11-17**: run the cross experiment at small scale first (~40 min of GPU); go full-size only if it looks good.',
    '2. **2026-11-03**: no new datasets in the rebuttal — only extra experiments.',
    '', '> [!info] Why',
    '> A full run ties up the GPU overnight, and reviewers care that we did it, not how big it was.',
  ),
  'projects/eval-infra': doc(
    '---', 'type: project', 'created: 2026-09-12', 'status: active', '---',
    '# Eval infra', '',
    '## Goal', 'One stable evaluation environment shared by every project, one command to run it.', '',
    '## Next steps',
    '- Write the environment paths and start-up steps into this page.', '',
    '## Open tasks', Q + 'query', 'tasks project=Eval infra', Q, '',
    '## Recent log', '- The eval environment is ready (see [[projects/paper-a/log]]).',
  ),
  'journal/2026/11/2026-11-18': doc(
    '---', 'type: daily', 'created: 2026-11-18', '---',
    '# 2026-11-18 Wednesday', '',
    '## Focus',
    '- [x] 09:30 group meeting',
    '- [ ] Run the cross experiment (small) @due(2026-11-18)',
    '- [ ] Write down the eval environment paths <!-- agent:Extractor@6m -->', '',
    '## Notes',
    'Alex asked to sync on the rebuttal Thursday 2pm; it’s on the calendar (to confirm). <!-- agent:Extractor@50m -->',
    'The eval environment is ready, paths in [[projects/eval-infra]]. <!-- agent:Extractor@35m -->', '',
    '> [!info] Heads-up',
    '> “Focus” and “Notes” are fixed sections that agents write into — please keep them.', '',
    'Today’s tasks are collected live in [[projects/paper-a]].',
  ),
  'journal/2026/11/2026-11-17': doc(
    '---', 'type: daily', 'created: 2026-11-17', '---',
    '# 2026-11-17 Tuesday', '',
    '## Focus',
    '- [x] Read all three reviews',
    '- [x] Agree with my advisor to start with a small cross experiment', '',
    '## Notes',
    'Reviewer 2’s two questions are the tricky ones and need new experiments. See [[projects/paper-a/decisions]].',
    'Drafted a reply outline tonight; continuing tomorrow.',
  ),
  'people/alex': doc(
    '---', 'type: person', 'created: 2026-06-12', '---',
    '# Alex', '',
    '## Basics',
    '- Role: Paper-A co-author, 3rd-year PhD',
    '- Usual channel: chat',
    '- Time zone: UTC+8', '',
    '## Recent contact',
    '- 2026-11-18: asked to sync on the rebuttal Thursday 2pm; added to calendar <!-- agent:Extractor@52m -->',
    '- 2026-11-10: talked through the cross-experiment design', '',
    '## Related', '- [[projects/paper-a]]',
  ),
  'research/papers/smith2025trajectory': doc(
    '---', 'type: paper', 'created: 2026-09-20', '---',
    '# @smith2025trajectory', '',
    '## One-line summary', 'Picks training trajectories by task-family similarity; about 6% better than random sampling on small data.', '',
    '## Notes',
    '- Method: cluster trajectories by task family, then sample weighted by similarity to the target task.',
    '- Limitation: similarity relies on pretrained embeddings and is unstable for new task families.',
    '- Worth borrowing: its ablation design is close to our cross experiment.', '',
    '> [!agent] Draft',
    '> Relevance to us: their similarity filter can serve directly as a baseline for the cross experiment. I’ll add it to [[projects/paper-a]] **once you confirm**. <!-- agent:Research Aide@2d -->', '',
    '| Dataset | Random | Similarity filter |', '|---|---|---|', '| A | 61.2 | 66.9 |', '| B | 54.0 | 58.3 |', '',
    '## Related', '- [[projects/paper-a]]',
  ),
  'areas/health': doc(
    '---', 'type: area', 'created: 2026-03-01', '---',
    '# Health', '',
    '## Overview', '- Annual check-up: not booked yet', '- Dentist: Friday 10:00 follow-up (to confirm)', '',
    '## Log', '- 2026-10-20: started going to the gym three times a week',
  ),
  'inbox/tasks': doc(
    '---', 'type: tasks', 'created: 2026-10-15', '---',
    '# Loose tasks', '',
    '## Tasks',
    '- [ ] Book a health check @due(2026-11-23)',
    '- [ ] Renew the domain @due(2026-11-27) <!-- agent:Extractor@20m -->',
    '- [x] Read two queued papers',
  ),
  'system/rules': doc(
    '---', 'type: system', 'created: 2026-08-01', '---',
    '# Agent writing rules', '',
    '## Rules',
    '1. Agents may only write inside the zones they are granted, and every write must pass the validator.',
    '2. Every write carries a provenance marker, e.g. `<!-- agent:Extractor@35m -->`.',
    '3. Dates are always YYYY-MM-DD.',
    '4. Fixed section headings must not be removed or renamed.',
    '5. Tasks must be written as `- [ ] text` or `- [x] text`.', '',
    '## Exceptions',
    'Agents need your explicit confirmation before changing a System document; you can edit it directly.',
  ),
}

// todos / calendar events of the demo data are Markdown lines inside these docs (data/seedMd.ts) — the docs are the source of truth
export const BODIES: Record<Lang, Record<string, string>> = seedMarkdown({ zh: { ...zh, ...GUIDES.zh }, en: { ...en, ...GUIDES.en } })

/** Fallback for any node without a hand-written body. */
export const fallbackBody = (title: string, type: string, lang: Lang) =>
  doc('---', `type: ${type}`, 'created: 2026-11-18', '---', `# ${title}`, '', lang === 'zh' ? '这个文档还没有内容。' : 'This document is empty so far.')

export interface Revision { by: string; agent: boolean; ago: number; summary: string; /** exact ISO timestamp for live data; demo data omits it and uses `ago`. */ at?: string; changesetId?: string; revision?: number; body?: string }
const L = (lang: Lang, a: string, b: string) => (lang === 'zh' ? a : b)
/** Demo revision history (minutes ago). The first entry is the latest. */
export const revisions = (path: string, lang: Lang): Revision[] | null => {
  const ex = L(lang, '提取员', 'Extractor'), chief = L(lang, '总管', 'Chief'), me = L(lang, '你', 'You'), ra = L(lang, '研究助理', 'Research Aide')
  switch (path) {
    case 'projects/paper-a': return [
      { by: ex, agent: true, ago: 35, summary: L(lang, '近期日志追加一条', 'Added a line to Recent log') },
      { by: chief, agent: true, ago: 180, summary: L(lang, '更新「下一步」', 'Updated “Next steps”') },
      { by: me, agent: false, ago: 2000, summary: L(lang, '改写「目标」', 'Rewrote “Goal”') },
      { by: me, agent: false, ago: 60 * 24 * 40, summary: L(lang, '创建项目', 'Created the project') },
    ]
    case 'journal/2026/11/2026-11-18': return [
      { by: ex, agent: true, ago: 6, summary: L(lang, '新增待办「整理评测环境路径」', 'Added task “Write down the eval environment paths”') },
      { by: ex, agent: true, ago: 35, summary: L(lang, '记录评测环境已配好', 'Logged that the eval environment is ready') },
      { by: me, agent: false, ago: 60 * 3, summary: L(lang, '创建今天的日记', 'Created today’s journal') },
    ]
    case 'research/papers/smith2025trajectory': return [
      { by: ra, agent: true, ago: 60 * 24 * 2, summary: L(lang, '写入草稿：和交叉实验的关系', 'Wrote a draft: relevance to the cross experiment') },
      { by: me, agent: false, ago: 60 * 24 * 7, summary: L(lang, '补充方法与局限', 'Added method and limitations') },
    ]
    case 'people/alex': return [
      { by: ex, agent: true, ago: 52, summary: L(lang, '更新「最近互动」', 'Updated “Recent contact”') },
      { by: me, agent: false, ago: 60 * 24 * 8, summary: L(lang, '补充联系方式', 'Added contact details') },
    ]
    case 'system/rules': return [{ by: me, agent: false, ago: 9000, summary: L(lang, '修改规则 4', 'Edited rule 4') }]
    default: return null
  }
}
